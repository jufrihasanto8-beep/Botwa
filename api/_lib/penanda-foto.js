/**
 * Penanda [KIRIM_FOTO] — AI yang mutusin kirim foto produk.
 *
 * AI menyelipkan [KIRIM_FOTO] di balasannya kalau customer mau lihat produk
 * (apa pun kata-katanya). Penanda dihapus dari teks sebelum terkirim, lalu
 * gambar produk dikirim. Regex lama di pesan customer tetap jadi cadangan.
 *
 * Modul ini sengaja tanpa require supaya bisa dipakai send.js & customer.js
 * tanpa circular dependency.
 */

// Toleran ke variasi tulisan AI: [KIRIM_FOTO], [kirim foto], [ KIRIM-FOTO ]
const POLA_PENANDA = '\\[\\s*KIRIM[\\s_-]*FOTO\\s*\\]';

function adaPenandaFoto(teks) {
  return typeof teks === 'string' && new RegExp(POLA_PENANDA, 'i').test(teks);
}

function hapusPenandaFoto(teks) {
  if (typeof teks !== 'string' || !adaPenandaFoto(teks)) return teks;
  return teks
    .replace(new RegExp(POLA_PENANDA, 'gi'), '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Cadangan lama: pesan customer yang jelas minta foto (dipakai sejak sebelum penanda ada)
function customerMintaFoto(pesan) {
  return /\b(foto\w*|gambar\w*|pic|photo\w*|tampilan\w*|bentuk\w*|wujud\w*|lihat produk|kirim dong|kirimnya|mana foto|mana gambar|belum terkirim|belum muncul|kirim ulang|kirim lagi)/i.test(pesan || '');
}

// Caption foto produk: nama + maks 3 manfaat (logika sama seperti sebelumnya di webhook-baileys.js)
function buatCaptionFoto(product) {
  const manfaat = (() => {
    // Prioritas 1: keluhan_cocok array
    if (Array.isArray(product.keluhan_cocok) && product.keluhan_cocok.length)
      return product.keluhan_cocok.slice(0, 3).join(' • ');
    // Prioritas 2: cari baris manfaat/kegunaan di product_knowledge
    if (product.product_knowledge) {
      const lines = product.product_knowledge.split('\n').map(l => l.trim()).filter(Boolean);
      let inManfaat = false;
      const bullets = [];
      for (const line of lines) {
        if (/manfaat|kegunaan|khasiat|fungsi|benefit/i.test(line)) { inManfaat = true; continue; }
        if (inManfaat && /^[-•✅*\d]/.test(line)) {
          bullets.push(line.replace(/^[-•✅*\d.)\s]+/, '').slice(0, 50));
          if (bullets.length >= 3) break;
        }
        if (inManfaat && line.length < 3) break; // baris kosong = section selesai
      }
      if (bullets.length) return bullets.join(' • ');
      // Fallback: ambil semua baris yang ada bullet
      const allBullets = lines
        .filter(l => /^[-•✅*]/.test(l))
        .map(l => l.replace(/^[-•✅*\s]+/, '').slice(0, 50))
        .slice(0, 3);
      if (allBullets.length) return allBullets.join(' • ');
    }
    return '';
  })();
  return manfaat ? `${product.nama} bermanfaat untuk mengatasi:\n\n✅ ${manfaat}` : (product.nama || '');
}

module.exports = { adaPenandaFoto, hapusPenandaFoto, customerMintaFoto, buatCaptionFoto };
