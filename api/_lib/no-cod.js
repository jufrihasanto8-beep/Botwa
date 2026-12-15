/**
 * Wilayah tanpa COD — sekali state.ongkir.cod_available === false, bot TIDAK BOLEH
 * menyebut / menawarkan COD lagi sampai akhir percakapan. Langsung arahkan ke Transfer.
 *
 * Dipakai di 3 lapis:
 *  1) aturan keras di system prompt (setiap pesan)        → NO_COD_RULE
 *  2) template/hint ongkir yang tidak menampilkan COD     → isNoCOD()
 *  3) pengaman terakhir sebelum balasan AI dikirim         → cariTawaranCOD() / buangTawaranCOD()
 */

/** true kalau wilayah sudah pasti tidak bisa COD (semua kurir ke sana tidak support COD). */
function isNoCOD(ongkir) {
  return !!ongkir && ongkir.cod_available === false;
}

/** Aturan keras untuk system prompt. totalTF opsional (angka) supaya AI pakai angka yang benar. */
function buildNoCODRule(ongkir, { blacklist = false } = {}) {
  const fmt = n => `Rp ${Number(n || 0).toLocaleString('id-ID')}`;
  const tf = Number(ongkir?.totalTransfer) > 0 ? ` Total Transfer saat ini ${fmt(ongkir.totalTransfer)} via ${ongkir.ekspedisi || 'kurir'}.` : '';
  if (blacklist || ongkir?.cod_blacklist) return buildBlacklistRule(tf);
  return `\n\n[SISTEM - WILAYAH TANPA COD — ATURAN PALING PENTING, MENGALAHKAN SEMUA ATURAN LAIN]
Wilayah customer ini TIDAK BISA COD (semua kurir ke sana tidak support COD). Pembayaran HANYA Transfer.${tf}
- DILARANG menawarkan COD, menulis total/harga COD, atau bertanya "COD atau transfer?" / "transfer atau COD?" di pesan manapun sampai percakapan selesai — termasuk saat customer ganti kurir, ganti jumlah, atau tanya ulang harga.
- DILARANG bertanya kurir/ekspedisi apa yang biasa dipakai customer. Kurir mengikuti yang tersedia.
- Semua total yang kamu sebut HANYA total Transfer. Abaikan angka COD dari data manapun.
- Kalau customer minta / tanya COD → jawab jujur singkat bahwa COD belum tersedia untuk wilayahnya, lalu langsung ajak lanjut Transfer (sebut keamanan transfer & garansi dari data produk kalau ada). JANGAN janji COD bisa diusahakan.
- Kalau customer setuju order → metode="Transfer" di [ORDER_DATA]. JANGAN pernah tulis metode="COD".
- Jangan menyinggung COD sama sekali kalau customer tidak membahasnya.`;
}

/**
 * Nomor customer pernah RTS (paket COD ditolak/kembali) → COD dimatikan untuk semua produk.
 * Alasan ini internal: JANGAN disebut ke customer, dan jangan menyalahkan wilayah.
 */
const PESAN_TF_SAJA = 'Untuk pesanan kali ini pembayarannya via Transfer dulu ya kak 🙏';
function buildBlacklistRule(tf = '') {
  return `\n\n[SISTEM - PEMBAYARAN HANYA TRANSFER — ATURAN PALING PENTING, MENGALAHKAN SEMUA ATURAN LAIN]
Untuk customer ini pembayaran HANYA Transfer, COD tidak tersedia (keputusan internal toko).${tf}
- DILARANG menawarkan COD, menulis total/harga COD, atau bertanya "COD atau transfer?" di pesan manapun sampai percakapan selesai.
- Semua total yang kamu sebut HANYA total Transfer. Abaikan angka COD dari data manapun.
- Kalau customer minta / tanya COD → jawab singkat dan sopan: "${PESAN_TF_SAJA}", lalu ajak lanjut Transfer (sebut keamanan transfer & garansi dari data produk kalau ada). JANGAN sebut alasannya, JANGAN bilang wilayahnya tidak bisa COD, JANGAN singgung paket sebelumnya yang kembali, JANGAN janji COD bisa diusahakan.
- Kalau customer setuju order → metode="Transfer" di [ORDER_DATA]. JANGAN pernah tulis metode="COD".
- Jangan menyinggung COD sama sekali kalau customer tidak membahasnya.`;
}

/** Kalimat pembuka saat COD ditolak: nomor blacklist tidak disebut alasan wilayah. */
function awalanTanpaCOD(blacklist) {
  return blacklist ? PESAN_TF_SAJA : 'Mohon maaf kak, untuk wilayah kakak belum tersedia pengiriman COD 🙏';
}

// Kalimat yang menyebut COD tapi berupa penolakan/penjelasan ("COD belum tersedia") — boleh.
const NEGASI_RE = /\b(belum|tidak|tdk|tak|nggak|ngga|enggak|engga|gak|ga|gk|blm|belom|bukan|tanpa)\b|\bmaaf\b/i;
const COD_RE = /\bcod\b/i;

/** Pecah teks jadi kalimat, pertahankan pemisah baris. */
function pecahKalimat(baris) {
  // Titik di angka (Rp 293.000) bukan akhir kalimat → pisah hanya kalau tanda baca diikuti spasi/akhir baris
  return baris.match(/.+?(?:[.!?]+(?=\s|$)\s*|$)/g) || [baris];
}

/** Kalimat yang menawarkan COD (menyebut COD tanpa penolakan). */
function cariTawaranCOD(teks) {
  if (!teks || !COD_RE.test(teks)) return [];
  const hasil = [];
  for (const baris of String(teks).split('\n')) {
    if (!COD_RE.test(baris)) continue;
    for (const k of pecahKalimat(baris)) {
      if (COD_RE.test(k) && !NEGASI_RE.test(k)) hasil.push(k.trim());
    }
  }
  return hasil;
}

/**
 * Buang kalimat yang menawarkan COD. Baris yang isinya cuma tawaran COD (mis. "📦 COD: TOTAL Rp 293.000")
 * dihapus utuh. Kalau pertanyaan "transfer atau COD?" terbuang, tambahkan ajakan lanjut Transfer.
 */
function buangTawaranCOD(teks) {
  if (!teks) return teks;
  let adaPertanyaanHilang = false;
  const barisBaru = [];
  // "Total Transfer Rp X / COD Rp Y" → buang bagian COD-nya saja, Transfer tetap
  const awal = String(teks).replace(/\s*[\/|]\s*(?:total\s+)?COD\b[^\n\/|?!]*?Rp\s?[\d.]+/gi, '');
  for (const baris of awal.split('\n')) {
    if (!COD_RE.test(baris)) { barisBaru.push(baris); continue; }
    const sisa = pecahKalimat(baris).filter(k => {
      const tawar = COD_RE.test(k) && !NEGASI_RE.test(k);
      if (tawar && /\?/.test(k)) adaPertanyaanHilang = true;
      return !tawar;
    }).join('').trimEnd();
    // Baris yang tinggal emoji/tanda baca saja → buang
    if (/[a-z0-9]/i.test(sisa)) barisBaru.push(sisa);
  }
  let out = barisBaru.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (out && adaPertanyaanHilang && !/\?/.test(out)) {
    out += '\n\nLanjut via Transfer ya kak? 😊';
  }
  return out;
}

/** Ganti label kurir di tabel allRates — TF saja. */
function barisKurirTF(r, fmt) {
  const potongan = r.ongkir !== r.ongkirPromo ? ` (hemat ${fmt(r.ongkir - r.ongkirPromo)})` : '';
  return `- ${r.nama}: ongkir ${fmt(r.ongkir)}${potongan} → Transfer total ${fmt(r.totalTF)}`;
}

/**
 * Pengaman terakhir sebelum kirim: balasan AI masih menawarkan COD padahal wilayah tanpa COD.
 * 1) minta AI tulis ulang tanpa COD (dibatasi waktu supaya tidak lewat limit 60 detik Vercel),
 * 2) kalau masih ada / gagal → buang kalimat tawaran COD secara deterministik,
 * 3) kalau hasilnya kosong → kalimat aman arah Transfer.
 */
async function bersihkanTawaranCOD(reply, ongkir, { aiKey, aiBase, aiFallback, chatModel, timeoutMs = 12000 } = {}) {
  const fmt = n => `Rp ${Number(n || 0).toLocaleString('id-ID')}`;
  console.log(`[no-cod] ⚠️ Balasan AI menawarkan COD di wilayah tanpa COD: ${JSON.stringify(cariTawaranCOD(reply)).slice(0, 200)}`);
  let hasil = '';
  if (aiKey) {
    try {
      const { callClaude } = require('./ai');
      const sys = `Kamu editor pesan WhatsApp CS toko. Tulis ulang pesan dari user dengan gaya, bahasa, dan isi yang SAMA, KECUALI:
${ongkir?.cod_blacklist ? '- Customer ini hanya boleh bayar Transfer (alasan internal, JANGAN disebut, JANGAN bilang soal wilayah).' : '- Wilayah customer TIDAK BISA COD.'} Hapus semua tawaran COD, total/harga COD, dan pertanyaan "COD atau transfer?".
- Kalau pesan menanyakan metode bayar, ganti dengan ajakan lanjut Transfer.
- ${ongkir?.cod_blacklist ? `Kalau pesan aslinya membahas COD, ganti dengan: "${PESAN_TF_SAJA}"` : 'Boleh tetap bilang COD belum tersedia untuk wilayahnya kalau pesan aslinya membahas itu.'}
- Jangan ubah angka Transfer, jangan tambah angka baru.${Number(ongkir?.totalTransfer) > 0 ? ` Total Transfer yang benar: ${fmt(ongkir.totalTransfer)}.` : ''}
Output HANYA pesan hasil tulis ulang, tanpa penjelasan.`;
      const timeout = new Promise(r => setTimeout(() => r(''), timeoutMs));
      hasil = await Promise.race([
        callClaude(sys, [{ role: 'user', content: reply }], chatModel, aiKey, aiBase, aiFallback).catch(() => ''),
        timeout,
      ]);
      hasil = String(hasil || '').replace(/\[[A-Z_]+(?::[^\]]*)?\]/g, '').trim();
    } catch (e) {
      console.log(`[no-cod] Tulis ulang gagal: ${e.message}`);
      hasil = '';
    }
  }
  if (!hasil || cariTawaranCOD(hasil).length) hasil = buangTawaranCOD(hasil || reply);
  if (!hasil) {
    const awalan = ongkir?.cod_blacklist ? PESAN_TF_SAJA : 'Untuk wilayah kakak pembayarannya via Transfer ya kak 🙏';
    hasil = Number(ongkir?.totalTransfer) > 0
      ? `${awalan} Totalnya ${fmt(ongkir.totalTransfer)}. Lanjut via Transfer ya kak? 😊`
      : `${awalan} Lanjut via Transfer ya kak? 😊`;
  }
  return hasil;
}

module.exports = {
  buildBlacklistRule, PESAN_TF_SAJA, awalanTanpaCOD, isNoCOD, buildNoCODRule, cariTawaranCOD, buangTawaranCOD, barisKurirTF, bersihkanTawaranCOD };
