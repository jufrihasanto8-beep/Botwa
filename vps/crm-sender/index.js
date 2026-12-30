'use strict';
/*
 * crm-botwa — pengirim Follow up CRM Botwa (tahap 3).
 *
 * Proses pm2 sendiri ("crm-botwa"), terpisah dari worker WA dan gateway.
 * Tiap 5 menit (menit 4, 9, 14, ...):
 *   1. crm_refresh_jadwal()  -> jadwal baru dari paket yang sampai + aturan berhenti
 *   2. per user yang saklar "Kirim CRM"-nya ON dan sedang dalam jam kirim:
 *      ambil jadwal 'menunggu' yang sudah waktunya (maks 12 jam lewat),
 *      cek ulang aturan berhenti tepat sebelum kirim, lalu kirim satu per satu
 *      lewat gateway POST /send (jeda acak 5-15 detik), batas per nomor CS per hari.
 *   Nomor tes diisi -> SEMUA kiriman ke nomor tes, jadwal asli tetap menunggu.
 *
 * Saklar OFF (default) = tidak ada yang dikirim. Matikan total: pm2 stop crm-botwa
 *
 * Pakai:  node index.js            jalan terus (pm2)
 *         node index.js --sekali   satu putaran lalu keluar
 *         node index.js --cek      satu putaran TANPA kirim & tanpa ubah data (cuma log)
 *
 * Env (dibaca dari process.env, lalu file CRM_ENV_FILE, default /root/baileys-botwa/.env):
 *   SUPABASE_URL, SUPABASE_SERVICE_KEY, WEBHOOK_SECRET
 *   CRM_GATEWAY_URL (opsional, default http://127.0.0.1:3003)
 */
const fs = require('fs');
const L = require('./lib');

const ARGS = process.argv.slice(2);
const CEK = ARGS.includes('--cek');
const SEKALI = CEK || ARGS.includes('--sekali');

const ENV_FILE = process.env.CRM_ENV_FILE || '/root/baileys-botwa/.env';
let fileEnv = {};
try { fileEnv = L.parseEnv(fs.readFileSync(ENV_FILE, 'utf8')); }
catch (e) { console.warn(`[crm] file env ${ENV_FILE} tidak terbaca (${e.code || e.message}), pakai process.env saja`); }
const env = (k) => process.env[k] || fileEnv[k] || '';

const SB_URL = env('SUPABASE_URL').replace(/\/+$/, '');
const SB_KEY = env('SUPABASE_SERVICE_KEY');
const SECRET = env('WEBHOOK_SECRET');
const GATEWAY = (process.env.CRM_GATEWAY_URL || 'http://127.0.0.1:3003').replace(/\/+$/, '');

const kurang = [['SUPABASE_URL', SB_URL], ['SUPABASE_SERVICE_KEY', SB_KEY], ['WEBHOOK_SECRET', SECRET]].filter(([, v]) => !v).map(([k]) => k);
if (kurang.length) { console.error(`[crm] env belum ada: ${kurang.join(', ')}`); process.exit(1); }
if (typeof fetch !== 'function') { console.error('[crm] butuh Node 18+ (fetch bawaan)'); process.exit(1); }

const JENDELA_JAM = 12;          // jadwal lewat > 12 jam = 'lewat' (diurus crm_refresh_jadwal)
const MAKS_PER_PUTARAN = 40;     // batas kiriman per putaran (semua user)
const BATAS_TES_PER_HARI = 10;   // mode tes: maks kiriman ke nomor tes per hari per user
const MACET_MENIT = 30;          // 'mengirim' lebih dari ini = proses berhenti di tengah

let berhenti = false, sedangJalan = false;

function log(...a) { console.log(new Date().toISOString(), '[crm]', ...a); }
function samar(n) { const s = String(n || ''); return s.length > 4 ? '…' + s.replace(/@.*/, '').slice(-4) : s; }
const tidur = (ms) => new Promise(r => setTimeout(r, ms));

async function fetchBatas(url, opt = {}, ms = 30000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try { return await fetch(url, { ...opt, signal: ac.signal }); }
  finally { clearTimeout(t); }
}

async function sb(path, { method = 'GET', body, prefer } = {}) {
  const r = await fetchBatas(`${SB_URL}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json',
      ...(prefer ? { Prefer: prefer } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, 20000);
  const txt = await r.text();
  let data = null; try { data = txt ? JSON.parse(txt) : null; } catch (_) { data = txt; }
  if (!r.ok) throw new Error(`supabase ${method} ${path.split('?')[0]}: ${r.status} ${(data && data.message) || txt}`.slice(0, 300));
  return data;
}
const ubahJadwal = (id, body, filter = '') =>
  sb(`crm_fu_jadwal?id=eq.${id}${filter}`, { method: 'PATCH', body: { ...body, updated_at: new Date().toISOString() }, prefer: 'return=representation' });

/* ── Gateway ── */
async function sesiTerhubung(sid, cache) {
  if (cache.has(sid)) return cache.get(sid);
  let ok = false;
  try {
    const r = await fetchBatas(`${GATEWAY}/session/status/${encodeURIComponent(sid)}?secret=${encodeURIComponent(SECRET)}`, {}, 10000);
    const d = await r.json().catch(() => ({}));
    ok = r.ok && d && d.status === 'connected';
  } catch (_) { ok = false; }
  cache.set(sid, ok);
  return ok;
}
async function kirimGateway({ sid, tujuan, pesan, gambar }) {
  const body = { secret: SECRET, session_id: sid, wa_number: tujuan, is_outbound: true };
  if (gambar) { body.image_url = gambar; body.caption = pesan || undefined; }
  else body.message = pesan;
  let r;
  try {
    r = await fetchBatas(`${GATEWAY}/send`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, 60000);
  } catch (e) {
    // Tidak ada jawaban: pesan MUNGKIN sudah terkirim -> jangan diulang
    const err = new Error(`gateway tidak menjawab (${e.name === 'AbortError' ? 'timeout' : e.message})`);
    err.tidakPasti = true;
    throw err;
  }
  const txt = await r.text();
  let d = {}; try { d = txt ? JSON.parse(txt) : {}; } catch (_) { d = {}; }
  if (!r.ok || d.ok === false || d.error) throw new Error(`gateway ${r.status}: ${(d.error || txt || '').toString().slice(0, 200)}`);
  return d.wamid || d.messageId || d.key?.id || null;
}

/* ── Data pendukung (cache per putaran) ── */
async function produkInfo(pid, userId, cache) {
  const key = `${pid}|${userId}`;
  if (cache.has(key)) return cache.get(key);
  let p = null;
  if (pid) p = (await sb(`products?id=eq.${pid}&select=id,nama,durasi_konsumsi_hari,wa_session_id&limit=1`))[0] || null;
  let sid = p?.wa_session_id || null;
  if (!sid) {
    const r = await sb(`products?user_id=eq.${userId}&aktif=eq.true&wa_session_id=not.is.null&order=created_at.asc&select=wa_session_id&limit=1`);
    sid = r[0]?.wa_session_id || userId;
  }
  const hasil = { produk: p || {}, sid };
  cache.set(key, hasil);
  return hasil;
}

// Cek ulang aturan berhenti tepat sebelum kirim.
// Hasil: { tulis: {status, alasan, error?} } | { tunda: 'alasan' } | { lanjut: {customer, convId} }
async function cekSebelumKirim(row, peng) {
  const a = row.crm_fu_aturan, o = row.orders_new;
  if (!a) return { tulis: { status: 'batal', alasan: 'aturan_dihapus' } };
  if (a.aktif === false) return { tulis: { status: 'ditahan', alasan: 'aturan_nonaktif' } };
  if (a.mode === 'ai') return { tulis: { status: 'gagal', alasan: 'mode_ai', error: 'rule mode AI belum didukung pengirim' } };
  if (!o) return { tulis: { status: 'batal', alasan: 'order_batal' } };
  const ids = Array.isArray(a.product_ids) ? a.product_ids : [];
  if (ids.length && !ids.includes(o.product_id)) return { tulis: { status: 'batal', alasan: 'produk_dikeluarkan' } };
  const st = String(o.status_tracking || '').toUpperCase();
  if (o.status === 'cancelled' || st === 'RTS' || st === 'RETURN TO SHIPPER') return { tulis: { status: 'batal', alasan: 'order_batal' } };

  const custId = row.customer_id || o.customer_id;
  if (custId && o.product_id && o.sampai_at) {
    const rep = await sb(`orders_new?customer_id=eq.${custId}&product_id=eq.${o.product_id}&id=neq.${o.id}` +
      `&or=(status.is.null,status.neq.cancelled)&created_at=gt.${encodeURIComponent(o.sampai_at)}&select=id&limit=1`);
    if (rep.length) return { tulis: { status: 'batal', alasan: 'sudah_repeat' } };
  }
  const customer = custId ? (await sb(`customers?id=eq.${custId}&select=nama,wa_number,reply_jid,opt_out_promo&limit=1`))[0] || null : null;
  if (customer?.opt_out_promo) return { tulis: { status: 'batal', alasan: 'opt_out' } };

  const convId = row.conversation_id || o.conversation_id || null;
  if (convId) {
    const conv = (await sb(`conversations?id=eq.${convId}&select=status&limit=1`))[0];
    if (conv?.status === 'eskalasi') return { tulis: { status: 'ditahan', alasan: 'komplain' } };
    const jeda = parseInt(peng.jeda_chat_jam, 10) || 0;
    if (jeda > 0) {
      const sejak = new Date(Date.now() - jeda * 3600000).toISOString();
      const baru = await sb(`conv_messages?conversation_id=eq.${convId}&role=eq.customer&created_at=gt.${encodeURIComponent(sejak)}&select=id&limit=1`);
      if (baru.length) return { tunda: 'customer baru chat' };
    }
  }
  return { lanjut: { customer, convId } };
}

async function hitungTerkirimHariIni(userId, tes) {
  const awal = encodeURIComponent(L.awalHariWIB());
  const peta = new Map(); let total = 0;
  const rows = tes
    ? await sb(`crm_fu_jadwal?user_id=eq.${userId}&tes_at=gte.${awal}&select=session_id`)
    : await sb(`crm_fu_jadwal?status=eq.terkirim&sent_at=gte.${awal}&select=session_id`); // per nomor CS, semua user
  // Kiriman Promo CRM ikut dihitung (batas per nomor CS dibagi bareng). Tabel promo belum ada = 0.
  const promo = await (tes
    ? sb(`crm_promo_kirim?user_id=eq.${userId}&tes_at=gte.${awal}&select=session_id`)
    : sb(`crm_promo_kirim?status=eq.terkirim&sent_at=gte.${awal}&select=session_id`)).catch(() => []);
  for (const r of [...rows, ...promo]) { total++; peta.set(r.session_id, (peta.get(r.session_id) || 0) + 1); }
  return { peta, total };
}

/* ── Promo CRM (tahap 5) ── */
const PROMO_KADALUARSA_HARI = 7;   // penerima yang belum terkirim 7 hari setelah kirim_at -> batal
const SEGMEN_CEK_REPEAT = ['akan_habis', 'sudah_habis', 'masih_pakai', 'belum_repeat'];
const ubahPromoKirim = (id, body, filter = '') =>
  sb(`crm_promo_kirim?id=eq.${id}${filter}`, { method: 'PATCH', body: { ...body, updated_at: new Date().toISOString() }, prefer: 'return=representation' });

// Cek ulang tepat sebelum kirim promo. Hasil sama seperti cekSebelumKirim.
async function cekPromo(row, promo, order, peng) {
  if (!order) return { tulis: { status: 'batal', alasan: 'order_batal' } };
  const custId = row.customer_id || order.customer_id;
  const customer = custId ? (await sb(`customers?id=eq.${custId}&select=nama,wa_number,reply_jid,opt_out_promo&limit=1`))[0] || null : null;
  if (customer?.opt_out_promo) return { tulis: { status: 'batal', alasan: 'opt_out' } };
  if (SEGMEN_CEK_REPEAT.includes(promo.segmen) && custId && order.product_id && order.sampai_at) {
    const rep = await sb(`orders_new?customer_id=eq.${custId}&product_id=eq.${order.product_id}&id=neq.${order.id}` +
      `&or=(status.is.null,status.neq.cancelled)&created_at=gt.${encodeURIComponent(order.sampai_at)}&select=id&limit=1`);
    if (rep.length) return { tulis: { status: 'batal', alasan: 'sudah_repeat' } };
  }
  const convId = row.conversation_id || order.conversation_id || null;
  if (convId) {
    const conv = (await sb(`conversations?id=eq.${convId}&select=status&limit=1`))[0];
    if (conv?.status === 'eskalasi') return { tunda: 'chat sedang eskalasi' };
    const jeda = parseInt(peng.jeda_chat_jam, 10) || 0;
    if (jeda > 0) {
      const sejak = new Date(Date.now() - jeda * 3600000).toISOString();
      const baru = await sb(`conv_messages?conversation_id=eq.${convId}&role=eq.customer&created_at=gt.${encodeURIComponent(sejak)}&select=id&limit=1`);
      if (baru.length) return { tunda: 'customer baru chat' };
    }
  }
  return { lanjut: { customer, convId } };
}

async function kirimPromo({ peng, uid, tes, nomorTes, hitung, batas, maksCoba, cacheSesi, cacheProduk, sisa }) {
  let promos;
  try {
    promos = await sb(`crm_promo?user_id=eq.${uid}&status=eq.terjadwal&kirim_at=lte.${encodeURIComponent(new Date().toISOString())}&select=*&order=kirim_at.asc`);
  } catch (e) { return 0; } // tabel promo belum ada (SQL tahap 5 belum jalan)
  let terkirim = 0;
  for (const promo of promos) {
    if (berhenti || terkirim >= sisa) break;
    const umurHari = (Date.now() - new Date(promo.kirim_at).getTime()) / 86400000;
    if (!CEK && umurHari > PROMO_KADALUARSA_HARI && !tes) {
      await sb(`crm_promo_kirim?promo_id=eq.${promo.id}&status=eq.menunggu`, { method: 'PATCH', body: { status: 'batal', alasan: 'waktu_lewat', updated_at: new Date().toISOString() } }).catch(() => {});
      await sb(`crm_promo?id=eq.${promo.id}`, { method: 'PATCH', body: { status: 'selesai', updated_at: new Date().toISOString() } }).catch(() => {});
      log(`promo ${promo.id.slice(0, 8)}: lewat ${PROMO_KADALUARSA_HARI} hari, sisa penerima dibatalkan`);
      continue;
    }
    const rows = await sb(`crm_promo_kirim?promo_id=eq.${promo.id}&status=eq.menunggu${tes ? '&tes_at=is.null' : ''}&order=created_at.asc&limit=${Math.max(1, sisa - terkirim)}`);
    if (!rows.length) {
      if (!CEK && !tes) {
        const masih = await sb(`crm_promo_kirim?promo_id=eq.${promo.id}&status=in.(menunggu,mengirim)&select=id&limit=1`);
        if (!masih.length) {
          await sb(`crm_promo?id=eq.${promo.id}`, { method: 'PATCH', body: { status: 'selesai', updated_at: new Date().toISOString() } }).catch(() => {});
          log(`promo ${promo.id.slice(0, 8)}: semua penerima sudah diproses, selesai`);
        }
      }
      continue;
    }
    log(`promo ${promo.id.slice(0, 8)} "${(promo.nama || '').slice(0, 30)}": ${rows.length} penerima siap${tes ? ' (MODE TES ke ' + samar(nomorTes) + ')' : ''}`);
    const penuhDicatat = new Set();
    for (const row of rows) {
      if (berhenti || terkirim >= sisa) break;
      if (tes && hitung.total >= BATAS_TES_PER_HARI) { log(`user ${uid.slice(0, 8)}: batas tes ${BATAS_TES_PER_HARI}/hari tercapai`); return terkirim; }
      try {
        const order = row.order_id ? (await sb(`orders_new?id=eq.${row.order_id}&select=*&limit=1`))[0] || null : null;
        const cek = await cekPromo(row, promo, order, peng);
        if (cek.tulis) {
          log(`promo-kirim ${row.id.slice(0, 8)} -> ${cek.tulis.status} (${cek.tulis.alasan})`);
          if (!CEK) await ubahPromoKirim(row.id, cek.tulis, '&status=eq.menunggu');
          continue;
        }
        if (cek.tunda) { log(`promo-kirim ${row.id.slice(0, 8)} ditunda: ${cek.tunda}`); continue; }
        const { customer, convId } = cek.lanjut;

        const { produk, sid } = await produkInfo(row.product_id || order.product_id, uid, cacheProduk);
        if ((hitung.peta.get(sid) || 0) >= batas) {
          if (!penuhDicatat.has(sid)) { log(`nomor CS ${sid.slice(0, 8)}: batas ${batas}/hari tercapai`); penuhDicatat.add(sid); }
          continue;
        }
        if (!(await sesiTerhubung(sid, cacheSesi))) {
          if (!CEK) await ubahPromoKirim(row.id, { error: 'WA nomor CS tidak terhubung, dicoba lagi putaran berikutnya' }, '&status=eq.menunggu');
          continue;
        }
        const tujuanAsli = customer?.reply_jid || customer?.wa_number || L.normalisasiNomor(order.customer_phone);
        const tujuan = tes ? nomorTes : tujuanAsli;
        if (!tujuan) {
          if (!CEK) await ubahPromoKirim(row.id, { status: 'gagal', alasan: 'nomor_kosong', error: 'nomor customer tidak ada' }, '&status=eq.menunggu');
          continue;
        }
        const pesan = L.isiVariabel(L.pilihVariasi(promo), { order, produk, customer, hadiah: promo.hadiah });
        const gambar = promo.gambar_url || null;
        if (!pesan && !gambar) {
          if (!CEK) await ubahPromoKirim(row.id, { status: 'gagal', alasan: 'pesan_kosong', error: 'promo tidak punya isi pesan' }, '&status=eq.menunggu');
          continue;
        }
        if (CEK) { log(`[cek] promo akan kirim ${row.id.slice(0, 8)} ke ${samar(tujuan)} via ${sid.slice(0, 8)}: ${pesan.slice(0, 80)}`); continue; }

        const pegang = await ubahPromoKirim(row.id, { status: 'mengirim', percobaan: (row.percobaan || 0) + 1 }, '&status=eq.menunggu');
        if (!Array.isArray(pegang) || !pegang.length) continue;
        try {
          const wamid = await kirimGateway({ sid, tujuan, pesan, gambar });
          const kapan = new Date().toISOString();
          if (tes) {
            await ubahPromoKirim(row.id, { status: 'menunggu', percobaan: row.percobaan || 0, tes_at: kapan, pesan, dikirim_ke: tujuan, session_id: sid, wamid, error: null });
          } else {
            await ubahPromoKirim(row.id, { status: 'terkirim', sent_at: kapan, pesan, dikirim_ke: tujuan, session_id: sid, wamid, error: null, alasan: null });
            if (convId) {
              await sb('conv_messages', { method: 'POST', prefer: 'return=minimal', body: {
                conversation_id: convId, role: 'ai', isi: `[Promo CRM: ${promo.nama || 'Promo'}] ${pesan}`, wamid: wamid || null, media: gambar || null,
              } }).catch(e => log(`simpan chat promo gagal ${row.id.slice(0, 8)}:`, e.message));
            }
          }
          hitung.peta.set(sid, (hitung.peta.get(sid) || 0) + 1); hitung.total++;
          terkirim++;
          log(`promo terkirim ${row.id.slice(0, 8)} ke ${samar(tujuan)} via ${sid.slice(0, 8)}${tes ? ' (tes)' : ''}`);
        } catch (e) {
          const coba = (row.percobaan || 0) + 1;
          const habis = e.tidakPasti || coba >= maksCoba;
          await ubahPromoKirim(row.id, habis
            ? { status: 'gagal', alasan: e.tidakPasti ? 'tidak_pasti' : 'gagal_kirim', error: e.message.slice(0, 300) }
            : { status: 'menunggu', error: e.message.slice(0, 300) }).catch(() => {});
          log(`promo gagal ${row.id.slice(0, 8)} (percobaan ${coba}/${maksCoba}${habis ? ', berhenti' : ''}): ${e.message}`);
          if (/session|tidak terhubung|not connected|disconnected/i.test(e.message)) cacheSesi.set(sid, false);
        }
        if (!berhenti) await tidur(L.jedaAcak(5, 15));
      } catch (e) {
        log(`promo-kirim ${row.id.slice(0, 8)} error:`, e.message);
      }
    }
  }
  return terkirim;
}

/* ── Satu putaran ── */
async function putaran() {
  if (sedangJalan) { log('putaran sebelumnya masih jalan, lewati'); return; }
  sedangJalan = true;
  const mulai = Date.now();
  let terkirim = 0;
  try {
    if (!CEK) {
      try { const r = await sb('rpc/crm_refresh_jadwal', { method: 'POST', body: {} }); log('refresh jadwal', JSON.stringify(r)); }
      catch (e) { log('refresh jadwal gagal:', e.message); }
      // jadwal macet di 'mengirim' (proses mati di tengah) -> gagal, tidak diulang otomatis
      const macet = new Date(Date.now() - MACET_MENIT * 60000).toISOString();
      await sb(`crm_fu_jadwal?status=eq.mengirim&updated_at=lt.${encodeURIComponent(macet)}`, {
        method: 'PATCH', body: { status: 'gagal', alasan: 'tidak_pasti', error: 'proses berhenti saat mengirim, cek manual apakah pesan sampai', updated_at: new Date().toISOString() },
      }).catch(e => log('cek macet gagal:', e.message));
      await sb(`crm_promo_kirim?status=eq.mengirim&updated_at=lt.${encodeURIComponent(macet)}`, {
        method: 'PATCH', body: { status: 'gagal', alasan: 'tidak_pasti', error: 'proses berhenti saat mengirim, cek manual apakah pesan sampai', updated_at: new Date().toISOString() },
      }).catch(() => {});
      await sb('crm_pengaturan?user_id=not.is.null', { method: 'PATCH', body: { pengirim_cek_at: new Date().toISOString() } })
        .catch(e => log('tanda hidup gagal:', e.message));
    }

    const semua = await sb('crm_pengaturan?select=*');
    const aktif = semua.filter(p => p.kirim_aktif);
    if (!aktif.length) { log('tidak ada user dengan Kirim CRM ON'); return; }

    const cacheSesi = new Map(), cacheProduk = new Map();
    for (const peng of aktif) {
      if (berhenti || terkirim >= MAKS_PER_PUTARAN) break;
      const uid = peng.user_id;
      if (!L.dalamJamKirim(peng.jam_mulai, peng.jam_selesai)) { log(`user ${uid.slice(0, 8)}: di luar jam kirim`); continue; }

      const tes = !!(peng.nomor_tes && String(peng.nomor_tes).trim());
      const nomorTes = tes ? L.normalisasiNomor(peng.nomor_tes) : '';
      if (tes && !nomorTes) { log(`user ${uid.slice(0, 8)}: nomor tes tidak valid, tidak ada yang dikirim`); continue; }

      const now = new Date();
      const batasBawah = new Date(now.getTime() - JENDELA_JAM * 3600000).toISOString();
      const rows = await sb(`crm_fu_jadwal?user_id=eq.${uid}&status=eq.menunggu` +
        `&jadwal_at=lte.${encodeURIComponent(now.toISOString())}&jadwal_at=gt.${encodeURIComponent(batasBawah)}` +
        (tes ? '&tes_at=is.null' : '') +
        `&select=*,orders_new(*),crm_fu_aturan(*)&order=jadwal_at.asc&limit=${MAKS_PER_PUTARAN}`);
      if (rows.length) log(`user ${uid.slice(0, 8)}: ${rows.length} jadwal siap${tes ? ' (MODE TES ke ' + samar(nomorTes) + ')' : ''}`);

      const hitung = await hitungTerkirimHariIni(uid, tes);
      const batas = Math.max(1, parseInt(peng.batas_per_nomor, 10) || 20);
      const maksCoba = Math.max(1, parseInt(peng.maks_coba, 10) || 3);
      const penuhDicatat = new Set();

      for (const row of rows) {
        if (berhenti || terkirim >= MAKS_PER_PUTARAN) break;
        if (tes && hitung.total >= BATAS_TES_PER_HARI) { log(`user ${uid.slice(0, 8)}: batas tes ${BATAS_TES_PER_HARI}/hari tercapai`); break; }
        try {
          const cek = await cekSebelumKirim(row, peng);
          if (cek.tulis) {
            log(`jadwal ${row.id.slice(0, 8)} -> ${cek.tulis.status} (${cek.tulis.alasan})`);
            if (!CEK) await ubahJadwal(row.id, cek.tulis, '&status=eq.menunggu');
            continue;
          }
          if (cek.tunda) { log(`jadwal ${row.id.slice(0, 8)} ditunda: ${cek.tunda}`); continue; }
          const { customer, convId } = cek.lanjut;

          const { produk, sid } = await produkInfo(row.orders_new.product_id, uid, cacheProduk);
          if ((hitung.peta.get(sid) || 0) >= batas) {
            if (!penuhDicatat.has(sid)) { log(`nomor CS ${sid.slice(0, 8)}: batas ${batas}/hari tercapai`); penuhDicatat.add(sid); }
            continue;
          }
          if (!(await sesiTerhubung(sid, cacheSesi))) {
            log(`jadwal ${row.id.slice(0, 8)}: WA nomor CS ${sid.slice(0, 8)} tidak terhubung, coba lagi nanti`);
            if (!CEK) await ubahJadwal(row.id, { error: 'WA nomor CS tidak terhubung, dicoba lagi putaran berikutnya' }, '&status=eq.menunggu');
            continue;
          }

          const tujuanAsli = customer?.reply_jid || customer?.wa_number || L.normalisasiNomor(row.orders_new.customer_phone);
          const tujuan = tes ? nomorTes : tujuanAsli;
          if (!tujuan) {
            if (!CEK) await ubahJadwal(row.id, { status: 'gagal', alasan: 'nomor_kosong', error: 'nomor customer tidak ada' }, '&status=eq.menunggu');
            continue;
          }
          const a = row.crm_fu_aturan;
          const pesan = L.isiVariabel(L.pilihVariasi(a), { order: row.orders_new, produk, customer });
          const gambar = a.gambar_url || null;
          if (!pesan && !gambar) {
            if (!CEK) await ubahJadwal(row.id, { status: 'gagal', alasan: 'pesan_kosong', error: 'rule tidak punya isi pesan' }, '&status=eq.menunggu');
            continue;
          }

          if (CEK) {
            log(`[cek] akan kirim ${row.id.slice(0, 8)} ke ${samar(tujuan)} via ${sid.slice(0, 8)}${gambar ? ' +gambar' : ''}: ${pesan.slice(0, 80)}`);
            continue;
          }

          // Pegang jadwal (cegah kirim dobel)
          const pegang = await ubahJadwal(row.id, { status: 'mengirim', percobaan: (row.percobaan || 0) + 1 }, '&status=eq.menunggu');
          if (!Array.isArray(pegang) || !pegang.length) continue;

          try {
            const wamid = await kirimGateway({ sid, tujuan, pesan, gambar });
            const kapan = new Date().toISOString();
            if (tes) {
              await ubahJadwal(row.id, { status: 'menunggu', percobaan: row.percobaan || 0, tes_at: kapan, pesan, dikirim_ke: tujuan, session_id: sid, wamid, error: null });
            } else {
              await ubahJadwal(row.id, { status: 'terkirim', sent_at: kapan, pesan, dikirim_ke: tujuan, session_id: sid, wamid, error: null, alasan: null });
              if (convId) {
                await sb('conv_messages', { method: 'POST', prefer: 'return=minimal', body: {
                  conversation_id: convId, role: 'ai', isi: `[CRM: ${a.nama || 'Follow up'}] ${pesan}`, wamid: wamid || null, media: gambar || null,
                } }).catch(e => log(`simpan chat gagal ${row.id.slice(0, 8)}:`, e.message));
              }
            }
            hitung.peta.set(sid, (hitung.peta.get(sid) || 0) + 1); hitung.total++;
            terkirim++;
            log(`terkirim ${row.id.slice(0, 8)} ke ${samar(tujuan)} via ${sid.slice(0, 8)}${tes ? ' (tes)' : ''}`);
          } catch (e) {
            const coba = (row.percobaan || 0) + 1;
            const habis = e.tidakPasti || coba >= maksCoba;
            await ubahJadwal(row.id, habis
              ? { status: 'gagal', alasan: e.tidakPasti ? 'tidak_pasti' : 'gagal_kirim', error: e.message.slice(0, 300) }
              : { status: 'menunggu', error: e.message.slice(0, 300) }).catch(x => log('catat gagal error:', x.message));
            log(`gagal ${row.id.slice(0, 8)} (percobaan ${coba}/${maksCoba}${habis ? ', berhenti' : ''}): ${e.message}`);
            if (/session|tidak terhubung|not connected|disconnected/i.test(e.message)) cacheSesi.set(sid, false);
          }
          if (!berhenti) await tidur(L.jedaAcak(5, 15));
        } catch (e) {
          log(`jadwal ${row.id.slice(0, 8)} error:`, e.message);
        }
      }

      // ── Promo CRM (tahap 5): setelah follow up, pakai saklar/tes/jam/batas yang sama ──
      if (!berhenti && terkirim < MAKS_PER_PUTARAN) {
        terkirim += await kirimPromo({ peng, uid, tes, nomorTes, hitung, batas, maksCoba, cacheSesi, cacheProduk, sisa: MAKS_PER_PUTARAN - terkirim });
      }
    }
  } catch (e) {
    log('putaran error:', e.message);
  } finally {
    sedangJalan = false;
    log(`putaran selesai: ${terkirim} terkirim, ${Math.round((Date.now() - mulai) / 1000)} detik${CEK ? ' (mode cek, tidak ada yang dikirim)' : ''}`);
  }
}

/* ── Jadwal jalan: menit 4, 9, 14, ... ── */
async function utama() {
  log(`mulai${CEK ? ' (mode --cek)' : SEKALI ? ' (sekali)' : ''}, gateway ${GATEWAY}`);
  if (SEKALI) { await putaran(); process.exit(0); }
  let menitTerakhir = -1;
  const tick = () => {
    const d = new Date();
    const m = d.getUTCMinutes();
    if (m % 5 === 4 && m !== menitTerakhir) { menitTerakhir = m; putaran(); }
  };
  setInterval(tick, 15000);
  tick();
}
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    berhenti = true; log(`${sig}: berhenti setelah kiriman yang sedang jalan`);
    for (let i = 0; i < 40 && sedangJalan; i++) await tidur(500);
    process.exit(0);
  });
}
process.on('unhandledRejection', e => log('unhandledRejection:', e && e.message));

if (require.main === module) utama();
module.exports = { putaran, cekSebelumKirim, cekPromo };
