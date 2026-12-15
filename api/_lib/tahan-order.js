/**
 * Order ditahan + blacklist COD nomor RTS.
 *
 * Aturan utamanya ada di database (sql/2026-12-16-tahan-order-blacklist-cod.sql):
 *  - order baru otomatis ditahan kalau nomor + SKU yang sama punya paket yang masih jalan
 *    (di semua CS satu company), atau order COD dari nomor yang pernah RTS;
 *  - order ditahan TIDAK bisa dapat resi / dikirim (ditolak database, error "ORDER_DITAHAN: ...");
 *  - paket lama RTS → order yang menunggunya dibatalkan + nomor diblacklist COD semua SKU;
 *  - paket lama sampai → order pindah ke tahap "tanya_pembeli".
 *
 * File ini mengurus bagian WhatsApp-nya:
 *  - pesan closing untuk order yang ditahan,
 *  - kabari grup CS/QC saat order ditahan / dilepas / dibatalkan,
 *  - tanya pembeli "order kedua tetap dikirim?" dan baca jawabannya,
 *  - 3 hari tidak dibalas → batal.
 */
const { SUPABASE_URL, sbGet, sbPost, sbPatch, sbH } = require('./helpers');
const { sendWA } = require('./send');

const BATAS_TANYA_HARI = 3;

const PESAN_CLOSING_DITAHAN =
  'Pesanan kakak sudah kami catat ya kak 🙏\n\nAdmin kami akan konfirmasi dulu sebelum pesanannya dikirim. Terima kasih kak!';

const LABEL_TAHAP = {
  tunggu_paket_lama: 'Menunggu paket sebelumnya sampai',
  tanya_pembeli:     'Menunggu jawaban pembeli (order kedua tetap dikirim?)',
  ganti_transfer:    'Nomor pernah RTS: COD diblok, hanya boleh Transfer',
};

// ─── Fungsi murni (dites di tahan-order.test.js) ──────────────────────────

function rupiah(n) { return `Rp ${Number(n || 0).toLocaleString('id-ID')}`; }

function tanggalWIB(iso) {
  if (!iso) return '';
  const d = new Date(new Date(iso).getTime() + 7 * 3600e3);
  const bln = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'][d.getUTCMonth()];
  return `${d.getUTCDate()} ${bln}`;
}

/** Order hasil insert/select ditahan? (sebelum migration kolomnya belum ada → false) */
function sedangDitahan(order) {
  return !!(order && order.ditahan === true);
}

/** Pertanyaan ke pembeli saat paket sebelumnya sudah sampai. */
function pesanTanyaPembeli(order, lama) {
  const nama = (order?.customer_nama || '').trim().split(/\s+/)[0] || '';
  const produk = order?.product_nama || lama?.product_nama || 'pesanan';
  const resi = lama?.no_resi ? ` (resi ${lama.no_resi})` : '';
  const kapanLama = lama?.created_at ? ` tanggal ${tanggalWIB(lama.created_at)}` : '';
  return `Halo kak${nama ? ' ' + nama : ''} 🙏\n\n`
    + `Pesanan ${produk} kakak${kapanLama}${resi} sudah sampai ya kak. `
    + `Pesanan ${produk} yang baru (${order?.qty || 1} pcs) tetap mau dikirim juga kak?\n\n`
    + `Balas *YA* kalau tetap dikirim, atau *TIDAK* kalau tidak jadi.`;
}

const PESAN_PEMBELI_YA = 'Siap kak, pesanan yang baru kami lanjutkan dan segera dikirim ya 🙏 Terima kasih kak!';
const PESAN_PEMBELI_TIDAK = 'Baik kak, pesanan yang baru kami batalkan ya. Terima kasih kak 🙏';

/**
 * Baca jawaban pembeli atas "tetap dikirim?" → 'ya' | 'tidak' | null (tidak jelas).
 * "tidak" dicek dulu: "ya ga jadi" = tidak.
 */
function bacaJawabanLanjut(teks) {
  const t = String(teks || '').toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t || t.length > 80) return null;
  const neg = '(?:tidak|tdk|gak|ga|gk|nggak|ngga|enggak|engga|ndak)';
  const isi = '(?: (?:kak|ka|kk|deh|dah|aja|saja|dulu|ya|min|sis|gan|mbak|mas|bang|makasih|terima kasih))*';
  const tidakAwal = new RegExp(`^(?:${neg}|no|nope)${isi}$|^(?:batal|batalkan|cancel)\\b`);
  const tidakFrasa = new RegExp(`\\b(?:${neg} (?:jadi|usah|perlu|dikirim|kirim|mau)|gausah|batal|batalkan|cancel|jangan (?:di)?kirim)\\b`);
  const yaAwal = /^(?:ya|iya+|iy|y|yes|yup|ok|oke+|okey|okay|siap|sip|lanjut|lanjutkan|jadi|boleh|betul|benar|bener|kirim|kirimkan|tetap|tetep|mau)\b/;
  const yaFrasa = /\b(?:tetap (?:di)?kirim|tetep (?:di)?kirim|lanjut (?:di)?kirim|kirim (?:aja|saja)|tetap jadi|tetep jadi)\b/;
  if (tidakAwal.test(t) || tidakFrasa.test(t)) return 'tidak';
  if (yaAwal.test(t) || yaFrasa.test(t)) return 'ya';
  return null;
}

/** Sudah lewat batas menunggu jawaban pembeli? */
function lewatBatasTanya(tanyaAt, now = Date.now(), hari = BATAS_TANYA_HARI) {
  if (!tanyaAt) return false;
  const t = Date.parse(tanyaAt);
  return Number.isFinite(t) && now - t >= hari * 864e5;
}

/** Notif grup CS saat order ditahan. */
function pesanNotifTahan(order) {
  const tahap = LABEL_TAHAP[order?.ditahan_tahap] || 'Ditahan';
  const langkah = order?.ditahan_tahap === 'ganti_transfer'
    ? 'Minta pembeli bayar Transfer (ubah metode order ke Transfer) atau batalkan order.'
    : order?.ditahan_tahap === 'tanya_pembeli'
      ? 'Bot sudah tanya pembeli. Jawab YA = order dilepas otomatis, TIDAK atau 3 hari tidak dibalas = dibatalkan.'
      : 'Order dilepas otomatis kalau paket sebelumnya sampai (pembeli ditanya dulu), dibatalkan kalau paket sebelumnya RTS.';
  return `⏸️ *ORDER DITAHAN*\n\n`
    + `👤 ${order?.customer_nama || '-'} (${order?.customer_phone || '-'})\n`
    + `🛒 ${order?.product_nama || '-'} x${order?.qty || 1} — ${String(order?.metode || '').toUpperCase()} ${rupiah(order?.total)}\n`
    + `📋 ${tahap}\n`
    + `ℹ️ ${order?.ditahan_alasan || '-'}\n\n`
    + `Jangan input resi dulu. ${langkah}`;
}

const LABEL_HASIL = {
  dilepas_pembeli_ya:     '✅ Pembeli jawab YA, order dilepas. Silakan proses resi.',
  dilepas_otomatis:       '✅ Order dilepas otomatis. Silakan proses resi.',
  dilepas_ganti_transfer: '✅ Metode sudah Transfer, order dilepas.',
  batal_pembeli_tidak:    '❌ Pembeli jawab TIDAK, order dibatalkan.',
  batal_tidak_dibalas:    `❌ Pembeli tidak membalas ${BATAS_TANYA_HARI} hari, order dibatalkan.`,
  batal_rts:              '❌ Paket sebelumnya RTS, order dibatalkan. Nomor ini sekarang hanya boleh Transfer. Kalau pembeli sudah transfer, urus pengembalian dananya.',
};

/** Notif grup CS saat order ditahan selesai (dilepas / batal). */
function pesanNotifSelesai(order, hasil) {
  const label = LABEL_HASIL[hasil] || `Order ditahan selesai: ${hasil}`;
  return `${label}\n\n👤 ${order?.customer_nama || '-'} (${order?.customer_phone || '-'})\n`
    + `🛒 ${order?.product_nama || '-'} x${order?.qty || 1} — ${String(order?.metode || '').toUpperCase()} ${rupiah(order?.total)}`;
}

/** Pesan error database untuk order ditahan → teks yang bisa ditampilkan ke CS. */
function alasanDariError(msg) {
  const m = String(msg || '').match(/ORDER_DITAHAN:\s*([^"\n}]*)/);
  return m ? m[1].trim() : null;
}

// ─── Akses database / WhatsApp ────────────────────────────────────────────

async function rpc(nama, args) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${nama}`, {
    method: 'POST', headers: sbH(), body: JSON.stringify(args),
  });
  if (!res.ok) throw new Error(`rpc ${nama}: ${(await res.text()).slice(0, 300)}`);
  const txt = await res.text();
  return txt ? JSON.parse(txt) : null;
}

async function lepasTahan(orderId, hasil) {
  const rows = await rpc('botwa_lepas_tahan', { p_order: orderId, p_hasil: hasil });
  return Array.isArray(rows) ? rows[0] || null : rows;
}

async function batalTahan(orderId, hasil) {
  const rows = await rpc('botwa_batal_tahan', { p_order: orderId, p_hasil: hasil });
  return Array.isArray(rows) ? rows[0] || null : rows;
}

/** Grup CS/QC user: qc_group_jid → group_jid → env (sama seperti qc-transfer). */
async function grupCS(userId) {
  const rows = userId
    ? await sbGet('users', `?id=eq.${userId}&select=group_jid,qc_group_jid&limit=1`).catch(() => [])
    : [];
  return rows[0]?.qc_group_jid || rows[0]?.group_jid || process.env.QC_GROUP_JID || process.env.WA_GROUP_JID || null;
}

async function sesiWA(productId) {
  if (!productId) return null;
  const rows = await sbGet('products', `?id=eq.${productId}&select=wa_session_id&limit=1`).catch(() => []);
  return rows[0]?.wa_session_id || null;
}

/**
 * Kabari grup CS bahwa order ditahan. Klaim ditahan_notif_at dulu (atomic) supaya
 * cron yang terpanggil dua kali tidak mengirim notif dobel.
 */
async function kirimNotifTahan(order, { waSession = null, groupJid = null, sudahDiGrup = null } = {}) {
  if (!sedangDitahan(order) || order.ditahan_notif_at) return false;
  const klaim = await sbPatch('orders_new',
    `?id=eq.${order.id}&ditahan=eq.true&ditahan_notif_at=is.null`,
    { ditahan_notif_at: new Date().toISOString() }).catch(() => []);
  if (!klaim.length) return false;
  const o = klaim[0];
  const sesi = waSession || await sesiWA(o.product_id);
  const grup = groupJid || await grupCS(o.user_id);
  if (!sesi || !grup) {
    console.warn(`[tahan] Notif order ${o.id} tidak terkirim: sesi=${!!sesi} grup=${!!grup}`);
    return false;
  }
  if (sudahDiGrup && sudahDiGrup === grup) return true; // recap order di grup ini sudah bawa label DITAHAN
  await sendWA(sesi, grup, pesanNotifTahan(o), true);
  console.log(`[tahan] Notif grup: order ${o.id} ditahan (${o.ditahan_tahap})`);
  return true;
}

async function kirimNotifSelesai(order, hasil) {
  // Klaim atomik: satu notif per tahan yang selesai (JS dan cron bisa sama-sama mencoba)
  const klaim = await sbPatch('orders_new',
    `?id=eq.${order.id}&ditahan_selesai_at=not.is.null&ditahan_selesai_notif_at=is.null`,
    { ditahan_selesai_notif_at: new Date().toISOString() }).catch(() => []);
  if (!klaim.length) return false;
  const sesi = await sesiWA(order.product_id);
  const grup = await grupCS(order.user_id);
  if (!sesi || !grup) return false;
  await sendWA(sesi, grup, pesanNotifSelesai(order, hasil), true).catch(e =>
    console.error(`[tahan] Notif selesai gagal: ${e.message}`));
  return true;
}

/** Percakapan + customer pembeli untuk order ini (order manual bisa tanpa conversation_id). */
async function chatPembeli(order) {
  let conv = null;
  if (order.conversation_id) {
    conv = (await sbGet('conversations', `?id=eq.${order.conversation_id}&select=id,state,customer_id,product_id&limit=1`).catch(() => []))[0] || null;
  }
  if (!conv && order.customer_id) {
    conv = (await sbGet('conversations', `?customer_id=eq.${order.customer_id}&select=id,state,customer_id,product_id&order=last_msg_at.desc.nullslast&limit=1`).catch(() => []))[0] || null;
  }
  const custId = conv?.customer_id || order.customer_id;
  const cust = custId
    ? (await sbGet('customers', `?id=eq.${custId}&select=id,wa_number,reply_jid,nama&limit=1`).catch(() => []))[0] || null
    : null;
  return { conv, cust };
}

async function simpanPesanAI(convId, isi) {
  if (!convId) return;
  await sbPost('conv_messages', { conversation_id: convId, role: 'ai', isi }).catch(() => {});
}

async function setStateTanya(convId, orderId) {
  if (!convId) return;
  await rpc('merge_conv_state', { p_conv_id: convId, p_state: { tahan_tanya_order_id: orderId } }).catch(() => {});
}

/**
 * Kirim pertanyaan "order kedua tetap dikirim?" ke pembeli. Klaim ditahan_tanya_at dulu.
 * Dipakai cron (paket lama baru sampai). Saat closing, pertanyaannya ikut di pesan closing.
 */
async function tanyaPembeli(order) {
  const klaim = await sbPatch('orders_new',
    `?id=eq.${order.id}&ditahan=eq.true&ditahan_tahap=eq.tanya_pembeli&ditahan_tanya_at=is.null`,
    { ditahan_tanya_at: new Date().toISOString() }).catch(() => []);
  if (!klaim.length) return false;
  const o = klaim[0];
  const lama = o.ditahan_karena_order_id
    ? (await sbGet('orders_new', `?id=eq.${o.ditahan_karena_order_id}&select=id,no_resi,created_at,product_nama&limit=1`).catch(() => []))[0]
    : null;
  const { conv, cust } = await chatPembeli(o);
  const sesi = await sesiWA(o.product_id || conv?.product_id);
  const tujuan = cust?.reply_jid || cust?.wa_number;
  if (!sesi || !tujuan) {
    console.warn(`[tahan] Tidak bisa tanya pembeli order ${o.id}: sesi=${!!sesi} tujuan=${!!tujuan}`);
    return false;
  }
  const pesan = pesanTanyaPembeli(o, lama);
  await sendWA(sesi, tujuan, pesan);
  await simpanPesanAI(conv?.id, pesan);
  await setStateTanya(conv?.id, o.id);
  console.log(`[tahan] Tanya pembeli order ${o.id}`);
  return true;
}

/**
 * Pesan masuk dari pembeli yang sedang ditanya. Dipanggil webhook sebelum AI.
 * Return { handled, balasan } — handled=true artinya webhook kirim `balasan` dan selesai.
 */
async function prosesJawabanPembeli({ conversation, convState, pesan }) {
  const orderId = convState?.tahan_tanya_order_id;
  if (!orderId) return { handled: false };
  const o = (await sbGet('orders_new', `?id=eq.${orderId}&limit=1`).catch(() => []))[0];
  if (!o || !sedangDitahan(o) || o.ditahan_tahap !== 'tanya_pembeli') {
    await rpc('merge_conv_state', { p_conv_id: conversation.id, p_state: { tahan_tanya_order_id: null } }).catch(() => {});
    return { handled: false };
  }
  const jawab = bacaJawabanLanjut(pesan);
  if (!jawab) return { handled: false };

  const hasil = jawab === 'ya' ? 'dilepas_pembeli_ya' : 'batal_pembeli_tidak';
  const row = jawab === 'ya' ? await lepasTahan(o.id, hasil) : await batalTahan(o.id, hasil);
  await rpc('merge_conv_state', { p_conv_id: conversation.id, p_state: { tahan_tanya_order_id: null } }).catch(() => {});
  if (!row) return { handled: false };
  await kirimNotifSelesai(row, hasil);
  console.log(`[tahan] Pembeli jawab ${jawab} → order ${o.id} ${hasil}`);
  return { handled: true, balasan: jawab === 'ya' ? PESAN_PEMBELI_YA : PESAN_PEMBELI_TIDAK, hasil };
}

/**
 * Setelah order masuk: kalau ditahan, kabari grup CS (dan untuk tahap tanya_pembeli,
 * tandai pertanyaan sudah dikirim lewat pesan closing).
 */
async function setelahOrderMasuk(order, { waSession = null, groupJid = null, convId = null, sudahDitanya = false, sudahDiGrup = null } = {}) {
  if (!sedangDitahan(order)) return;
  if (sudahDitanya && order.ditahan_tahap === 'tanya_pembeli') {
    await sbPatch('orders_new', `?id=eq.${order.id}&ditahan_tanya_at=is.null`,
      { ditahan_tanya_at: new Date().toISOString() }).catch(() => {});
    await setStateTanya(convId || order.conversation_id, order.id);
  }
  await kirimNotifTahan(order, { waSession, groupJid, sudahDiGrup }).catch(e =>
    console.error(`[tahan] Notif grup gagal: ${e.message}`));
}

/** Pesan closing untuk order yang ditahan (tahap tanya_pembeli: langsung tanya). */
async function pesanClosingUntuk(order) {
  if (order?.ditahan_tahap === 'tanya_pembeli') {
    const lama = order.ditahan_karena_order_id
      ? (await sbGet('orders_new', `?id=eq.${order.ditahan_karena_order_id}&select=id,no_resi,created_at,product_nama&limit=1`).catch(() => []))[0]
      : null;
    return { pesan: 'Pesanan kakak sudah kami catat ya kak 🙏\n\n' + pesanTanyaPembeli(order, lama).replace(/^Halo kak[^\n]*\n\n/, ''), sudahDitanya: true };
  }
  return { pesan: PESAN_CLOSING_DITAHAN, sudahDitanya: false };
}

/**
 * Migration tahan order sudah dijalankan? (kolom orders_new.ditahan ada)
 * Kalau belum, kode lama (tolak order kedua di chat yang sama) tetap dipakai supaya
 * merge sebelum migration tidak membuka order dobel tanpa penahan.
 */
let _skemaTahan = null;
async function skemaTahanAda() {
  if (_skemaTahan !== null) return _skemaTahan;
  try {
    await sbGet('orders_new', '?select=ditahan&limit=1');
    _skemaTahan = true;
  } catch (e) {
    if (/ditahan/.test(e.message)) { _skemaTahan = false; return false; }
    return true; // error lain (jaringan) → jangan disimpan, anggap ada
  }
  return _skemaTahan;
}

/**
 * Pengaman klik/marker dobel: order di chat ini yang masuk beberapa menit terakhir.
 * (Bukan aturan anti order kedua — order kedua sekarang masuk lalu ditahan database.)
 */
async function orderBaruSamaChat(convId, menit = 10) {
  if (!convId) return null;
  const sejak = new Date(Date.now() - menit * 60e3).toISOString();
  const rows = await sbGet('orders_new',
    `?conversation_id=eq.${convId}&created_at=gte.${sejak}&status=not.in.(cancelled,canceled,batal)&select=id,status,created_at&order=created_at.desc&limit=1`).catch(() => []);
  return rows[0] || null;
}

/**
 * Chat yang sudah closing dan order sebelumnya masih jalan: customer boleh order lagi
 * (Alam: "Pakai aturan baru" — order kedua masuk lalu ditahan, tidak ditolak).
 * state.order_jalan_id diisi webhook saat order lama di chat ini belum beres.
 */
function bolehOrderLagiDitahan(s) {
  s = s || {};
  return !!(s.closed_order_id && s.order_jalan_id && !s.order_placed);
}

/** Dijalankan dari api/followup.js (cron tiap 30 menit). */
async function prosesTahanCron({ isTimeUp = () => false, limit = 20, bolehTanya = true } = {}) {
  const hasil = { ditanya: 0, dibatalkan: 0, notif: 0 };
  if (!(await skemaTahanAda())) return hasil; // migration belum jalan
  const kolom = 'select=*';

  // 1) Paket lama baru sampai → tanya pembeli
  const perluTanya = await sbGet('orders_new',
    `?ditahan=eq.true&ditahan_tahap=eq.tanya_pembeli&ditahan_tanya_at=is.null&${kolom}&order=ditahan_at.asc&limit=${limit}`).catch(() => []);
  for (const o of (bolehTanya ? perluTanya : [])) {
    if (isTimeUp()) break;
    if (await tanyaPembeli(o).catch(e => { console.error(`[tahan] tanya ${o.id}: ${e.message}`); return false; })) hasil.ditanya++;
  }

  // 2) Lewat 3 hari tidak dibalas → batal
  const batas = new Date(Date.now() - BATAS_TANYA_HARI * 864e5).toISOString();
  const kadaluarsa = await sbGet('orders_new',
    `?ditahan=eq.true&ditahan_tahap=eq.tanya_pembeli&ditahan_tanya_at=lte.${batas}&${kolom}&limit=${limit}`).catch(() => []);
  for (const o of kadaluarsa) {
    if (isTimeUp()) break;
    try {
      const row = await batalTahan(o.id, 'batal_tidak_dibalas');
      if (!row) continue;
      hasil.dibatalkan++;
      await kirimNotifSelesai(row, 'batal_tidak_dibalas');
      if (row.conversation_id) {
        await rpc('merge_conv_state', { p_conv_id: row.conversation_id, p_state: { tahan_tanya_order_id: null } }).catch(() => {});
      }
    } catch (e) { console.error(`[tahan] batal ${o.id}: ${e.message}`); }
  }

  // 3) Order ditahan yang grup CS-nya belum dikabari (ditahan dari dashboard, QC, atau RTS)
  const belumNotif = await sbGet('orders_new',
    `?ditahan=eq.true&ditahan_notif_at=is.null&${kolom}&order=ditahan_at.asc&limit=${limit}`).catch(() => []);
  for (const o of belumNotif) {
    if (isTimeUp()) break;
    if (await kirimNotifTahan(o).catch(e => { console.error(`[tahan] notif ${o.id}: ${e.message}`); return false; })) hasil.notif++;
  }

  // 4) Tahan selesai di database (paket lama batal/hilang, RTS, ganti transfer) → kabari grup CS
  //    Hanya order yang tahannya sudah pernah dikabarkan; batal manual oleh CS tidak perlu.
  const seminggu = new Date(Date.now() - 7 * 864e5).toISOString();
  const selesai = await sbGet('orders_new',
    `?ditahan_selesai_at=gte.${seminggu}&ditahan_selesai_notif_at=is.null&ditahan_notif_at=not.is.null&ditahan_hasil=neq.batal_manual&${kolom}&limit=${limit}`).catch(() => []);
  for (const o of selesai) {
    if (isTimeUp()) break;
    if (await kirimNotifSelesai(o, o.ditahan_hasil).catch(e => { console.error(`[tahan] notif selesai ${o.id}: ${e.message}`); return false; })) hasil.selesai = (hasil.selesai || 0) + 1;
  }
  return hasil;
}

/**
 * Status tahan terbaru order ini (dibaca ulang tepat sebelum booking kurir).
 * null = tidak ditahan, atau migration belum jalan.
 */
async function statusTahan(orderId) {
  if (!orderId) return null;
  const r = (await sbGet('orders_new', `?id=eq.${orderId}&ditahan=eq.true&select=id,ditahan_tahap,ditahan_alasan&limit=1`).catch(() => []))[0];
  return r || null;
}

/** Peta id → status tahan untuk banyak order sekaligus (tampilan preview). */
async function petaTahan(ids) {
  if (!ids?.length) return {};
  const rows = await sbGet('orders_new', `?id=in.(${ids.join(',')})&ditahan=eq.true&select=id,ditahan_tahap,ditahan_alasan`).catch(() => []);
  return Object.fromEntries((rows || []).map(r => [r.id, r]));
}

/** Buang kolom tahan dari payload tulis: status tahan hanya diatur database. */
function buangKolomTahan(p) {
  if (!p || typeof p !== 'object') return p;
  const out = { ...p };
  for (const k of Object.keys(out)) if (k === 'ditahan' || k.startsWith('ditahan_') || k === 'rts_at') delete out[k];
  return out;
}

module.exports = {
  buangKolomTahan, statusTahan, petaTahan,
  BATAS_TANYA_HARI, PESAN_CLOSING_DITAHAN, PESAN_PEMBELI_YA, PESAN_PEMBELI_TIDAK, LABEL_TAHAP,
  sedangDitahan, pesanTanyaPembeli, bacaJawabanLanjut, lewatBatasTanya,
  pesanNotifTahan, pesanNotifSelesai, alasanDariError,
  lepasTahan, batalTahan, kirimNotifTahan, kirimNotifSelesai, tanyaPembeli,
  prosesJawabanPembeli, setelahOrderMasuk, pesanClosingUntuk, prosesTahanCron,
  orderBaruSamaChat, bolehOrderLagiDitahan, skemaTahanAda,
};
