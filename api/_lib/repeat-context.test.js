// Tes lib repeat-context (tanpa DB). Jalankan: node api/_lib/repeat-context.test.js
const assert = require('assert');
const R = require('./repeat-context');
const F = require('./followup-repeat');

const now = new Date('2026-12-15T03:00:00Z');
const hariLalu = n => new Date(now.getTime() - n * 864e5).toISOString();
let ok = 0;
const t = (nama, fn) => { fn(); ok++; console.log('✓', nama); };

const alamat = {
  jalan: 'Jl. Pahlawan No 136, Kel. Buntok Kota, Kec. Dusun Selatan, Kab. Barito Selatan, Prov. Kalimantan Tengah',
  kelurahan: 'Buntok Kota', kecamatan: 'Dusun Selatan', kabupaten: 'Kabupaten Barito Selatan',
  provinsi: 'Kalimantan Tengah', kodepos: '73711',
};
const orderSampai = (o = {}) => ({
  id: 'o1', product_id: 'p1', product_nama: 'Serum Notelli', qty: 2, metode: 'cod',
  alamat, customer_nama: 'Asiong Wijaya', status: 'selesai', sampai: true,
  sampai_at: hariLalu(4), created_at: hariLalu(9), ...o,
});

t('fase sesuai hari & qty', () => {
  assert.strictEqual(R.tentukanFase(1, 2, 30).fase, 'baru_sampai');
  assert.strictEqual(R.tentukanFase(10, 2, 30).fase, 'pemakaian');   // habis hari 60
  assert.strictEqual(R.tentukanFase(55, 2, 30).fase, 'mau_habis');
  assert.strictEqual(R.tentukanFase(70, 2, 30).fase, 'mau_habis');   // 10 hari lewat habis
  assert.strictEqual(R.tentukanFase(80, 2, 30).fase, 'sudah_lama');
  assert.strictEqual(R.tentukanFase(26, 1, 30).fase, 'mau_habis');   // 1 box habis hari 30
});

t('alamat tidak dobel kalau jalan sudah lengkap', () => {
  const s = R.formatAlamat(alamat);
  assert.strictEqual((s.match(/Dusun Selatan/g) || []).length, 1);
  assert.ok(s.endsWith('73711'));
  const s2 = R.formatAlamat({ jalan: 'Jl. Mawar 5', kelurahan: 'Baros', kecamatan: 'Cimahi Tengah', kabupaten: 'Kota Cimahi', provinsi: 'Jawa Barat' });
  assert.strictEqual(s2, 'Jl. Mawar 5, Baros, Cimahi Tengah, Kota Cimahi, Jawa Barat');
});

t('wilayah untuk WILAYAH_OK', () => {
  assert.strictEqual(R.wilayahDariAlamat(alamat), 'Buntok Kota, Dusun Selatan, Kabupaten Barito Selatan, Kalimantan Tengah');
  assert.strictEqual(R.wilayahDariAlamat({ jalan: 'x' }), '');
});

t('konteks: order sampai → ada', () => {
  const c = R.susunKonteks([orderSampai()], { now });
  assert.strictEqual(c.orderId, 'o1');
  assert.strictEqual(c.hariSejakSampai, 4);
  assert.strictEqual(c.fase, 'pemakaian');
  assert.strictEqual(c.nama, 'Asiong Wijaya');
});

t('konteks: belum ada order sampai → null', () => {
  assert.strictEqual(R.susunKonteks([orderSampai({ sampai: false, status: 'dikirim' })], { now }), null);
  assert.strictEqual(R.susunKonteks([], { now }), null);
});

t('konteks: ada order baru berjalan → null (alur order biasa yang pegang)', () => {
  const baru = { id: 'o2', status: 'pending', sampai: false, created_at: hariLalu(1) };
  assert.strictEqual(R.susunKonteks([baru, orderSampai()], { now }), null);
});

t('konteks: order baru dibatalkan tidak menghalangi', () => {
  const batal = { id: 'o2', status: 'cancelled', sampai: false, created_at: hariLalu(1) };
  assert.ok(R.susunKonteks([batal, orderSampai()], { now }));
});

t('konteks: sedang konfirmasi order / tunggu bukti TF → null', () => {
  assert.strictEqual(R.susunKonteks([orderSampai()], { now, convState: { awaiting_order_confirm: true } }), null);
  assert.strictEqual(R.susunKonteks([orderSampai()], { now, convState: { awaiting_bukti_tf: true } }), null);
});

t('prompt: aturan harga, alamat sama, larangan "sudah tercatat"', () => {
  const c = R.susunKonteks([orderSampai()], { now });
  const p = R.buildRepeatPrompt(c, { nama: 'Serum Notelli', cara_pakai: '1. Tuang\n2. Pijat' });
  assert.ok(p.includes('CUSTOMER LAMA'));
  assert.ok(p.includes('kak Asiong'));
  assert.ok(p.includes('DILARANG menjanjikan diskon'));
  assert.ok(p.includes('sudah tercatat'));
  assert.ok(p.includes('[WILAYAH_OK:Buntok Kota, Dusun Selatan'));
  assert.ok(p.includes('CARA PAKAI: 1. Tuang | 2. Pijat'));
  assert.ok(!p.includes('produk "'), 'produk sama → tidak ada catatan beda produk');
});

t('prompt: pakai blok alamat lama kalau sudah ada', () => {
  const c = R.susunKonteks([orderSampai()], { now });
  const p = R.buildRepeatPrompt(c, null, { adaBlokAlamatLama: true });
  assert.ok(p.includes('ikuti blok [SISTEM - REPEAT ORDER]'));
  assert.ok(!p.includes('[WILAYAH_OK:'));
});

t('prompt: produk beda diberi catatan', () => {
  const c = R.susunKonteks([orderSampai()], { now });
  const p = R.buildRepeatPrompt(c, { nama: 'Shampo penghitam Onaire' });
  assert.ok(p.includes('chat ini di produk "Shampo penghitam Onaire"'));
});

t('prompt: varian nama produk dianggap sama', () => {
  const c = R.susunKonteks([orderSampai({ product_nama: 'SERUM NOTELLI' })], { now });
  assert.ok(!R.buildRepeatPrompt(c, { nama: 'Serum Notelli' }).includes('chat ini di produk'));
});

t('produk: varian nama advertiser dianggap sama, beda produk tetap beda', () => {
  const c = { produkNama: 'Serum notelli', productId: 'pA' };
  assert.strictEqual(R.isProdukBeda(c, { id: 'pB', nama: 'Serumm notelli' }), false);
  assert.strictEqual(R.isProdukBeda(c, { id: 'pB', nama: 'Notelli Serum' }), false);
  assert.strictEqual(R.isProdukBeda(c, { id: 'pB', nama: 'SERUM NOTELI JATMIKO' }), false);
  assert.strictEqual(R.isProdukBeda(c, { id: 'pA', nama: 'apa saja' }), false);
  assert.strictEqual(R.isProdukBeda(c, { id: 'pB', nama: 'Shampo penghitam Onaire' }), true);
  assert.strictEqual(R.isProdukBeda(c, { id: 'pB', nama: 'Herbapil' }), true);
});

t('FU: cek_pakai hari 3–5, sekali saja', () => {
  const c = R.susunKonteks([orderSampai({ sampai_at: hariLalu(4) })], { now });
  assert.strictEqual(F.stageFUJatuhTempo(c, {}), 'cek_pakai');
  assert.strictEqual(F.stageFUJatuhTempo(c, { cek_pakai: '2026-12-14' }), null);
  const c2 = R.susunKonteks([orderSampai({ sampai_at: hariLalu(8) })], { now });
  assert.strictEqual(F.stageFUJatuhTempo(c2, {}), null);
});

t('FU: mau_habis menjelang perkiraan habis, sekali saja', () => {
  const c = R.susunKonteks([orderSampai({ qty: 1, sampai_at: hariLalu(26) })], { now }); // habis hari 30
  assert.strictEqual(F.stageFUJatuhTempo(c, {}), 'mau_habis');
  assert.strictEqual(F.stageFUJatuhTempo(c, { mau_habis: '2026-12-14' }), null);
  const lewat = R.susunKonteks([orderSampai({ qty: 1, sampai_at: hariLalu(40) })], { now });
  assert.strictEqual(F.stageFUJatuhTempo(lewat, {}), null);
});

t('FU: template terisi nama & produk, tanpa harga/diskon', () => {
  const c = R.susunKonteks([orderSampai()], { now });
  for (const st of F.FU_STAGES) {
    const m = F.isiTemplateFU(st, c);
    assert.ok(m.includes('Kak Asiong'));
    assert.ok(m.includes('Serum Notelli'));
    assert.ok(!/diskon|potongan|promo|gratis|rp\s?\d/i.test(m), `template ${st} tidak boleh ada harga/diskon`);
  }
});

t('FU: mati default', () => {
  delete process.env.REPEAT_FU_ENABLED;
  assert.strictEqual(F.isRepeatFUEnabled(), false);
  process.env.REPEAT_FU_ENABLED = 'true';
  assert.strictEqual(F.isRepeatFUEnabled(), true);
  delete process.env.REPEAT_FU_ENABLED;
});

t('masa pakai per produk: 14 hari × qty', () => {
  // Serum 14 hari/pcs, beli 2 → habis hari 28
  const c = R.susunKonteks([orderSampai({ sampai_at: hariLalu(10) })], { now, masaPakai: { p1: 14 } });
  assert.strictEqual(c.masaPakaiPerPcs, 14);
  assert.strictEqual(c.sumberMasaPakai, 'produk');
  assert.strictEqual(c.perkiraanHabis, 28);
  assert.strictEqual(c.sisaHari, 18);
  assert.strictEqual(c.fase, 'pemakaian');
  // beli 3 → habis hari 42
  const c3 = R.susunKonteks([orderSampai({ qty: 3, sampai_at: hariLalu(10) })], { now, masaPakai: { p1: 14 } });
  assert.strictEqual(c3.perkiraanHabis, 42);
  // angka langsung juga bisa
  assert.strictEqual(R.susunKonteks([orderSampai()], { now, masaPakai: 20 }).perkiraanHabis, 40);
});

t('masa pakai kosong → cadangan 30 hari, ditandai default', () => {
  const c = R.susunKonteks([orderSampai()], { now, masaPakai: { lain: 14 } });
  assert.strictEqual(c.sumberMasaPakai, 'default');
  assert.strictEqual(c.masaPakaiPerPcs, R.HARI_PER_BOX);
  assert.strictEqual(c.perkiraanHabis, 2 * R.HARI_PER_BOX);
  assert.strictEqual(R.masaPakaiProduk({ masa_pakai_hari: null }), null);
  assert.strictEqual(R.masaPakaiProduk({ masa_pakai_hari: 0 }), null);
  assert.strictEqual(R.masaPakaiProduk({ masa_pakai_hari: '14' }), 14);
});

t('FU dengan masa pakai 14 hari: cek_pakai lalu mau_habis', () => {
  const mp = { p1: 14 };
  // 1 pcs: habis hari 14, jendela mau habis 4 hari → mau_habis mulai hari 10
  const h4 = R.susunKonteks([orderSampai({ qty: 1, sampai_at: hariLalu(4) })], { now, masaPakai: mp });
  assert.strictEqual(F.stageFUJatuhTempo(h4, {}), 'cek_pakai');
  const h9 = R.susunKonteks([orderSampai({ qty: 1, sampai_at: hariLalu(9) })], { now, masaPakai: mp });
  assert.strictEqual(F.stageFUJatuhTempo(h9, { cek_pakai: 'x' }), null);
  const h10 = R.susunKonteks([orderSampai({ qty: 1, sampai_at: hariLalu(10) })], { now, masaPakai: mp });
  assert.strictEqual(h10.fase, 'mau_habis');
  assert.strictEqual(F.stageFUJatuhTempo(h10, { cek_pakai: 'x' }), 'mau_habis');
  const h22 = R.susunKonteks([orderSampai({ qty: 1, sampai_at: hariLalu(22) })], { now, masaPakai: mp });
  assert.strictEqual(F.stageFUJatuhTempo(h22, {}), null); // lewat 8 hari dari habis
  // 2 pcs: habis hari 28 → hari 23 belum, hari 24 masuk mau_habis (jendela 5)
  const d23 = R.susunKonteks([orderSampai({ sampai_at: hariLalu(22) })], { now, masaPakai: mp });
  assert.strictEqual(F.stageFUJatuhTempo(d23, { cek_pakai: 'x' }), null);
  const d24 = R.susunKonteks([orderSampai({ sampai_at: hariLalu(23) })], { now, masaPakai: mp });
  assert.strictEqual(F.stageFUJatuhTempo(d24, { cek_pakai: 'x' }), 'mau_habis');
});

t('masa pakai pendek: tidak dapat 2 pesan berdekatan', () => {
  // 7 hari/pcs, 1 pcs: hari ke-5 sudah masuk jendela mau_habis → yang dikirim mau_habis, bukan cek_pakai
  const c = R.susunKonteks([orderSampai({ qty: 1, sampai_at: hariLalu(5) })], { now, masaPakai: { p1: 7 } });
  assert.strictEqual(F.stageFUJatuhTempo(c, {}), 'mau_habis');
  assert.strictEqual(F.stageFUJatuhTempo(c, { mau_habis: 'x' }), null);
});

t('prompt sebut perkiraan habis hanya kalau dari produk', () => {
  const c = R.susunKonteks([orderSampai({ sampai_at: hariLalu(10) })], { now, masaPakai: { p1: 14 } });
  assert.ok(R.buildRepeatPrompt(c).includes('1 pcs ± 14 hari, beli 2 → habis sekitar 28 hari'));
  const d = R.susunKonteks([orderSampai({ sampai_at: hariLalu(10) })], { now });
  assert.ok(!R.buildRepeatPrompt(d).includes('Perkiraan pemakaian'));
});

console.log(`\n${ok} tes lulus`);
