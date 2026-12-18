/**
 * Jawaban penyelamat (rescue) untuk customer yang ragu beli karena keputusannya sendiri:
 *   - cod_ditolak : minta COD tapi wilayahnya tidak bisa COD
 *   - mahal       : bilang harga / ongkir mahal, minta kurang
 *   - tunda       : nanti dulu, belum ada uang, nunggu gajian
 *   - ragu        : ragu asli / palsu / manjur / takut ditipu
 *
 * Dua bagian:
 *  1) Deteksi + tag SELALU jalan (semua produk) → state.keberatan, supaya bisa dilaporkan.
 *  2) Arahan penyelamat ke AI HANYA kalau products.rescue_keberatan = true (saklar per produk).
 *
 * Pola arahan disusun dari chat 30 hari terakhir yang tetap order meski masuk kelompok ini:
 *   - sebut angka total pasti, jangan muter (mahal)
 *   - "coba 1 box dulu" jalan paling sering dipilih (mahal, tunda, ragu)
 *   - fakta spesifik dari data produk (produsen, nomor BPOM, halal), bukan "dijamin aman" (ragu)
 *   - yang minta COD di wilayah tanpa COD alasannya hampir selalu takut transfer lalu barang
 *     tidak datang → jawab ketakutan itu dengan hal yang memang terjadi (resi dikirim ke WA, bisa
 *     dilacak), bukan "transfer aman kok" berulang-ulang
 * Arahan TIDAK BOLEH menjanjikan hal baru: tanpa diskon, garansi, gratis ongkir, harga baru di luar
 * data produk (harga_bundling, diskon_ongkir_per_qty).
 *
 * Catatan: regex di sini harus sama dengan fungsi SQL laporan_keberatan() di
 * sql/2026-12-18-rescue-keberatan.sql supaya laporan menghitung kelompok yang sama.
 */

const { isNoCOD } = require('./no-cod');

const RE = {
  cod: /\bcod\b/i,
  mahal: /(mahal|kemahalan|ongkir.{0,15}(gede|besar|tinggi|banyak|lebih)|ga ada (diskon|potongan)|bisa kurang|\bnego|murahin|kurangin)/i,
  tunda: /(nanti (dulu|aja|saja|kabari|kabarin|kalau|klo)|besok aja|pikir.?pikir|gajian|(belum|blm|ga|gak|lagi ga) (ada|punya) (uang|dana|duit)|tanggal muda|ditunda|nunggu (gajian|uang|duit)|lain kali)/i,
  ragu: /(\basli\b.{0,10}(ga|gak|nggak|tidak|ngga|kah|\?)|palsu|bpom|beneran (ampuh|manjur|berhasil)|ampuh (ga|gak|nggak|kah)|manjur|efek samping|tipu|aman (ga|gak|nggak|kah))/i,
};

const KELOMPOK = ['cod_ditolak', 'mahal', 'tunda', 'ragu'];

/** Kelompok keberatan yang muncul di SATU pesan customer. */
function deteksiKeberatan(pesan, convState = {}) {
  const t = String(pesan || '');
  if (!t || t.startsWith('[SISTEM')) return [];
  const hasil = [];
  if (RE.cod.test(t) && isNoCOD(convState.ongkir)) hasil.push('cod_ditolak');
  if (RE.mahal.test(t)) hasil.push('mahal');
  if (RE.tunda.test(t)) hasil.push('tunda');
  if (RE.ragu.test(t)) hasil.push('ragu');
  return hasil;
}

/**
 * Gabungkan tag baru ke state.keberatan. Bentuk:
 *   { mahal: { at: ISO pertama kali, n: berapa pesan }, ..., rescue: true/false }
 * `rescue` diisi sekali saat tag pertama dibuat = saklar produk saat itu (untuk laporan nyala vs mati).
 * Return objek baru (state.keberatan) atau null kalau tidak ada perubahan.
 */
function gabungTag(lama, kelompok, rescueNyala, now = new Date()) {
  if (!kelompok.length) return null;
  const baru = { ...(lama || {}) };
  for (const k of kelompok) {
    const prev = baru[k] || {};
    baru[k] = { at: prev.at || now.toISOString(), n: (prev.n || 0) + 1 };
  }
  if (typeof baru.rescue !== 'boolean') baru.rescue = !!rescueNyala;
  return baru;
}

const fmt = (n) => `Rp ${Number(n || 0).toLocaleString('id-ID')}`;

/** Ringkasan angka yang SUDAH dihitung sistem — AI cuma boleh pakai angka ini. */
function blokAngka(ongkir, product, qty, satuBox) {
  if (!ongkir) return '';
  const noCOD = isNoCOD(ongkir);
  const baris = [];
  baris.push(`- ${qty} box (yang sedang ditawarkan): Transfer TOTAL ${fmt(ongkir.totalTransfer)}${noCOD ? '' : ` | COD TOTAL ${fmt(ongkir.totalCOD)}`}`);
  if (satuBox && qty !== 1) {
    baris.push(`- 1 box (buat coba dulu): Transfer TOTAL ${fmt(satuBox.totalTransfer)}${isNoCOD(satuBox) ? '' : ` | COD TOTAL ${fmt(satuBox.totalCOD)}`}`);
  }
  const paket = (product?.harga_bundling || []).find(p => p.qty === qty);
  if (paket?.bonus) baris.push(`- Paket ${qty} box sudah termasuk bonus ${paket.bonus}`);
  return `ANGKA DARI SISTEM (pakai persis, jangan hitung sendiri):\n${baris.join('\n')}`;
}

const ATURAN_UMUM = `ATURAN JAWABAN PENYELAMAT (berlaku untuk semua kelompok di bawah):
- Balasan PENDEK: 2-3 kalimat. Satu ajakan di akhir, bukan dua.
- DILARANG menjanjikan hal yang tidak ada di DATA PRODUK: diskon baru, harga baru, gratis ongkir, garansi uang kembali, "nanti aku tanyakan ke kurir", "aku usahakan COD". Yang boleh ditawarkan hanya harga_bundling, potongan ongkir per jumlah box, dan bonus paket yang sudah tercantum.
- DILARANG bilang "ongkir dari ekspedisi", "ongkir di luar kuasa kami", "sudah harga terbaik dari kurir, belum bisa dikurangi". Itu bikin customer merasa dilepas.
- DILARANG pakai alasan "stok terbatas" atau "promo terbatas, belum tentu besok ada" — tidak benar.
- JANGAN tanya balik "boleh tau alasannya kenapa kak?" sebagai jawaban pertama. Langsung kasih jalan keluarnya.
- JANGAN eskalasi atau bilang akan diteruskan ke tim/admin. Tugasmu sampai customer merasa manfaatnya.
- Kalau customer sudah 2x menolak jalan keluar yang kamu tawarkan → terima dengan hangat, total tetap berlaku, pintu terbuka. Jangan dikejar lagi.`;

const ARAHAN = {
  cod_ditolak: (ctx) => `[KELOMPOK: MINTA COD, WILAYAH TIDAK BISA COD]
Dari chat yang ada, alasan customer maksa COD hampir selalu: (1) pernah transfer lalu barang tidak datang, (2) uangnya belum ada sekarang. Jawab ALASANNYA, bukan ulang "transfer aman kok".
Langkah:
1. Akui ketakutannya dengan wajar, satu kalimat. Contoh: "Wajar banget kak, banyak yang pernah kena transfer duluan tapi barangnya ga dateng 🙏"
2. Kasih hal nyata yang bisa dia cek sendiri, pilih 1-2: produsen dan nomor BPOM dari DATA PRODUK (sebut nomornya kalau ada), ${ctx.adaRekening ? 'nama pemilik rekening sesuai yang tertulis di data rekening, ' : ''}dan begitu paket dikirim, nomor resi + link lacaknya dikirim ke WA ini jadi kakak bisa pantau sendiri posisi paketnya.
3. Kecilkan risikonya: tawarkan 1 box dulu buat coba (pakai angka 1 box di bawah kalau ada), "kalau cocok baru tambah".
4. Kalau alasannya uang belum ada: "Gapapa kak, transfernya ga harus sekarang. Kapan kakak siap, kabari aja, totalnya tetap ${ctx.totalTF ? fmt(ctx.totalTF) : 'sama'}." Jangan janji menahan barang atau mengingatkan di tanggal tertentu.
- JANGAN tanya "COD atau transfer?" lagi. JANGAN tawarkan COD dalam bentuk apapun, termasuk "bayar sebagian dulu".
- JANGAN tanya ulang alamat/RT/RW kalau customer sudah bilang alamatnya cukup — banyak yang batal karena merasa ditanya terus.
Contoh balasan: "Wajar kak, banyak yang pernah transfer duluan terus barangnya ga dateng 🙏 Serum ini dari PT ... (BPOM NA...), dan begitu dikirim nomor resinya aku kirim ke WA ini, kakak bisa cek sendiri posisinya. Mau coba 1 box dulu kak? Totalnya ${ctx.total1TF ? fmt(ctx.total1TF) : '(angka 1 box dari sistem)'}."`,

  mahal: (ctx) => `[KELOMPOK: BILANG MAHAL / ONGKIR MAHAL]
Dari chat yang tetap order: balasan yang LANGSUNG menyebut angka total pasti lebih sering berhasil, dan jalan yang paling sering dipilih adalah "coba 1 box dulu", sering dengan COD.
Langkah:
1. Empati satu kalimat, sebut wilayahnya kalau ongkir yang dikeluhkan. Contoh: "Iya kak, ke ${ctx.area || 'sana'} memang ongkirnya lumayan 🙏"
2. Langsung kasih SATU jalan keluar dengan ANGKA TOTAL dari sistem di bawah:
   - Kalau yang ditawarkan sekarang lebih dari 1 box → tawarkan "coba 1 box dulu" dengan total 1 box.
   - Kalau sudah 1 box dan ada paket yang dapat potongan ongkir → sebut hitungan per box paket itu (dari DATA PRODUK), sekali saja.
3. Kalau relevan, bingkai nilainya dengan fakta dari DATA PRODUK (misal 1 box cukup untuk berapa lama pemakaian kalau tercantum). Jangan karang durasi.
4. Tutup dengan satu ajakan ringan: "Mau aku catat yang 1 box dulu kak?"
- Kalau customer tanya "berapa hari sampai" → jawab dengan kurir yang sudah dipilih sistem.
Contoh balasan: "Iya kak, ke ${ctx.area || 'sana'} ongkirnya memang lumayan 🙏 Kalau mau coba dulu, 1 box totalnya ${ctx.total1TF ? fmt(ctx.total1TF) : '(angka 1 box dari sistem)'}${ctx.total1COD ? ` (COD ${fmt(ctx.total1COD)})` : ''}. Kalau cocok baru tambah. Mau aku catat yang 1 box kak?"`,

  tunda: (ctx) => `[KELOMPOK: NANTI DULU / BELUM ADA UANG]
Dari chat yang tetap order: yang berhasil itu bot tidak maksa, total tetap disebut, dan ada jalan yang pas dengan alasannya.
Langkah sesuai alasannya:
- Belum ada uang / nunggu gajian${ctx.codOk ? `: wilayah ini BISA COD, jadi bayarnya pas barang sampai. Bilang: "Kalau COD bayarnya nanti pas paket sampai di tangan kak, jadi ga perlu siapin uang sekarang 😊" lalu tawarkan diproses sekarang.` : `: wilayah ini TIDAK bisa COD. Jangan maksa. "Gapapa kak, totalnya tetap ${ctx.totalTF ? fmt(ctx.totalTF) : 'sama'}. Kapan siap tinggal kabari aja ya 😊"`}
- Masih ada produk lain yang belum habis → tanggapi wajar; kalau DATA PRODUK menyebut boleh dipakai bersamaan, sebut sekali. Kalau tidak tercantum, jangan klaim.
- Pikir-pikir / mau tanya suami/istri dulu → kasih satu hal yang paling membantu dia memutuskan (manfaat utama untuk keluhannya atau opsi 1 box dulu dengan totalnya), lalu beri ruang.
- Total yang sudah dihitung disebut lagi supaya customer gampang balik.
- JANGAN janji mengingatkan di tanggal tertentu atau menahan pesanan.`,

  ragu: (ctx) => `[KELOMPOK: RAGU ASLI / MANJUR / TAKUT DITIPU]
Dari chat yang tetap order: jawaban yang berhasil menyebut fakta SPESIFIK (nama produsen, nomor BPOM, halal) dan mengakui pengalaman buruk customer sebelumnya.
Langkah:
1. Akui kekhawatirannya, satu kalimat ("Wajar kak, apalagi kalau pernah kecewa sama barang palsu 🙏").
2. Sebut fakta spesifik dari DATA PRODUK: produsen, nomor BPOM, halal — hanya yang memang tercantum. Kalau tidak tercantum, jangan karang.
3. Soal "manjur ga?": jujur, hasil tergantung pemakaian rutin sesuai cara pakai; jangan bilang "pasti sembuh/pasti tumbuh".
4. Turunkan risikonya:${ctx.codOk ? ' wilayah ini BISA COD — "bisa COD kak, bayarnya pas barang sudah di tangan".' : ''} Atau coba 1 box dulu${ctx.total1TF ? ` (total ${fmt(ctx.total1TF)})` : ''}.
- JANGAN janjikan garansi uang kembali atau "kalau tidak cocok kami tanggung" kecuali tertulis di DATA PRODUK.`,
};

/**
 * Bangun blok arahan untuk system prompt.
 * kelompokSekarang = kelompok yang terdeteksi di pesan INI (dapat arahan lengkap).
 * tagLama          = state.keberatan (kelompok yang pernah muncul → pengingat singkat).
 */
function buildRescueInjeksi({ kelompokSekarang = [], tagLama = {}, convState = {}, product, satuBox = null, adaRekening = false }) {
  const ongkir = convState.ongkir || null;
  const qty = parseInt(ongkir?._ongkirQty) || parseInt(convState.qty) || 1;
  const area = ongkir?.area ? [ongkir.area.kecamatan, ongkir.area.kota].filter(Boolean).join(', ') : '';
  const codOk = !!ongkir && !isNoCOD(ongkir);
  const ctx = {
    area,
    codOk,
    adaRekening,
    totalTF: ongkir?.totalTransfer || null,
    total1TF: qty === 1 ? (ongkir?.totalTransfer || null) : (satuBox?.totalTransfer || null),
    total1COD: qty === 1 ? (codOk ? ongkir?.totalCOD : null) : (satuBox && !isNoCOD(satuBox) ? satuBox.totalCOD : null),
  };

  const aktif = KELOMPOK.filter(k => kelompokSekarang.includes(k));
  const lama = KELOMPOK.filter(k => tagLama?.[k] && !aktif.includes(k));
  if (!aktif.length && !lama.length) return '';

  let out = '';
  if (aktif.length) {
    out += `\n\n[SISTEM - JAWABAN PENYELAMAT] Pesan customer barusan masuk kelompok: ${aktif.join(', ')}. Ikuti arahan ini untuk balasan sekarang.\n${ATURAN_UMUM}\n`;
    for (const k of aktif) out += `\n${ARAHAN[k](ctx)}\n`;
    const angka = blokAngka(ongkir, product, qty, satuBox);
    if (angka) out += `\n${angka}`;
    else out += `\nOngkir BELUM dihitung — jangan sebut angka ongkir/total. Jalan keluarnya dulu, lalu tanya wilayah (kecamatan + kelurahan) supaya sistem hitung.`;
  }
  if (lama.length) {
    out += `\n\n[SISTEM - INGAT] Sebelumnya customer sempat ${lama.map(k => ({ cod_ditolak: 'minta COD (wilayah tidak bisa COD)', mahal: 'bilang mahal', tunda: 'bilang nanti dulu', ragu: 'ragu asli/manjur' }[k])).join(', ')}. Jangan ulang tawaran yang sudah ditolak, jangan janji hal baru, tetap hangat.`;
  }
  return out;
}

module.exports = { RE, KELOMPOK, deteksiKeberatan, gabungTag, buildRescueInjeksi };
