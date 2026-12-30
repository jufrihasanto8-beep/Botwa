/**
 * CRM tahap 4 — AI Pendampingan pelanggan lama (file baru, tidak mengubah alur lama).
 *
 * Dipanggil dari satu "pintu" kecil di api/webhook-baileys.js. Menangani pesan HANYA kalau:
 *   1. Saklar produk "AI Pendampingan CRM" nyala (products.crm_ai_pendampingan = true, default mati)
 *   2. Chat ini sudah pernah closing (status 'selesai' + state.closed_order_id)
 *   3. Order terakhir di chat ini paketnya SUDAH SAMPAI (sampai = true), tidak batal / RTS
 *   4. Tidak sedang ada proses lain di chat (konfirmasi batal, masalah pengiriman, bukti TF / QC)
 * Selain itu → { handled: false } dan webhook jalan persis seperti sebelumnya.
 *
 * Mode pendampingan: jawab cara pakai dari Katalog & SOP (product_knowledge), tanya progres,
 * kasih tips. Tawaran repeat hanya kalau stok diperkirakan habis <= 7 hari / sudah habis,
 * atau customer sendiri yang minta.
 *
 * Customer mau order lagi → AI menulis [MAU_ORDER] → dibuat CHAT BARU (status 'baru') untuk
 * customer + produk yang sama, berisi pesan customer + pertanyaan konfirmasi alamat lama & jumlah.
 * Pesan berikutnya otomatis masuk ke chat baru itu (findOrCreateConversation ambil chat terbaru),
 * jadi closing ulang memakai alur closing lama apa adanya (alamat lama → ongkir → COD/TF →
 * catat order → QC/ACC → Mengantar), tanpa mengubah kode closing.
 */

const { sbGet, sbPost } = require('./helpers');
const { callClaude } = require('./ai');
const { getContextMessages, saveMessage } = require('./customer');
const { sendWA } = require('./send');

const HARI_TAWAR_REPEAT = 7;
const STATUS_BATAL = ['cancelled', 'canceled', 'batal', 'dibatalkan', 'failed', 'retur', 'returned'];
const TRACKING_RTS = ['RTS', 'RETURN TO SHIPPER', 'DELIVERY RETURN', 'PACKAGE RETURNED TO SELLER', 'RETURNED', 'RETUR'];
const MARKER_ORDER = /\[\s*MAU_ORDER\s*\]/i;
const HARI_MS = 86400000;
const WIB_MS = 7 * 3600000;

function saklarNyala(product) {
  return product?.crm_ai_pendampingan === true;
}

// Order dianggap "sudah sampai" untuk mode pendampingan
function orderSudahSampai(order) {
  if (!order || order.sampai !== true) return false;
  if (STATUS_BATAL.includes(String(order.status || '').toLowerCase())) return false;
  if (TRACKING_RTS.includes(String(order.status_tracking || '').toUpperCase())) return false;
  return true;
}

// Proses lain yang sedang jalan di chat → biarkan alur lama yang pegang
function adaProsesLain(state) {
  const s = state || {};
  return !!(s.cancel_confirm_pending || s.delivery_issue || s.awaiting_bukti_tf || s.awaiting_qc_tf
    || s.awaiting_order_confirm || s.awaiting_order_correction);
}

function hariKalenderWIB(t) { return Math.floor((new Date(t).getTime() + WIB_MS) / HARI_MS); }

function fmtTgl(t) {
  return t ? new Date(t).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Jakarta' }) : '-';
}

// Hitung H+ dan perkiraan habis (tanggal sampai + durasi per box x qty)
function hitungStok(order, durasi, now = new Date()) {
  const qty = Math.max(1, parseInt(order?.qty, 10) || 1);
  const hariSejak = order?.sampai_at ? Math.max(0, hariKalenderWIB(now) - hariKalenderWIB(order.sampai_at)) : null;
  const d = parseInt(durasi, 10) || 0;
  if (!order?.sampai_at || d <= 0) return { qty, hariSejak, habisAt: null, sisaHari: null };
  const habisAt = new Date(new Date(order.sampai_at).getTime() + d * qty * HARI_MS);
  const sisaHari = hariKalenderWIB(habisAt) - hariKalenderWIB(now);
  return { qty, hariSejak, habisAt, sisaHari };
}

function wilayahDariAlamat(a) {
  if (!a || typeof a !== 'object') return null;
  const w = [a.kelurahan, a.kecamatan, a.kabupaten || a.kota, a.provinsi].filter(Boolean);
  return w.length >= 2 ? w.join(', ') : null;
}

function bundlingTeks(product) {
  const b = Array.isArray(product?.harga_bundling) ? product.harga_bundling : [];
  if (b.length) return b.map(p => `${p.qty} box Rp ${Number(p.harga || 0).toLocaleString('id-ID')}${p.bonus ? ` + bonus ${p.bonus}` : ''}`).join(' | ');
  return product?.harga ? `Rp ${Number(product.harga).toLocaleString('id-ID')} per box` : '(tanyakan ke tim)';
}

function buatPrompt({ product, customer, order, stok }) {
  const csNama = product?.persona_cs_nama || 'Sari';
  const namaProduk = product?.nama || order?.product_nama || 'produk';
  const knowledge = Array.from(String(product?.product_knowledge || '')).slice(0, 4000).join('');
  let stokTeks;
  if (stok.habisAt) {
    stokTeks = stok.sisaHari < 0
      ? `Perkiraan stok SUDAH HABIS sejak ${fmtTgl(stok.habisAt)} (${-stok.sisaHari} hari lalu).`
      : `Perkiraan stok habis ${fmtTgl(stok.habisAt)} (sisa ${stok.sisaHari} hari).`;
  } else {
    stokTeks = 'Perkiraan habis belum diketahui (durasi konsumsi produk belum diisi).';
  }
  const bolehTawar = stok.habisAt && stok.sisaHari <= HARI_TAWAR_REPEAT;

  return `Kamu ${csNama}, CS ${namaProduk} yang dulu melayani customer ini lewat WhatsApp.
Customer ini PELANGGAN LAMA dan paketnya SUDAH SAMPAI. Kamu sekarang di MODE PENDAMPINGAN, bukan mode jualan.

DATA PESANAN TERAKHIR
Nama customer : ${customer?.nama || '-'}
Produk        : ${namaProduk}, ${stok.qty} box, bayar ${String(order?.metode || '-').toUpperCase()}
Paket diterima: ${fmtTgl(order?.sampai_at)}${stok.hariSejak != null ? ` (sudah ${stok.hariSejak} hari)` : ''}
Stok          : ${stokTeks}
Harga sekarang: ${bundlingTeks(product)}

INFO PRODUK (cara pakai, aturan, manfaat — satu-satunya sumber fakta):
${knowledge || '(belum diisi — jangan klaim apa pun soal cara pakai atau manfaat)'}

TUGAS
1. Jawab pertanyaan customer soal cara pakai, takaran, waktu pakai, penyimpanan, efek dari INFO PRODUK. Kalau infonya tidak ada, bilang jujur akan ditanyakan ke tim, JANGAN mengarang.
2. Tanya progres pemakaian dengan natural dan kasih tips supaya rutin dipakai. Jangan lebay soal manfaat, jangan janji sembuh.
3. Kalau customer cerita efek yang tidak enak atau keluhan berat, sarankan berhenti dulu dan konsultasi ke tenaga kesehatan, bilang tim CS akan bantu.
4. Kalau customer komplain soal paket (rusak, kurang, salah), minta maaf, minta foto/detailnya, bilang tim CS akan bantu. Jangan janji refund atau kirim ulang.
5. JANGAN menawarkan beli lagi${bolehTawar ? ', KECUALI satu kali dengan ringan karena stoknya hampir/sudah habis (mis. "stoknya kira-kira mau habis ya kak, mau sekalian disiapkan lagi?")' : ''}. Kalau customer sendiri tanya harga atau mau beli, boleh jawab. Kalau customer menolak atau belum mau, jangan ditawari lagi.
6. Kalau customer JELAS mau order lagi sekarang (mis. "mau order lagi", "kirim 2 box lagi ya", "pesan lagi kak", menjawab "iya" atas tawaranmu), balas HANYA dengan teks [MAU_ORDER] tanpa kata lain. Sistem yang akan lanjutkan proses ordernya.
7. Jangan minta alamat, jangan hitung ongkir, jangan tanya COD/transfer, jangan tulis ringkasan pesanan atau marker lain di mode ini.

GAYA: WhatsApp, santai, hangat, pakai "kak", 1-3 kalimat, tanpa bullet, tanpa sapaan ulang kalau sudah ngobrol.`;
}

function bersihkan(teks) {
  return String(teks || '')
    .replace(MARKER_ORDER, '')
    .replace(/\[(?:ORDER_[A-Z_]*|WILAYAH_OK[^\]]*|CEK_ONGKIR[^\]]*|ALAMAT_OK[^\]]*|GANTI_KURIR[^\]]*|KIRIM_FOTO|ESKALASI[^\]]*)\]/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function pesanKonfirmasiRepeat({ customer, product, order, wilayah }) {
  const nama = (customer?.nama || '').split(' ')[0];
  const sapa = nama && !/^\d+$/.test(nama) ? `kak ${nama}` : 'kak';
  const produk = product?.nama || order?.product_nama || 'produknya';
  const alamat = wilayah ? `masih sama ke ${wilayah}` : 'masih sama seperti sebelumnya';
  return `Siap ${sapa} 🙏 Aku siapkan lagi ${produk} ya. Alamat pengirimannya ${alamat}? Sekalian mau ambil berapa box kak?`;
}

// Buat chat baru untuk order ulang. Return conversation baru.
async function bukaChatRepeat({ userId, customer, conversation, product, order, sesiProdukId }) {
  const now = new Date().toISOString();
  const wilayah = wilayahDariAlamat(order?.alamat) || conversation?.state?.prev_wilayah || null;
  const rows = await sbPost('conversations', {
    user_id: userId,
    customer_id: customer.id,
    sumber: ['form', 'ctwa', 'inbound'].includes(conversation?.sumber) ? conversation.sumber : 'inbound',
    // Sama dengan produk nomor WA yang menerima, supaya pesan berikutnya masuk ke chat baru ini
    product_id: sesiProdukId || conversation?.product_id || product?.id || order?.product_id || null,
    status: 'baru',
    prioritas: 'high',
    last_msg_at: now,
    state: {
      tahap: 'sambut',
      produk_locked: true,
      is_form_lead: false,
      // Dipakai prompt REPEAT ORDER yang sudah ada: tunjukkan alamat lama, [WILAYAH_OK] kalau sama
      reopened_at: now,
      prev_wilayah: wilayah,
      crm_repeat: { dari_conversation_id: conversation.id, dari_order_id: order?.id || null, at: now },
    },
  });
  return { baru: rows?.[0] || null, wilayah };
}

/**
 * @returns {Promise<{handled: boolean, aksi?: string, conversationBaruId?: string}>}
 */
async function tanganiCRM({ conversation, convState, customer, product, userId, waSession, replyJid, pesan, aiKey, aiBase, aiFallback, model }) {
  if (!saklarNyala(product)) return { handled: false };
  const state = convState || conversation?.state || {};
  if (conversation?.status !== 'selesai' || !state.closed_order_id) return { handled: false };
  if (adaProsesLain(state)) return { handled: false };
  if (!aiKey) return { handled: false };

  const orders = await sbGet('orders_new',
    `?conversation_id=eq.${conversation.id}&order=created_at.desc&limit=1` +
    '&select=id,product_id,product_nama,qty,metode,status,status_tracking,sampai,sampai_at,alamat');
  const order = orders?.[0];
  if (!orderSudahSampai(order)) return { handled: false };

  // Info produk sesuai order (chat lama bisa beda produk dengan nomor WA yang menerima)
  let produkOrder = product;
  if (order.product_id && order.product_id !== product?.id) {
    const p = await sbGet('products', `?id=eq.${order.product_id}&limit=1`).catch(() => []);
    if (p?.[0]) produkOrder = p[0];
  }
  const stok = hitungStok(order, produkOrder?.durasi_konsumsi_hari);

  const history = await getContextMessages(conversation.id, null, 16);
  if (!history.length || history[history.length - 1].role !== 'user') {
    history.push({ role: 'user', content: String(pesan || '').trim() || '(pesan kosong)' });
  }

  const raw = await callClaude(buatPrompt({ product: produkOrder, customer, order, stok }),
    history, model || 'claude-haiku-5-5', aiKey, aiBase, aiFallback);
  if (!raw || !String(raw).trim()) return { handled: false };

  // ── Customer mau order lagi → chat baru, alur closing lama yang lanjutkan ──
  if (MARKER_ORDER.test(raw)) {
    const { baru, wilayah } = await bukaChatRepeat({ userId, customer, conversation, product: produkOrder, order, sesiProdukId: product?.id });
    if (!baru?.id) return { handled: false };
    const balasan = pesanKonfirmasiRepeat({ customer, product: produkOrder, order, wilayah });
    await saveMessage(baru.id, 'customer', String(pesan || '').trim() || '(mau order lagi)');
    const { wamid } = await sendWA(waSession, replyJid, balasan).catch(() => ({}));
    await saveMessage(baru.id, 'ai', balasan, wamid || null);
    await saveMessage(conversation.id, 'ai', `[CRM] Customer mau order lagi, dilanjutkan di chat baru. ${balasan}`);
    console.log(`[crm] conv ${conversation.id}: mau order lagi → chat baru ${baru.id}`);
    return { handled: true, aksi: 'repeat_chat_baru', conversationBaruId: baru.id };
  }

  const balasan = bersihkan(raw);
  if (!balasan) return { handled: false };
  const { wamid } = await sendWA(waSession, replyJid, balasan).catch(() => ({}));
  await saveMessage(conversation.id, 'ai', balasan, wamid || null);
  console.log(`[crm] conv ${conversation.id}: balasan pendampingan (H+${stok.hariSejak ?? '?'}, sisa ${stok.sisaHari ?? '?'} hari)`);
  return { handled: true, aksi: 'pendampingan' };
}

module.exports = {
  tanganiCRM,
  // untuk tes
  saklarNyala, orderSudahSampai, adaProsesLain, hitungStok, wilayahDariAlamat, buatPrompt, bersihkan, pesanKonfirmasiRepeat,
};
