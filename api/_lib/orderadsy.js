/**
 * Kirim closing Botwa → order ADSY (biar lead di order ADSY jadi closing + order ADSY kirim Purchase ke CAPI).
 *
 * Cara kerja:
 *  - Kolom orders_new.orderadsy_status punya DEFAULT 'antri' (sql/2026-12-26-orderadsy-closing.sql),
 *    jadi SEMUA order baru dari jalur mana pun otomatis masuk antrean.
 *  - Jalur yang kita tahu (closing bot, closing manual dashboard, TF di-ACC) langsung kirim di belakang.
 *  - /api/orderadsy-closing (dipanggil crontab VPS tiap 5 menit) nyapu sisa antrean + retry yang gagal.
 *  - Satu order cuma bisa dikirim sekali: diklaim dulu pakai PATCH bersyarat (status antri/gagal → mengirim).
 *  - botwa_order_id = event_id CAPI, jadi order ADSY bisa dedup kalau CS juga klik manual.
 *
 * Aman sebelum order ADSY siap: kalau ORDERADSY_CLOSING_URL / ORDERADSY_CLOSING_SECRET kosong, tidak ada apa pun yang jalan.
 */

const { sbGet, sbPatch, fetchWithTimeout, normalizeWA } = require('./helpers');

const MAX_PERCOBAAN   = 6;               // lewat ini → gagal_permanen
const JEDA_RETRY_MENIT = 10;             // order gagal dicoba lagi minimal 10 menit setelah percobaan terakhir
const MACET_MENIT      = 10;             // status 'mengirim' lebih lama dari ini dianggap macet → boleh diklaim ulang
const JENDELA_JAM      = 24;             // sapu hanya order yang dibuat 24 jam terakhir (biar ga backfill order lama)

let vercelFns = {};
try { vercelFns = require('@vercel/functions'); } catch (_) { /* opsional */ }

function cfg() {
  return {
    url:     (process.env.ORDERADSY_CLOSING_URL || '').trim(),
    secret:  (process.env.ORDERADSY_CLOSING_SECRET || '').trim(),
    company: (process.env.ORDERADSY_COMPANY || 'Adsy').trim(),
    since:   (process.env.ORDERADSY_CLOSING_SINCE || '').trim(), // ISO, opsional: order sebelum ini tidak pernah dikirim
  };
}

function aktif() {
  const c = cfg();
  return !!(c.url && c.secret);
}

/* ── User ADSY (cache 10 menit) ───────────────────────────── */
let cacheUserAdsy = { at: 0, ids: null };
async function userIdsAdsy() {
  if (cacheUserAdsy.ids && Date.now() - cacheUserAdsy.at < 10 * 60 * 1000) return cacheUserAdsy.ids;
  const rows = await sbGet('companies',
    `?name=ilike.${encodeURIComponent(cfg().company)}&aktif=eq.true&select=assigned_user_ids&limit=1`);
  const ids = new Set(rows[0]?.assigned_user_ids || []);
  cacheUserAdsy = { at: Date.now(), ids };
  return ids;
}

function batasBawahWaktu() {
  const jendela = Date.now() - JENDELA_JAM * 3600 * 1000;
  const since = Date.parse(cfg().since);
  return new Date(Number.isFinite(since) ? Math.max(jendela, since) : jendela).toISOString();
}

/* ── Klaim order (anti kirim dobel) ───────────────────────── */
async function klaim(orderId) {
  const now = new Date();
  const macet = new Date(now.getTime() - MACET_MENIT * 60000).toISOString();
  const jedaRetry = new Date(now.getTime() - JEDA_RETRY_MENIT * 60000).toISOString();
  const filter = `?id=eq.${orderId}`
    + `&or=(orderadsy_status.eq.antri,and(orderadsy_status.eq.gagal,orderadsy_last_try_at.lt."${jedaRetry}"),and(orderadsy_status.eq.mengirim,orderadsy_last_try_at.lt."${macet}"))`
    + `&created_at=gte.${batasBawahWaktu()}`;
  const rows = await sbPatch('orders_new', filter, {
    orderadsy_status: 'mengirim',
    orderadsy_last_try_at: now.toISOString(),
  });
  return rows?.[0] || null;
}

async function tandai(orderId, patch) {
  await sbPatch('orders_new', `?id=eq.${orderId}`, patch)
    .catch(e => console.error(`[orderadsy] gagal update status order ${orderId}:`, e.message));
}

/* ── Susun payload ────────────────────────────────────────── */
async function susunPayload(order) {
  const [convRows, prodRows, custRows] = await Promise.all([
    order.conversation_id
      ? sbGet('conversations', `?id=eq.${order.conversation_id}&select=sumber,form_order_id:state->>form_order_id&limit=1`).catch(() => [])
      : [],
    order.product_id
      ? sbGet('products', `?id=eq.${order.product_id}&select=nama,sku,laporan_produk,advertiser&limit=1`).catch(() => [])
      : [],
    order.customer_id
      ? sbGet('customers', `?id=eq.${order.customer_id}&select=nama,wa_number&limit=1`).catch(() => [])
      : [],
  ]);
  const conv = convRows[0] || {};
  const prod = prodRows[0] || {};
  const cust = custRows[0] || {};

  const waMentah = cust.wa_number || order.customer_phone || '';
  const wa = waMentah ? normalizeWA(waMentah) : '';
  const metode = String(order.metode || '').toLowerCase();

  return {
    sumber: conv.sumber || null,
    payload: {
      event:              'closing',
      botwa_order_id:     order.id,
      event_id:           order.id,                       // pakai ini sebagai event_id CAPI
      orderadsy_order_id: conv.form_order_id || null,      // Order ID dari email form order ADSY (kalau ada)
      wa,                                                 // format 62xxx
      nama:               cust.nama || order.customer_nama || '',
      kode_produk:        (prod.sku || '').toUpperCase() || null,
      produk_nama:        prod.nama || order.product_nama || '',
      produk_laporan:     prod.laporan_produk || null,
      advertiser:         prod.advertiser || null,
      qty:                order.qty || 1,
      harga_produk:       order.harga || 0,                 // total harga produk untuk semua qty (sudah harga paket)
      ongkir:             order.ongkir_after_promo ?? order.ongkir ?? 0,
      fee_cod:            order.fee_cod || 0,
      total:              order.total || 0,                 // yang dibayar customer
      metode:             metode === 'transfer' || metode === 'tf' ? 'transfer' : 'cod',
      sumber:             conv.sumber || null,
      kota:               order.alamat?.kabupaten || null,
      provinsi:           order.alamat?.provinsi || null,
      closing_at:         order.created_at,
    },
  };
}

/* ── Kirim satu order ─────────────────────────────────────── */
async function kirimClosing(orderId) {
  if (!aktif() || !orderId) return { skipped: 'nonaktif' };
  const c = cfg();

  let order;
  try {
    order = await klaim(orderId);
  } catch (e) {
    // Biasanya karena SQL migrasi belum dijalankan (kolom belum ada)
    console.error(`[orderadsy] klaim order ${orderId} gagal:`, e.message);
    return { skipped: 'klaim_gagal' };
  }
  if (!order) return { skipped: 'sudah_diproses' };

  const percobaan = (order.orderadsy_attempts || 0) + 1;

  try {
    // Order bukan ADSY / dibatalkan → lewati
    const adsy = await userIdsAdsy();
    if (!adsy.has(order.user_id)) {
      await tandai(order.id, { orderadsy_status: 'dilewati', orderadsy_note: 'bukan user ADSY' });
      return { skipped: 'bukan_adsy' };
    }
    if (String(order.status || '').toLowerCase() === 'cancelled') {
      await tandai(order.id, { orderadsy_status: 'dilewati', orderadsy_note: 'order cancelled' });
      return { skipped: 'cancelled' };
    }

    const { sumber, payload } = await susunPayload(order);
    if (sumber === 'ctwa') {
      await tandai(order.id, { orderadsy_status: 'dilewati', orderadsy_note: 'lead CTWA' });
      return { skipped: 'ctwa' };
    }
    if (!payload.wa) {
      await tandai(order.id, { orderadsy_status: 'dilewati', orderadsy_note: 'nomor WA kosong' });
      return { skipped: 'tanpa_wa' };
    }

    const res = await fetchWithTimeout(c.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-orderadsy-secret': c.secret },
      body: JSON.stringify(payload),
    }, 8000);
    const teks = await res.text().catch(() => '');
    let json = {};
    try { json = JSON.parse(teks); } catch (_) {}

    if (res.ok && json.ok !== false) {
      await tandai(order.id, {
        orderadsy_status: 'terkirim',
        orderadsy_attempts: percobaan,
        orderadsy_sent_at: new Date().toISOString(),
        orderadsy_note: String(json.status || 'ok').slice(0, 200),
      });
      console.log(`[orderadsy] order ${order.id} terkirim (${json.status || 'ok'})`);
      return { ok: true, status: json.status || 'ok' };
    }

    // Lead tidak ada di order ADSY (mis. chat inbound) → final, tidak perlu dicoba lagi
    if (res.status === 404 || json.status === 'not_found' || json.not_found) {
      await tandai(order.id, {
        orderadsy_status: 'tidak_ketemu',
        orderadsy_attempts: percobaan,
        orderadsy_note: 'lead tidak ada di order ADSY',
      });
      return { ok: false, status: 'not_found' };
    }

    throw new Error(`HTTP ${res.status}: ${teks.slice(0, 150)}`);
  } catch (e) {
    const permanen = percobaan >= MAX_PERCOBAAN;
    await tandai(order.id, {
      orderadsy_status: permanen ? 'gagal_permanen' : 'gagal',
      orderadsy_attempts: percobaan,
      orderadsy_note: String(e.message || e).slice(0, 200),
    });
    console.error(`[orderadsy] order ${order.id} gagal (percobaan ${percobaan}):`, e.message);
    return { ok: false, error: e.message };
  }
}

/* ── Jalankan di belakang tanpa blok response / bot ───────── */
function kirimClosingDiBelakang(orderId) {
  if (!aktif() || !orderId) return;
  const p = kirimClosing(orderId).catch(e => console.error('[orderadsy] error:', e.message));
  try {
    if (typeof vercelFns.waitUntil === 'function') return vercelFns.waitUntil(p);
    globalThis[Symbol.for('@vercel/request-context')]?.get?.()?.waitUntil?.(p);
  } catch (e) { console.error('[orderadsy] waitUntil error:', e.message); }
}

/* ── Sapu antrean (dipanggil crontab VPS) ────────────────────────── */
async function sapuAntrean(limit = 20) {
  if (!aktif()) return { skipped: 'nonaktif' };
  const now = Date.now();
  const macet = new Date(now - MACET_MENIT * 60000).toISOString();
  const jedaRetry = new Date(now - JEDA_RETRY_MENIT * 60000).toISOString();
  const rows = await sbGet('orders_new',
    `?or=(orderadsy_status.eq.antri,and(orderadsy_status.eq.gagal,orderadsy_last_try_at.lt."${jedaRetry}"),and(orderadsy_status.eq.mengirim,orderadsy_last_try_at.lt."${macet}"))`
    + `&created_at=gte.${batasBawahWaktu()}&order=created_at.asc&limit=${limit}&select=id`);
  const hasil = [];
  for (const r of rows) hasil.push({ id: r.id, ...(await kirimClosing(r.id)) });
  return { diproses: rows.length, hasil };
}

module.exports = { kirimClosing, kirimClosingDiBelakang, sapuAntrean, aktif };
