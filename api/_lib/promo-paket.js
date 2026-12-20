/**
 * Promo paket — dihitung SISTEM dari harga satuan & harga_bundling di setelan produk.
 *
 * Tidak mengubah harga, paket, ongkir, atau total. Fungsi ini hanya menyiapkan
 * angka jadi supaya AI tidak menghitung sendiri saat customer tanya promo.
 *
 * normal = harga satuan × qty   (bukan "harga asli" karangan)
 * hemat  = normal − harga paket
 * Paket dianggap promo kalau hemat > 0, atau ada bonus barang.
 * Paket yang tidak lebih murah dan tanpa bonus TIDAK disebut promo.
 */

const rp = n => `Rp ${Number(n || 0).toLocaleString('id-ID')}`;

function hitungPromoPaket(product) {
  const satuan = Number(product?.harga) || 0;
  const bundling = Array.isArray(product?.harga_bundling) ? product.harga_bundling : [];
  if (!satuan || !bundling.length) return { paket: [], promo: [], utama: null };

  const paket = bundling
    .map(p => {
      const qty = parseInt(p?.qty, 10) || 0;
      const harga = Number(p?.harga) || 0;
      if (qty < 1 || harga <= 0) return null;
      const normal = satuan * qty;
      const hemat = normal - harga;
      const bonus = (p.bonus && String(p.bonus).trim()) || null;
      return {
        qty, harga, normal, hemat: hemat > 0 ? hemat : 0, bonus,
        prioritas: !!p.prioritas,
        promo: hemat > 0 || !!bonus,
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.qty - b.qty);

  const promo = paket.filter(p => p.promo);
  // Paket yang disebut duluan saat ditanya promo:
  // paket prioritas kalau itu memang promo, kalau tidak → paket promo dengan qty terkecil.
  const utama = promo.find(p => p.prioritas) || promo[0] || null;
  return { paket, promo, utama };
}

/** Satu baris kalimat promo untuk satu paket, angka sudah jadi. */
function kalimatPromo(p, satuan) {
  const bagian = [];
  if (p.hemat > 0) {
    bagian.push(`${p.qty} box cuma ${rp(p.harga)} dari harga satuan ${rp(p.normal)} (${p.qty} × ${rp(satuan)}), hemat ${rp(p.hemat)}`);
  } else {
    bagian.push(`${p.qty} box ${rp(p.harga)}`);
  }
  if (p.bonus) bagian.push(`dapat bonus ${p.bonus}`);
  return bagian.join(', ');
}

/** Teks untuk system prompt. null kalau produk tidak punya promo paket. */
function teksPromoPaket(product) {
  const { promo, utama } = hitungPromoPaket(product);
  if (!utama) return null;
  const satuan = Number(product.harga) || 0;
  const daftar = promo
    .map(p => `${kalimatPromo(p, satuan)}${p === utama ? ' ⭐DISEBUT DULUAN' : ''}`)
    .join(' | ');
  return { daftar, utama: kalimatPromo(utama, satuan), utamaQty: utama.qty };
}

module.exports = { hitungPromoPaket, kalimatPromo, teksPromoPaket };
