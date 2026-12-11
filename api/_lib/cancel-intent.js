/**
 * Cek maksud "batal/cancel" customer pakai Haiku 5.5.
 * Kata batal cuma jadi pemicu — order TIDAK dibatalkan hanya karena ada kata "cancel".
 * Kasus asal: "Klu tdk sesuai sy cancel ya.." (bersyarat) bikin order kebatal otomatis.
 */

const { callClaude } = require('./ai');

const CANCEL_MODEL = 'claude-haiku-5-5';
const CANCEL_TIMEOUT_MS = 12000;

// Pemicu saja — cocok bukan berarti batal
const CANCEL_TRIGGER_RE = /\b(cancel\w*|cencel\w*|batal\w*|tidak jadi|tdk jadi|ga jadi|gak jadi|gk jadi|ngga jadi|nggak jadi|gajadi|gakjadi|gk mau|ga mau|gak mau|nggak mau|tidak mau)\b/i;

const CANCEL_CONFIRM_QUESTION = 'Kakak mau batalin pesanannya? 🙏\n\nBalas *IYA* kalau mau dibatalkan, atau *TIDAK* kalau pesanannya tetap lanjut dikirim ya kak.';

function isCancelTrigger(message) {
  return CANCEL_TRIGGER_RE.test(String(message || ''));
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms)),
  ]);
}

function formatRiwayat(history, limit = 8) {
  return (history || []).slice(-limit)
    .map(m => `${m.role === 'user' ? 'Customer' : 'CS'}: ${String(m.content || '').slice(0, 300)}`)
    .join('\n');
}

/**
 * Klasifikasi maksud pesan yang mengandung kata batal.
 * @returns {Promise<'batal_sekarang'|'bersyarat'|'tanya'|'bukan_batal'|null>} null = Haiku gagal/timeout
 */
async function klasifikasiMaksudBatal({ message, history, sudahOrder, aiKey, aiBase, aiFallback }) {
  try {
    const out = await withTimeout(callClaude(
      'Kamu classifier pesan WhatsApp customer toko online Indonesia. Jawab HANYA satu kata: BATAL_SEKARANG / BERSYARAT / TANYA / BUKAN_BATAL',
      [{ role: 'user', content:
`Status: ${sudahOrder ? 'customer SUDAH punya pesanan yang tercatat' : 'customer BELUM order'}.

Percakapan terakhir:
${formatRiwayat(history)}

Pesan terbaru customer: "${String(message || '').slice(0, 500)}"

Apa maksud pesan terbaru itu?
- BATAL_SEKARANG: customer jelas ingin membatalkan / tidak jadi pesan SEKARANG (contoh: "batalin aja kak", "saya cancel ya", "gak jadi deh").
- BERSYARAT: ancaman atau syarat di masa depan, bukan batal sekarang (contoh: "kalau tidak sesuai saya cancel", "kalau lama mending batal", "klu tdk sesuai sy cancel ya").
- TANYA: bertanya soal pembatalan (contoh: "bisa dibatalin gak?", "kalau batal gimana?").
- BUKAN_BATAL: kata batal/cancel tidak soal pesanannya, atau customer justru tetap lanjut (contoh: "gak mau yang 1 box, mau 2", "jangan dibatalin ya").
Jawab satu kata saja.` }],
      CANCEL_MODEL, aiKey, aiBase, aiFallback,
    ), CANCEL_TIMEOUT_MS);
    const t = String(out || '').toUpperCase();
    if (t.includes('BATAL_SEKARANG')) return 'batal_sekarang';
    if (t.includes('BERSYARAT')) return 'bersyarat';
    if (t.includes('BUKAN_BATAL')) return 'bukan_batal';
    if (t.includes('TANYA')) return 'tanya';
    return null;
  } catch (e) {
    console.log(`[CANCEL-INTENT] Klasifikasi gagal: ${e.message}`);
    return null;
  }
}

/**
 * Baca jawaban customer atas pertanyaan "Kakak mau batalin pesanannya?".
 * @returns {Promise<'ya'|'tidak'|'lain'>} 'lain' juga untuk Haiku gagal → tidak dibatalkan
 */
async function klasifikasiJawabanBatal({ message, history, aiKey, aiBase, aiFallback }) {
  try {
    const out = await withTimeout(callClaude(
      'Kamu classifier pesan WhatsApp customer toko online Indonesia. Jawab HANYA satu kata: YA / TIDAK / LAIN',
      [{ role: 'user', content:
`CS baru saja bertanya ke customer: "Kakak mau batalin pesanannya? Balas IYA kalau mau dibatalkan, atau TIDAK kalau pesanannya tetap lanjut dikirim."

Percakapan terakhir:
${formatRiwayat(history, 6)}

Jawaban customer: "${String(message || '').slice(0, 500)}"

- YA: customer setuju pesanannya dibatalkan (contoh: "iya", "iya batal", "ya kak batalin aja").
- TIDAK: customer mau pesanannya tetap lanjut (contoh: "tidak", "lanjut kak", "jangan dibatalin", "tetap kirim").
- LAIN: tidak menjawab pertanyaan itu, ragu, atau tidak jelas.
Jawab satu kata saja.` }],
      CANCEL_MODEL, aiKey, aiBase, aiFallback,
    ), CANCEL_TIMEOUT_MS);
    const t = String(out || '').toUpperCase().trim();
    if (/^YA\b/.test(t)) return 'ya';
    if (/^TIDAK\b/.test(t)) return 'tidak';
    return 'lain';
  } catch (e) {
    console.log(`[CANCEL-INTENT] Klasifikasi jawaban gagal: ${e.message}`);
    return 'lain';
  }
}

module.exports = {
  CANCEL_CONFIRM_QUESTION,
  isCancelTrigger,
  klasifikasiMaksudBatal,
  klasifikasiJawabanBatal,
};
