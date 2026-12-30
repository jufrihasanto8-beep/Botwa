// ── Deteksi batal order ─────────────────────────────────────────────
// Dipakai di webhook-baileys.js.
//
// Kasus 30 Des (Rawasia, PRIMAGOLD AKMAL): customer kirim voice note panjang yang
// kebetulan berisi "tadi mau cancel ini order" dan "kalau tidak mau tidak usah".
// Dulu kata kunci itu langsung bikin order cancelled + notif "Pembatalan Order",
// dan notifnya kekirim lagi tiap VN baru (penanda batal kehapus saat chat dibuka ulang).
//
// Sekarang:
//   1. Kata kunci dicek di teks customer yang bersih (isi VN / teks biasa),
//      bukan di bungkus "[SISTEM: Customer kirim voice note ...]".
//   2. Kata kunci cuma saringan awal; AI yang memutuskan apakah customer
//      memang minta batal (cerita, pengandaian, komplain = bukan batal).
//   3. Setelah closing, bot tanya dulu "mau dibatalkan?" dan baru batal kalau customer jawab ya.
//   4. Notif batal sekali per order (state.cancel_order_id, ikut dipertahankan saat chat dibuka ulang).

const { callClaude } = require('./ai');

const RE_KATA_BATAL = /\b(cancel|cancle|batal|batalin|batalkan|dibatalkan|dibatalin|tidak jadi|tdk jadi|ga jadi|gak jadi|gk jadi|ngga jadi|nggak jadi|gk mau|ga mau|gak mau|tidak mau)\b/i;

// Pertanyaan konfirmasi batal berlaku 2 hari; setelah itu dianggap kedaluwarsa
const MASA_BERLAKU_KONFIRMASI_MS = 48 * 60 * 60 * 1000;

const RE_BUNGKUS_VN = /^\[SISTEM: Customer kirim voice note, isi: "([\s\S]*)"\. Balas sesuai isi voice note tersebut[\s\S]*\]$/;

// Teks customer yang boleh dicek kata batal:
// - voice note → isi transkripsinya saja
// - pesan bungkus sistem lain (sticker, video, dokumen, VN noise) → kosong
// - teks biasa → apa adanya
function teksUntukDeteksiBatal(message, vnTranskripsi) {
  if (vnTranskripsi) return String(vnTranskripsi).trim();
  const m = String(message || '').trim();
  if (!m) return '';
  const vn = m.match(RE_BUNGKUS_VN);
  if (vn) return vn[1].trim();
  if (m.startsWith('[SISTEM')) return '';
  return m;
}

function adaKataBatal(teks) {
  return RE_KATA_BATAL.test(String(teks || ''));
}

// Isi pesan riwayat untuk konteks AI: bungkus VN diganti jadi "(voice note) ..."
function bersihkanIsi(isi) {
  const s = String(isi || '');
  const vn = s.match(RE_BUNGKUS_VN);
  if (vn) return `(voice note) ${vn[1]}`;
  return s;
}

function formatRiwayat(riwayat) {
  return (riwayat || [])
    .map(m => `${m.role === 'customer' ? 'Customer' : 'CS'}: ${bersihkanIsi(m.isi).slice(0, 300)}`)
    .join('\n');
}

// Pertanyaan konfirmasi batal masih menunggu jawaban?
function konfirmasiBatalAktif(pending, sekarang = Date.now()) {
  if (!pending || !pending.asked_at) return false;
  const t = new Date(pending.asked_at).getTime();
  if (!Number.isFinite(t)) return false;
  return sekarang - t < MASA_BERLAKU_KONFIRMASI_MS;
}

// Kunci order untuk penanda "sudah diproses batal" (sekali per order)
function kunciOrderBatal(closedOrderId, conversationId) {
  return closedOrderId || `conv:${conversationId}`;
}

// Order yang masih masuk akal dibatalkan: belum batal/retur, belum sampai/selesai
function orderBisaDibatalkan(order) {
  if (!order) return true; // tidak ada data order → biarkan alur konfirmasi jalan
  const st = String(order.status || '').toLowerCase();
  if (['cancelled', 'canceled', 'batal', 'retur', 'selesai'].includes(st)) return false;
  if (order.sampai) return false;
  return true;
}

// AI: apakah pesan terbaru customer JELAS minta batal? → 'BATAL' | 'BUKAN'
// Kalau AI gagal → 'BUKAN' (lebih aman: tidak ada yang kebatal karena error)
async function cekNiatBatal({ teks, riwayat, sudahClosing, namaProduk, aiKey, aiBase, aiFallback }) {
  const konteks = sudahClosing
    ? `Customer SUDAH memesan ${namaProduk || 'produk'} dan pesanannya sedang diproses/dikirim.`
    : `Customer sedang ditawari ${namaProduk || 'produk'} dan belum memesan.`;
  const contohBatal = sudahClosing
    ? `"batalin aja kak pesanan saya", "saya ga jadi pesan", "cancel ya kak orderannya", "tidak jadi ambil kak"`
    : `"ga jadi beli kak", "batal aja kak", "saya tidak mau beli", "nanti aja ga jadi"`;
  try {
    const hasil = await callClaude(
      'Kamu classifier pesan customer toko online. Jawab HANYA satu kata: BATAL / BUKAN',
      [{ role: 'user', content:
`${konteks}

Percakapan terakhir:
${formatRiwayat(riwayat) || '-'}

Pesan customer terbaru: "${String(teks).slice(0, 1500)}"

Apakah di pesan terbaru ini customer SENDIRI dengan JELAS minta ${sudahClosing ? 'pesanannya dibatalkan sekarang' : 'tidak jadi beli'}?
- BATAL = jelas minta batal, contoh: ${contohBatal}
- BUKAN = semua yang lain, termasuk:
  • cerita yang kebetulan ada kata batal/cancel ("tadi mau cancel ini order, tapi ...", "kemarin sempat mau batal")
  • kalimat pengandaian/bersyarat ("kalau tidak mau tidak usah", "kalau mahal ga jadi deh")
  • "tidak mau"/"ga mau" untuk hal lain ("ga mau ribet", "tidak mau kotaknya rusak")
  • komplain barang rusak/telat, nanya harga/ongkir, minta tukar/tambah, ragu tapi tidak minta batal
  • membicarakan orang lain
Kalau ragu → BUKAN.
Jawab SATU KATA saja.` }],
      'claude-haiku-5-5',
      aiKey, aiBase, aiFallback
    );
    const k = String(hasil || '').trim().toUpperCase();
    return k.startsWith('BATAL') ? 'BATAL' : 'BUKAN';
  } catch (e) {
    console.error('[batal] cekNiatBatal error:', e.message);
    return 'BUKAN';
  }
}

// AI: jawaban customer atas pertanyaan "mau dibatalkan?" → 'YA' | 'TIDAK' | 'LAIN'
async function klasifikasiJawabanBatal({ teks, riwayat, aiKey, aiBase, aiFallback }) {
  try {
    const hasil = await callClaude(
      'Kamu classifier pesan customer toko online. Jawab HANYA satu kata: YA / TIDAK / LAIN',
      [{ role: 'user', content:
`Toko baru saja bertanya ke customer apakah pesanannya mau DIBATALKAN.

Percakapan terakhir:
${formatRiwayat(riwayat) || '-'}

Pesan customer terbaru: "${String(teks).slice(0, 1500)}"

- YA = customer jelas setuju pesanannya dibatalkan ("ya", "iya batalin", "batal aja kak", "iya cancel")
- TIDAK = customer mau pesanannya tetap lanjut / tidak jadi batal ("tidak", "lanjut", "jangan dibatalkan", "tetap kirim")
- LAIN = bukan jawaban atas pertanyaan itu, atau tidak jelas (nanya hal lain, komplain, cerita)
Kalau ragu antara YA dan yang lain → LAIN.
Jawab SATU KATA saja.` }],
      'claude-haiku-5-5',
      aiKey, aiBase, aiFallback
    );
    const k = String(hasil || '').trim().toUpperCase();
    if (k.startsWith('YA')) return 'YA';
    if (k.startsWith('TIDAK')) return 'TIDAK';
    return 'LAIN';
  } catch (e) {
    console.error('[batal] klasifikasiJawabanBatal error:', e.message);
    return 'LAIN';
  }
}

function pesanTanyaBatal(namaProduk) {
  return `Kak, mau kami pastikan dulu ya 🙏 Pesanan *${namaProduk || 'kakak'}* mau *dibatalkan*?\n\nBalas *YA* kalau mau dibatalkan, atau *TIDAK* kalau pesanannya tetap lanjut ya kak 😊`;
}

function notifBatal({ namaCustomer, hpCustomer, namaProduk, alasan, noResi, chatLink }) {
  const alasanBersih = String(alasan || '-').replace(/\s+/g, ' ').trim().slice(0, 200);
  let teks = `❌ *Pembatalan Order*\n\n👤 ${namaCustomer || '-'} (${hpCustomer || '-'})\n🛒 ${namaProduk || '-'}\n💬 Alasan: "${alasanBersih}"`;
  if (noResi) {
    teks += `\n\n⚠️ Sudah ada resi *${noResi}*. Batalkan dulu di kurir, lalu ubah status order di Botwa.`;
  }
  teks += `\n\n🔗 Lihat percakapan:\n${chatLink}`;
  return teks;
}

module.exports = {
  RE_KATA_BATAL,
  teksUntukDeteksiBatal,
  adaKataBatal,
  bersihkanIsi,
  konfirmasiBatalAktif,
  kunciOrderBatal,
  orderBisaDibatalkan,
  cekNiatBatal,
  klasifikasiJawabanBatal,
  pesanTanyaBatal,
  notifBatal,
};
