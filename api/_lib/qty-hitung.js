/**
 * Jumlah box yang dipakai untuk menghitung ongkir.
 *
 * Urutan: qty yang sudah dipilih customer (state.qty) → qty paket prioritas → 1.
 * Sama dengan defaultQty di auto-wilayah.js dan fallback qty saat ORDER_CONFIRMED,
 * jadi ongkir di state, penawaran pertama, pengingat metode bayar dan ringkasan
 * memakai berat yang sama. Sebelumnya refresh ongkir tiap pesan pakai `state.qty || 1`,
 * sehingga chat yang belum menyebut jumlah box dapat angka 1 box padahal yang
 * ditawarkan paket → bot melihat dua total berbeda dan minta maaf "total tadi salah".
 */
function qtyHitungOngkir(convState, product) {
  const qtyState = parseInt(convState?.qty, 10);
  if (qtyState > 0) return qtyState;
  const paketPrio = (Array.isArray(product?.harga_bundling) ? product.harga_bundling : []).find(p => p && p.prioritas);
  const qtyPaket = parseInt(paketPrio?.qty, 10);
  return qtyPaket > 0 ? qtyPaket : 1;
}

module.exports = { qtyHitungOngkir };
