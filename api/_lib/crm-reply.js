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
 *
 * Potongan harga di repeat (tanpa mengubah kode lama, pakai sistem voucher spin wheel yang sudah ada):
 *   - Pesan berisi kode voucher spin (TA-XXXXXX) → TIDAK ditangani di sini, supaya alur klaim voucher lama jalan.
 *   - Chat baru repeat membawa state.active_voucher: voucher spin yang sudah diklaim di chat lama,
 *     atau kalau tidak ada, hadiah Promo CRM (crm_promo.hadiah) yang pernah terkirim ke customer ini
 *     dan masih berlaku. Alur closing lama ([ORDER_CONFIRMED]) yang memotong ongkir / harga produk.
 */

const { sbGet, sbPost, sbPatch } = require('./helpers');
const { callClaude } = require('./ai');
const { getContextMessages, saveMessage, updateConvState } = require('./customer');
const { sendWA } = require('./send');
const { detectVoucher, parseVoucherDiscount } = require('./voucher');

const HARI_TAWAR_REPEAT = 7;
const STATUS_BATAL = ['cancelled', 'canceled', 'batal', 'dibatalkan', 'failed', 'retur', 'returned'];
const TRACKING_RTS = ['RTS', 'RETURN TO SHIPPER', 'DELIVERY RETURN', 'PACKAGE RETURNED TO SELLER', 'RETURNED', 'RETUR'];
const MARKER_ORDER = /\[\s*MAU_ORDER\s*\]/i;
const HARI_MS = 86400000;
// Jenis potongan yang dipotong otomatis oleh alur closing lama (process-markers [ORDER_CONFIRMED])
const POTONGAN_OTOMATIS = ['gratis_ongkir', 'potongan_ongkir', 'potongan_ongkir_persen', 'diskon_produk_persen'];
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

function buatPrompt({ product, customer, order, stok, potongan }) {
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
${potongan ? `Potongan      : customer punya ${potongan.prize_name} (${potongan.sumber === 'promo_crm' ? 'dari promo' : 'voucher ' + potongan.code}), otomatis dipotong saat order lagi. Boleh disebut kalau customer tanya harga atau mau order. Jangan janji potongan lain.\n` : ''}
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

function potonganOtomatis(prizeName) {
  return POTONGAN_OTOMATIS.includes(parseVoucherDiscount(prizeName).type);
}

// Voucher spin yang sudah diklaim di chat lama (state.active_voucher) dan dipotong otomatis.
function voucherDariChat(state) {
  const av = state?.active_voucher;
  if (!av?.code || !av.prize_name || !potonganOtomatis(av.prize_name)) return null;
  return { ...av, disc: av.disc || parseVoucherDiscount(av.prize_name), sumber: av.sumber || 'spin' };
}

// Hadiah Promo CRM terakhir yang terkirim ke customer ini, untuk produk ini, masih berlaku, belum dipakai.
async function hadiahPromo({ customerId, productId, now = new Date() }) {
  if (!customerId) return null;
  const sejak = new Date(now.getTime() - 90 * HARI_MS).toISOString();
  const rows = await sbGet('crm_promo_kirim',
    `?customer_id=eq.${customerId}&status=eq.terkirim&hadiah_dipasang_at=is.null&sent_at=gte.${encodeURIComponent(sejak)}` +
    '&select=id,product_id,sent_at,crm_promo(id,nama,hadiah,berlaku_hari,product_ids)&order=sent_at.desc&limit=10').catch(() => []);
  for (const r of rows || []) {
    const pr = r.crm_promo;
    if (!pr?.hadiah || !potonganOtomatis(pr.hadiah)) continue;
    const ids = Array.isArray(pr.product_ids) ? pr.product_ids : [];
    if (productId && ids.length && !ids.includes(productId) && r.product_id !== productId) continue;
    const berlaku = Math.max(1, parseInt(pr.berlaku_hari, 10) || 14);
    if (now.getTime() - new Date(r.sent_at).getTime() > berlaku * HARI_MS) continue;
    return {
      code: `CRM-${String(r.id).slice(0, 8).toUpperCase()}`,
      prize_name: pr.hadiah,
      prize_emoji: '🎁',
      disc: parseVoucherDiscount(pr.hadiah),
      sumber: 'promo_crm',
      promo_id: pr.id,
      promo_kirim_id: r.id,
    };
  }
  return null;
}

// Buat chat baru untuk order ulang. Return conversation baru.
async function bukaChatRepeat({ userId, customer, conversation, product, order, sesiProdukId, potongan }) {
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
      // Dipotong otomatis oleh alur closing lama, lalu di-redeem saat order tercatat
      ...(potongan ? { active_voucher: { code: potongan.code, prize_name: potongan.prize_name, prize_emoji: potongan.prize_emoji || '🎁', disc: potongan.disc, sumber: potongan.sumber } } : {}),
    },
  });
  const baru = rows?.[0] || null;
  if (baru?.id && potongan) {
    if (potongan.sumber === 'promo_crm' && potongan.promo_kirim_id) {
      // Tandai hadiah promo sudah dipasang supaya tidak dipakai dua kali
      await sbPatch('crm_promo_kirim', `?id=eq.${potongan.promo_kirim_id}&hadiah_dipasang_at=is.null`, {
        hadiah_dipasang_at: now, hadiah_conversation_id: baru.id, updated_at: now,
      }).catch(e => console.error('[crm] gagal tandai hadiah promo:', e.message));
    } else {
      // Voucher spin pindah ke chat baru, dilepas dari chat lama supaya tidak dobel
      await updateConvState(conversation.id, { active_voucher: null })
        .catch(e => console.error('[crm] gagal lepas voucher chat lama:', e.message));
    }
  }
  return { baru, wilayah };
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
  // Kode voucher spin wheel → biarkan alur klaim voucher lama yang menangani
  if (detectVoucher(pesan)) return { handled: false };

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
  const potongan = voucherDariChat(state)
    || await hadiahPromo({ customerId: customer?.id, productId: produkOrder?.id || order.product_id }).catch(() => null);

  const history = await getContextMessages(conversation.id, null, 16);
  if (!history.length || history[history.length - 1].role !== 'user') {
    history.push({ role: 'user', content: String(pesan || '').trim() || '(pesan kosong)' });
  }

  const raw = await callClaude(buatPrompt({ product: produkOrder, customer, order, stok, potongan }),
    history, model || 'claude-haiku-5-5', aiKey, aiBase, aiFallback);
  if (!raw || !String(raw).trim()) return { handled: false };

  // ── Customer mau order lagi → chat baru, alur closing lama yang lanjutkan ──
  if (MARKER_ORDER.test(raw)) {
    const { baru, wilayah } = await bukaChatRepeat({ userId, customer, conversation: { ...conversation, state }, product: produkOrder, order, sesiProdukId: product?.id, potongan });
    if (!baru?.id) return { handled: false };
    let balasan = pesanKonfirmasiRepeat({ customer, product: produkOrder, order, wilayah });
    if (potongan) balasan += `\n\n🎁 ${potongan.prize_name} otomatis dipotong di pesanan ini ya kak.`;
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
  potonganOtomatis, voucherDariChat, hadiahPromo, bukaChatRepeat,
};
