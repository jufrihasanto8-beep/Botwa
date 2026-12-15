/**
 * Repeat Context — layanan khusus customer lama yang barangnya SUDAH SAMPAI.
 *
 * Pelengkap PR #24 (api/_lib/repeat-order.js: buka kunci closing, label Repeat Order,
 * isi ulang alamat). File ini TIDAK mengurus itu, hanya cara melayani customer lama
 * setelah barang sampai + follow-up proaktif.
 *
 * Dipakai di 2 tempat:
 *  1. webhook-baileys.js → kalau customer lama chat lagi, tambahin bagian prompt
 *     "customer lama": tanya kabar pemakaian, jawab cara pakai, ajak repeat
 *     pakai harga/paket yang sudah ada, konfirmasi alamat lama.
 *  2. followup.js → follow-up proaktif setelah barang sampai (cek pemakaian &
 *     menjelang habis). MATI secara default, nyala hanya kalau env
 *     REPEAT_FU_ENABLED=true di Vercel.
 *
 * Aturan Alam: tidak ada janji harga/diskon/bonus baru. Hanya harga & paket
 * yang tertulis di produk.
 *
 * Semua fungsi murni (tanpa DB) diekspor supaya bisa dites:
 *   node api/_lib/repeat-context.test.js
 */

const { sbGet } = require('./helpers');

// Masa pakai 1 pcs (hari) diambil dari products.masa_pakai_hari per produk.
// Angka ini cuma CADANGAN kalau produknya belum diisi (bisa diubah lewat env).
const HARI_PER_BOX = Number(process.env.REPEAT_HARI_PER_BOX) || 30;

/** Masa pakai 1 pcs dari data produk, atau null kalau belum diisi. */
function masaPakaiProduk(product) {
  const n = Number(product?.masa_pakai_hari);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

/** Berapa hari sebelum perkiraan habis dianggap "mau habis" (ikut panjang pemakaian, 2–7 hari). */
function jendelaMauHabis(perkiraanHabis) {
  return Math.min(7, Math.max(2, Math.round((Number(perkiraanHabis) || 0) * 0.25)));
}
const DAY_MS = 24 * 60 * 60 * 1000;

// ── Helper murni ─────────────────────────────────────────

function hariSejak(waktu, now = new Date()) {
  if (!waktu) return null;
  const t = new Date(waktu).getTime();
  if (isNaN(t)) return null;
  return Math.floor((now.getTime() - t) / DAY_MS);
}

function isOrderSampai(o) {
  if (!o || o.status === 'cancelled') return false;
  return o.sampai === true || o.status === 'selesai';
}

function waktuSampai(o) {
  return o?.sampai_at || o?.updated_at || o?.created_at || null;
}

/**
 * Fase customer berdasarkan hari sejak sampai & perkiraan habis.
 * Perkiraan habis = masa pakai 1 pcs × jumlah pcs yang dibeli.
 *  - baru_sampai : 0–3 hari setelah sampai → fokus cara pakai, belum nawarin
 *  - pemakaian   : masih jauh dari habis → tawarkan hanya kalau customer kasih sinyal
 *  - mau_habis   : mulai jendelaMauHabis() hari sebelum perkiraan habis s/d 14 hari sesudahnya → boleh ajak 1x
 *  - sudah_lama  : lewat dari itu → sapa ulang, boleh ajak 1x
 */
function tentukanFase(hariSejakSampai, qty, hariPerPcs = HARI_PER_BOX) {
  if (hariSejakSampai == null) return null;
  const perkiraanHabis = Math.max(1, Number(qty) || 1) * (Number(hariPerPcs) > 0 ? Number(hariPerPcs) : HARI_PER_BOX);
  const sisaHari = perkiraanHabis - hariSejakSampai;
  const jendela = jendelaMauHabis(perkiraanHabis);
  let fase;
  if (hariSejakSampai <= 3) fase = 'baru_sampai';
  else if (sisaHari > jendela) fase = 'pemakaian';
  else if (sisaHari >= -14) fase = 'mau_habis';
  else fase = 'sudah_lama';
  return { fase, sisaHari, perkiraanHabis, jendela };
}

const _norm = s => String(s || '').toLowerCase().replace(/^(kel\.|kec\.|kab\.|kota|kabupaten|prov\.)\s*/i, '').trim();

/** Alamat lengkap dari orders_new.alamat (jsonb). Tidak dobel kalau jalan sudah memuat kec/kab. */
function formatAlamat(alamat) {
  if (!alamat || typeof alamat !== 'object') return '';
  const jalan = String(alamat.jalan || '').trim();
  const jl = jalan.toLowerCase();
  const tambahan = [alamat.kelurahan, alamat.kecamatan, alamat.kabupaten, alamat.provinsi]
    .filter(Boolean)
    .filter(x => !jl.includes(_norm(x)));
  const parts = [jalan, ...tambahan].filter(Boolean);
  let s = parts.join(', ');
  if (alamat.kodepos && !s.includes(String(alamat.kodepos))) s += ` ${alamat.kodepos}`;
  return s.trim();
}

/** Format wilayah untuk [WILAYAH_OK:...] — "kelurahan, kecamatan, kabupaten, provinsi". */
function wilayahDariAlamat(alamat) {
  if (!alamat || typeof alamat !== 'object') return '';
  if (!alamat.kecamatan || !alamat.kabupaten) return '';
  return [alamat.kelurahan, alamat.kecamatan, alamat.kabupaten, alamat.provinsi].filter(Boolean).join(', ');
}

// Kunci nama produk: huruf saja, huruf dobel diringkas, kata diurutkan.
// "Serumm notelli" = "SERUM NOTELI" = "Notelli Serum" (varian nama per advertiser).
function kunciProduk(nama) {
  return String(nama || '').toLowerCase()
    .split(/[^a-z]+/).filter(Boolean)
    .map(w => w.replace(/(.)\1+/g, '$1'))
    .sort().join(' ');
}

function isProdukBeda(ctx, product) {
  if (!ctx || !product) return false;
  if (ctx.productId && product.id && ctx.productId === product.id) return false;
  if (!product.nama || !ctx.produkNama) return false;
  const a = kunciProduk(product.nama), b = kunciProduk(ctx.produkNama);
  if (a === b) return false;
  // Varian dengan nama advertiser di belakang ("SERUM NOTELI JATMIKO") → anggap sama
  const wa = a.split(' '), wb = b.split(' ');
  const [kecil, besar] = wa.length <= wb.length ? [wa, wb] : [wb, wa];
  return !kecil.every(w => besar.includes(w));
}

function tglIndo(waktu) {
  if (!waktu) return '-';
  return new Date(waktu).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', timeZone: 'Asia/Jakarta' });
}

function namaPanggilan(nama) {
  const n = String(nama || '').trim().split(/\s+/)[0] || '';
  if (!n || /^\d+$/.test(n)) return '';
  return n.charAt(0).toUpperCase() + n.slice(1).toLowerCase();
}

/**
 * Susun konteks dari daftar order customer (urut terbaru dulu).
 * Return null kalau customer belum punya order yang sampai, atau
 * sedang ada order baru yang masih jalan (biar alur order normal yang pegang).
 */
/**
 * opts.masaPakai: angka (hari per pcs) ATAU object {product_id: hari} dari products.masa_pakai_hari.
 * Kalau produk order terakhir tidak punya nilai → pakai HARI_PER_BOX (sumberMasaPakai 'default').
 */
function susunKonteks(orders, { now = new Date(), masaPakai = null, hariPerBox = null, convState = {}, customer = null } = {}) {
  if (!Array.isArray(orders) || !orders.length) return null;
  const aktif = orders.filter(o => o && o.status !== 'cancelled');
  const sampai = aktif.filter(isOrderSampai);
  if (!sampai.length) return null;

  const last = sampai[0];
  const tSampai = waktuSampai(last);
  // Ada order yang lebih baru dan belum sampai → customer sedang dalam pesanan berjalan
  const adaOrderJalan = aktif.some(o => !isOrderSampai(o)
    && new Date(o.created_at).getTime() > new Date(last.created_at).getTime());
  if (adaOrderJalan) return null;

  // Sedang di tengah alur order baru → jangan ganggu
  if (convState.awaiting_order_confirm || convState.awaiting_order_correction
      || convState.awaiting_bukti_tf || convState.awaiting_qc_tf) return null;

  const hari = hariSejak(tSampai, now);
  let hariPerPcs = null;
  if (typeof masaPakai === 'number') hariPerPcs = masaPakai > 0 ? masaPakai : null;
  else if (masaPakai && last.product_id) hariPerPcs = masaPakaiProduk({ masa_pakai_hari: masaPakai[last.product_id] });
  const sumberMasaPakai = hariPerPcs ? 'produk' : 'default';
  if (!hariPerPcs) hariPerPcs = Number(hariPerBox) > 0 ? Number(hariPerBox) : HARI_PER_BOX;
  const f = tentukanFase(hari, last.qty, hariPerPcs) || {};
  const alamatObj = last.alamat || customer?.alamat || null;

  return {
    orderId:          last.id,
    productId:        last.product_id || null,
    produkNama:       last.product_nama || '',
    qty:              Number(last.qty) || 1,
    metode:           last.metode || '',
    nama:             last.customer_nama || customer?.nama || '',
    sampaiAt:         tSampai,
    hariSejakSampai:  hari,
    fase:             f.fase || null,
    sisaHari:         f.sisaHari ?? null,
    perkiraanHabis:   f.perkiraanHabis ?? null,
    jendelaMauHabis:  f.jendela ?? null,
    masaPakaiPerPcs:  hariPerPcs,
    sumberMasaPakai,
    jumlahOrderSampai: sampai.length,
    alamatText:       formatAlamat(alamatObj),
    wilayah:          wilayahDariAlamat(alamatObj),
  };
}

// ── Prompt untuk webhook ─────────────────────────────────

const ARAHAN_FASE = {
  baru_sampai: 'Barang BARU SAMPAI. Fokus pastikan customer paham cara pakai dan nyaman. JANGAN tawarkan order lagi kecuali customer sendiri yang minta.',
  pemakaian:   'Customer masih dalam masa pemakaian. Tawarkan order lagi HANYA kalau customer sendiri memberi sinyal (tanya stok, tanya harga, bilang cocok/mau tambah).',
  mau_habis:   'Perkiraan produknya hampir habis / baru habis. Boleh ajak order lagi SATU KALI dengan santai supaya pemakaian tidak putus — setelah ditanya kabar pemakaiannya dulu.',
  sudah_lama:  'Pembelian terakhir sudah cukup lama. Sapa ulang dengan hangat; boleh ajak order lagi SATU KALI dengan santai.',
};

/**
 * Bagian system prompt untuk customer lama.
 * @param ctx      hasil susunKonteks / getRepeatContext
 * @param product  baris products (untuk cara_pakai)
 * @param opts.adaBlokAlamatLama  true kalau prompt sudah punya blok [SISTEM - REPEAT ORDER] alamat lama
 */
function buildRepeatPrompt(ctx, product = null, opts = {}) {
  if (!ctx) return '';
  const panggil = namaPanggilan(ctx.nama);
  const kak = panggil ? `kak ${panggil}` : 'kak';
  const lamaHari = ctx.hariSejakSampai == null ? ''
    : ctx.hariSejakSampai <= 0 ? ' (hari ini)'
    : ` (${ctx.hariSejakSampai} hari lalu)`;
  const produkBeda = isProdukBeda(ctx, product);

  let p = `\n\n[SISTEM - CUSTOMER LAMA, BARANG SUDAH SAMPAI]`
    + `\nCustomer ini PELANGGAN LAMA, bukan lead baru. Pesanan sebelumnya sudah diterima.`
    + `\n- Order terakhir: ${ctx.qty} box ${ctx.produkNama || 'produk'}${ctx.metode ? ` (${String(ctx.metode).toUpperCase()})` : ''}, sampai ${tglIndo(ctx.sampaiAt)}${lamaHari}.`
    + (ctx.jumlahOrderSampai > 1 ? `\n- Sudah ${ctx.jumlahOrderSampai}x order sampai. Pelanggan setia, perlakukan dengan hangat.` : '')
    + (ctx.nama ? `\n- Nama penerima: ${ctx.nama}` : '')
    + (ctx.alamatText ? `\n- Alamat pengiriman terakhir: "${ctx.alamatText}"` : '')
    + (produkBeda ? `\n- Catatan: order terakhirnya produk "${ctx.produkNama}", chat ini di produk "${product.nama}". Tanyakan dulu mau produk yang sama atau yang ini.` : '')
    + (ctx.sumberMasaPakai === 'produk' && ctx.perkiraanHabis
        ? `\n- Perkiraan pemakaian (internal, jangan disebut sebagai janji): 1 pcs ± ${ctx.masaPakaiPerPcs} hari, beli ${ctx.qty} → habis sekitar ${ctx.perkiraanHabis} hari setelah sampai${ctx.sisaHari != null ? (ctx.sisaHari >= 0 ? ` (sisa ± ${ctx.sisaHari} hari)` : ` (perkiraan sudah habis ${-ctx.sisaHari} hari lalu)`) : ''}.`
        : '')
    + `\n- Arahan saat ini: ${ARAHAN_FASE[ctx.fase] || ARAHAN_FASE.pemakaian}`
    + `\n\nCARA MELAYANI CUSTOMER LAMA:`
    + `\n1. JANGAN perkenalan produk dari nol, JANGAN tanya keluhan dari awal, JANGAN minta nama/alamat dari nol — datanya sudah ada di atas.`
    + `\n2. Kalau pesannya cuma sapaan / terima kasih / "sudah sampai": balas hangat pakai nama (${kak}), lalu tanya SATU pertanyaan singkat soal pemakaiannya (misal sudah mulai dipakai belum, ada kendala nggak).`
    + `\n3. Kalau tanya cara pakai: jawab dari CARA PAKAI produk, singkat dan jelas.`
    + (product?.cara_pakai ? `\n   CARA PAKAI: ${String(product.cara_pakai).replace(/\s*\n\s*/g, ' | ').slice(0, 600)}` : '')
    + `\n4. Kalau bilang belum ada hasil: tenangkan, jelaskan hasil butuh pemakaian rutin sesuai cara pakai. JANGAN janji hasil dalam waktu tertentu. JANGAN langsung jualan.`
    + `\n5. Kalau ada keluhan tidak nyaman (gatal, perih, iritasi, ruam, dll): sarankan berhenti pakai dulu, minta maaf, bilang tim CS akan bantu cek. JANGAN tawarkan order di chat itu.`
    + `\n6. Kalau customer mau order lagi:`
    + `\n   a. Tanya jumlahnya, sebutkan paket yang ada di DAFTAR HARGA produk saja.`
    + `\n   b. Konfirmasi alamat: "Dikirim ke alamat yang sama ya ${kak}${ctx.alamatText ? `: ${ctx.alamatText}` : ''}${ctx.nama ? `, atas nama ${ctx.nama}` : ''}?"`;
  if (opts.adaBlokAlamatLama) {
    p += `\n   c. Kalau customer bilang sama / iya → ikuti blok [SISTEM - REPEAT ORDER] untuk hitung ongkir. Kalau alamat beda → tanya alamat baru.`;
  } else if (ctx.wilayah) {
    p += `\n   c. Kalau customer bilang sama / iya → langsung tulis [WILAYAH_OK:${ctx.wilayah}] supaya sistem hitung ongkir. Kalau alamat beda → tanya alamat baru.`;
  } else {
    p += `\n   c. Kalau customer bilang sama / iya → lanjut hitung ongkir seperti biasa. Kalau alamat beda → tanya alamat baru.`;
  }
  p += `\n   d. Lanjut alur order biasa (metode bayar → ringkasan konfirmasi).`
    + `\n7. HARGA: pakai harga & paket yang tertulis di produk SAJA. DILARANG menjanjikan diskon, potongan, bonus, harga khusus pelanggan lama, atau promo apa pun yang tidak tertulis.`
    + `\n8. JANGAN bilang pesanan baru "sudah tercatat" / "sudah diproses" sebelum sistem kirim ringkasan konfirmasi dan customer setuju.`
    + `\n9. Jangan maksa. Kalau customer belum mau order, terima dengan baik — pintu selalu terbuka.`;
  return p;
}

// ── Template follow-up proaktif (MATI default) ───────────
//
// Alam review dulu kata-katanya. Placeholder: {kak} {produk}
const FU_TEMPLATES = {
  // 3–5 hari setelah sampai: cek pemakaian, TANPA jualan
  cek_pakai: `Halo {kak} 😊 Paket {produk}-nya sudah sampai beberapa hari lalu ya. Sudah mulai dipakai belum kak? Kalau ada yang mau ditanyakan soal cara pakainya, langsung chat aja ya 🙏`,
  // Menjelang perkiraan habis: ajak lanjut, tanpa janji harga/diskon baru
  mau_habis: `Halo {kak} 😊 Gimana pemakaian {produk}-nya sejauh ini? Kalau dipakai rutin, biasanya sebentar lagi mau habis nih kak. Kalau mau lanjut supaya pemakaiannya nggak putus, kabari aja ya, nanti aku bantu kirim ke alamat yang sama 🙏`,
};

const FU_STAGES = ['cek_pakai', 'mau_habis'];

/**
 * Tentukan stage FU proaktif yang jatuh tempo untuk 1 order sampai.
 * @param ctx  konteks (hariSejakSampai, sisaHari)
 * @param sudahTerkirim  object {cek_pakai: ts, mau_habis: ts} dari conv.state.repeat_fu
 * @return 'cek_pakai' | 'mau_habis' | null
 */
function stageFUJatuhTempo(ctx, sudahTerkirim = {}) {
  if (!ctx || ctx.hariSejakSampai == null) return null;
  const sent = sudahTerkirim || {};
  // mau_habis: mulai beberapa hari sebelum perkiraan habis (maks 5, ikut panjang pemakaian) s/d 7 hari sesudahnya
  const jendela = Math.min(5, ctx.jendelaMauHabis ?? jendelaMauHabis(ctx.perkiraanHabis));
  const masukMauHabis = ctx.sisaHari != null && ctx.sisaHari <= jendela;
  if (!sent.mau_habis && masukMauHabis && ctx.sisaHari >= -7) return 'mau_habis';
  // cek_pakai: hari ke-3 s/d ke-5 setelah sampai, hanya kalau belum masuk jendela mau_habis
  // (produk dengan masa pakai pendek langsung ke mau_habis, tidak dapat 2 pesan berdekatan)
  if (!sent.cek_pakai && !masukMauHabis && ctx.hariSejakSampai >= 3 && ctx.hariSejakSampai <= 5) return 'cek_pakai';
  return null;
}

function isiTemplateFU(stage, ctx) {
  const tpl = FU_TEMPLATES[stage];
  if (!tpl) return null;
  const panggil = namaPanggilan(ctx?.nama);
  return tpl
    .replace(/\{kak\}/g, panggil ? `Kak ${panggil}` : 'Kak')
    .replace(/\{produk\}/g, ctx?.produkNama || 'produk');
}

function isRepeatFUEnabled() {
  return String(process.env.REPEAT_FU_ENABLED || '').toLowerCase() === 'true';
}

// ── Akses DB ─────────────────────────────────────────────

const ORDER_SELECT = 'id,product_id,product_nama,qty,metode,total,alamat,customer_nama,status,sampai,sampai_at,updated_at,created_at,conversation_id';

async function ambilOrdersCustomer(userId, customerId, limit = 10) {
  if (!userId || !customerId) return [];
  return sbGet('orders_new',
    `?user_id=eq.${userId}&customer_id=eq.${customerId}&status=neq.cancelled`
    + `&order=created_at.desc&limit=${limit}&select=${ORDER_SELECT}`
  ).catch(() => []);
}

/**
 * Konteks customer lama untuk webhook. Return null kalau bukan customer lama
 * dengan order sampai (atau sedang ada order baru berjalan).
 */
/**
 * Ambil masa_pakai_hari untuk daftar product_id → {id: hari}.
 * Kalau kolom belum ada (migration belum dijalankan) atau gagal baca → {} (pakai cadangan).
 */
async function ambilMasaPakai(productIds) {
  const ids = [...new Set((productIds || []).filter(Boolean))];
  if (!ids.length) return {};
  const rows = await sbGet('products', `?id=in.(${ids.join(',')})&select=id,masa_pakai_hari`).catch(() => []);
  const map = {};
  for (const r of rows || []) { const n = masaPakaiProduk(r); if (n) map[r.id] = n; }
  return map;
}

async function getRepeatContext({ userId, customer, convState = {}, now = new Date(), product = null } = {}) {
  if (!customer?.id) return null;
  const orders = await ambilOrdersCustomer(userId, customer.id);
  const lastPid = orders.find(isOrderSampai)?.product_id;
  if (!lastPid) return null;
  // Produk chat ini sama dengan produk order terakhir dan kolomnya sudah ikut terbaca → tidak perlu query lagi
  const masaPakai = (product?.id === lastPid && product && 'masa_pakai_hari' in product)
    ? { [lastPid]: masaPakaiProduk(product) }
    : await ambilMasaPakai([lastPid]);
  return susunKonteks(orders, { now, convState, customer, masaPakai });
}

module.exports = {
  HARI_PER_BOX,
  masaPakaiProduk,
  jendelaMauHabis,
  ambilMasaPakai,
  FU_TEMPLATES,
  FU_STAGES,
  hariSejak,
  isOrderSampai,
  tentukanFase,
  formatAlamat,
  wilayahDariAlamat,
  namaPanggilan,
  kunciProduk,
  isProdukBeda,
  susunKonteks,
  buildRepeatPrompt,
  stageFUJatuhTempo,
  isiTemplateFU,
  isRepeatFUEnabled,
  ambilOrdersCustomer,
  getRepeatContext,
};
