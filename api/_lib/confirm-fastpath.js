// ── Jalan pintas konfirmasi order (tanpa AI) ─────────────────────────
// Dipakai di webhook-baileys.js saat awaiting_order_confirm.
// Jalan pintas HANYA boleh dipakai kalau:
//   1. pesan terakhir dari pihak toko (ai/cs) memang ringkasan / permintaan konfirmasi pesanan, dan
//   2. pesan customer jelas berarti setuju.
// Selain itu pesan dicek AI (klasifikasiJawaban) dengan konteks chat.
// Kasus: bot nanya "Sudah berapa lama kak merasa kondisi ini?", customer jawab "Sudah lama"
// → dulu kebaca setuju dan order langsung dibuat.

// Kata setuju yang jelas: boleh diikuti kata lain ("iya kak", "oke lanjut").
const KATA_SETUJU_JELAS = 'iya|ia|ya|oke|ok|okey|bener|betul|siap|siyap|sip|setuju|benar|yap|yep|yup|yoi|yes|yess|mantap|mantab|lanjut|lanjutkan|lanjutin|gas|gass|deal|acc|cus|cuss|iyalah|yalah|okelah|sikat|hayuk|ayuk|yok|yuk|monggo';

// Kata ambigu: "sudah lama", "jadi gimana", "boleh tanya", "baik juga" bukan setuju.
// Hanya dianggap setuju kalau seluruh pesan cuma kata ini + kata pelengkap di bawah.
const KATA_AMBIGU = 'sudah|suda|udah|uda|jadi|boleh|baik|beres|fix|done|amin';
const KATA_PELENGKAP = [
  // penegas setuju
  'bener', 'benar', 'betul', 'sesuai', 'cocok', 'ok', 'oke', 'okey', 'lanjut', 'lanjutkan', 'iya', 'ya', 'siap', 'sip', 'setuju', 'aman',
  // sapaan
  'kak', 'ka', 'kk', 'kakak', 'min', 'admin', 'mba', 'mbak', 'mas', 'pak', 'bu', 'bang', 'gan', 'sis', 'de', 'dek', 'dik', 'mi', 'ji',
  // partikel
  'deh', 'dong', 'aja', 'saja', 'nih', 'lah', 'kok', 'sih', 'semua', 'semuanya', 'itu', 'gitu', 'begitu',
  // maksud kirim/order
  'kirim', 'dikirim', 'kirimkan', 'order', 'pesan', 'ambil', 'proses', 'diproses',
].join('|');

const RE_SETUJU_JELAS = new RegExp(`^(${KATA_SETUJU_JELAS})\\b`, 'i');
const RE_AMBIGU_SAJA  = new RegExp(`^(${KATA_AMBIGU})(\\s+(${KATA_PELENGKAP}))*$`, 'i');
const RE_PENOLAK = /\b(cod|transfer|tf|box|pcs|kotak|dus|salah|ganti|ubah|bukan|koreksi|ralat|perbaiki|tapi|tp|tpi|cuma|cm|kalau|klw|kalo|takut|mahal|kurang|tidak|tdk|gak|ga|gk|nggak|ngga|enggak|belum|blm|batal|cancel|jangan)\b/i;

// Normalize: huruf berulang "yaa"→"ya", "sipp"→"sip", singkatan "sdh"→"sudah"
function normalisasiKonfirmasi(message) {
  const msgLower = String(message || '').toLowerCase().trim();
  const msgNorm = msgLower
    .replace(/([aeiou])\1+$/g, '$1').replace(/([aeiou])\1+\b/g, '$1')
    .replace(/([bcdfghjklmnpqrstvwxyz])\1+$/g, '$1').replace(/([bcdfghjklmnpqrstvwxyz])\1+\b/g, '$1');
  return msgNorm
    .replace(/\bsdh\b/g, 'sudah').replace(/\budh\b/g, 'udah').replace(/\bdah\b/g, 'udah')
    .replace(/\bbnr\b/g, 'benar').replace(/\bbner\b/g, 'bener')
    .replace(/\biy\b/g, 'iya').replace(/\biyah\b/g, 'iya').replace(/\byah\b/g, 'ya')
    .replace(/\bia\b/g, 'iya').replace(/\biyaa+\b/g, 'iya')
    .replace(/\blgsg\b/g, 'lanjut');
}

// Pesan customer jelas berarti setuju? (tanpa melihat konteks)
function isSetujuSingkat(message) {
  const msgLower = String(message || '').toLowerCase().trim();
  if (!msgLower || msgLower.length > 30 || msgLower.includes('?')) return false;
  if (/\d/.test(msgLower) || RE_PENOLAK.test(msgLower)) return false;
  const msgExpand = normalisasiKonfirmasi(message)
    .replace(/[.,!~]+/g, ' ')
    .replace(/[^\p{L}\s]/gu, ' ')   // buang emoji
    .replace(/\s+/g, ' ').trim();
  return RE_SETUJU_JELAS.test(msgExpand) || RE_AMBIGU_SAJA.test(msgExpand);
}

// ── Pesan customer berupa pertanyaan / permintaan (bukan setuju, bukan koreksi data) ──
// Kasus: "BRP hari Sampek nys" saat menunggu konfirmasi dulu diklasifikasi SETUJU → order langsung
// diproses dan pertanyaannya tidak dijawab. "jgn nti peot 2 kotak nya" diklasifikasi KOREKSI →
// bot balas "Bagian mana yang perlu diperbaiki?".
const RE_KATA_TANYA = /\?|\b(berapa|brp|brapa|brpa|kapan|kpn|gimana|gmn|gmna|bagaimana|apakah|apa|kenapa|knp|mengapa|bisakah|bolehkah|adakah|dimana|dmn|siapa)\b/i;
const RE_KATA_PERMINTAAN = /\b(jangan|jgn|tolong|tlg|mohon|minta|semoga|usahakan|pastikan|dibungkus|bungkus|packing|dipacking|bubble)\b/i;
const RE_KATA_KOREKSI = /\b(salah|ganti|ubah|diubah|ralat|koreksi|keliru|perbaiki|benerin|betulin|bukan|tukar|batal|cancel)\b/i;

function isPertanyaan(message) {
  return RE_KATA_TANYA.test(normalisasiKonfirmasi(message));
}

// Diawali kata setuju yang jelas ("iya kak, berapa hari sampai?") → tetap dianggap setuju
function diawaliSetuju(message) {
  const t = normalisasiKonfirmasi(message).replace(/[^\p{L}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  return RE_SETUJU_JELAS.test(t) || /^(udah|sudah) (pas|benar|bener|betul|sesuai|oke|ok)\b/i.test(t);
}

// Pertanyaan / permintaan (packing, pengiriman) TANPA kata setuju dan TANPA kata koreksi
function isTanyaTanpaSetuju(message) {
  const t = normalisasiKonfirmasi(message);
  if (diawaliSetuju(message) || RE_KATA_KOREKSI.test(t)) return false;
  return RE_KATA_TANYA.test(t) || RE_KATA_PERMINTAAN.test(t);
}

// Pesan toko (ai/cs) ini ringkasan / permintaan konfirmasi pesanan?
function isPesanMintaKonfirmasi(isi) {
  const t = String(isi || '').trim();
  if (!t) return false;
  return /^✅?\s*\*?Konfirmasi Order\b/i.test(t)               // ringkasan konfirmasi (buildCustomerConfirmMsg)
    || /^\[Konfirmasi FU Stage/i.test(t)                         // follow-up konfirmasi dari VPS
    || /tinggal konfirmasi/i.test(t)                             // "data di ringkasan sudah sesuai, tinggal konfirmasi saja"
    || /sudah (bener|benar|sesuai) kak\?\s*\S{0,4}\s*$/i.test(t); // penutup ringkasan "Sudah bener kak? 😊"
}

module.exports = { normalisasiKonfirmasi, isSetujuSingkat, isPesanMintaKonfirmasi, isPertanyaan, diawaliSetuju, isTanyaTanpaSetuju };
