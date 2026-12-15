// Tes lib tahan-order (tanpa DB). Jalankan: node api/_lib/tahan-order.test.js
const assert = require('assert');
const T = require('./tahan-order');
const N = require('./no-cod');
const { sudahClosingAktif } = require('./repeat-order');

let ok = 0;
const t = (nama, fn) => { fn(); ok++; console.log('✓', nama); };

t('bacaJawabanLanjut: YA', () => {
  for (const m of ['ya', 'Ya kak', 'iya', 'iyaa kak tetap kirim', 'YA', 'ok kirim aja', 'tetap dikirim kak', 'lanjut kak', 'boleh kak', 'kirim aja'])
    assert.strictEqual(T.bacaJawabanLanjut(m), 'ya', m);
});

t('bacaJawabanLanjut: TIDAK', () => {
  for (const m of ['tidak', 'TIDAK kak', 'ga jadi', 'gak jadi kak', 'nggak usah', 'batal aja', 'cancel', 'tidak usah dikirim', 'Ya ga jadi deh', 'jangan dikirim', 'gausah kak', 'ga', 'tdk'])
    assert.strictEqual(T.bacaJawabanLanjut(m), 'tidak', m);
});

t('bacaJawabanLanjut: belum jelas → null (lanjut ke AI)', () => {
  for (const m of ['ga sabar nunggu paketnya', 'jangan lupa dikirim ya', 'paket yang kemarin sudah sampai belum ya?', 'berapa harganya?', '',
    'ya tapi alamatnya ganti ya kak ke rumah ibu saya di jalan mawar nomor dua belas dekat masjid besar kota'])
    assert.strictEqual(T.bacaJawabanLanjut(m), null, m);
});

t('lewatBatasTanya: 3 hari', () => {
  const now = Date.parse('2026-12-15T10:00:00Z');
  assert.strictEqual(T.lewatBatasTanya(null, now), false);
  assert.strictEqual(T.lewatBatasTanya('2026-12-13T10:00:00Z', now), false);
  assert.strictEqual(T.lewatBatasTanya('2026-12-12T10:00:00Z', now), true);
});

t('pesanTanyaPembeli menyebut produk, resi lama, dan cara balas', () => {
  const p = T.pesanTanyaPembeli({ customer_nama: 'Ashari Rahman', product_nama: 'Serum Notelli', qty: 2 },
    { no_resi: 'JNE123', created_at: '2026-11-29T05:00:00Z' });
  assert.match(p, /Halo kak Ashari/);
  assert.match(p, /resi JNE123/);
  assert.match(p, /29 Nov/);
  assert.match(p, /\*YA\*/);
  assert.match(p, /\*TIDAK\*/);
});

t('pesanNotifTahan: jangan input resi + langkah per tahap', () => {
  const base = { customer_nama: 'Ashari', customer_phone: '082190259993', product_nama: 'Serum', qty: 2, metode: 'cod', total: 241226, ditahan_alasan: 'Paket sebelumnya belum sampai' };
  const a = T.pesanNotifTahan({ ...base, ditahan_tahap: 'tunggu_paket_lama' });
  assert.match(a, /ORDER DITAHAN/);
  assert.match(a, /Jangan input resi/);
  assert.match(a, /Paket sebelumnya belum sampai/);
  assert.match(T.pesanNotifTahan({ ...base, ditahan_tahap: 'ganti_transfer' }), /Transfer/);
  assert.match(T.pesanNotifTahan({ ...base, ditahan_tahap: 'tanya_pembeli' }), /Bot sudah tanya pembeli/);
});

t('pesanNotifSelesai per hasil', () => {
  const o = { customer_nama: 'A', customer_phone: '08', product_nama: 'S', qty: 1, metode: 'cod', total: 100000 };
  assert.match(T.pesanNotifSelesai(o, 'dilepas_pembeli_ya'), /Silakan proses resi/);
  assert.match(T.pesanNotifSelesai(o, 'batal_rts'), /hanya boleh Transfer/);
  assert.match(T.pesanNotifSelesai(o, 'batal_tidak_dibalas'), /3 hari/);
});

t('alasanDariError membaca error database', () => {
  const msg = 'sbPatch orders_new: {"code":"P0001","details":null,"hint":"Order ini ditahan, tidak bisa dikirim.","message":"ORDER_DITAHAN: Paket sebelumnya (resi JNE1) belum sampai: UNDELIVERED"}';
  assert.strictEqual(T.alasanDariError(msg), 'Paket sebelumnya (resi JNE1) belum sampai: UNDELIVERED');
  assert.strictEqual(T.alasanDariError('error lain'), null);
});

t('sedangDitahan', () => {
  assert.strictEqual(T.sedangDitahan({ ditahan: true }), true);
  assert.strictEqual(T.sedangDitahan({ ditahan: false }), false);
  assert.strictEqual(T.sedangDitahan(null), false);
});

t('bolehOrderLagiDitahan + sudahClosingAktif (aturan baru di chat yang sama)', () => {
  const dikunci = { closed_order_id: 'o1', repeat_order_boleh: false };
  assert.strictEqual(T.bolehOrderLagiDitahan(dikunci), false);
  assert.strictEqual(sudahClosingAktif(dikunci), true); // sebelum migration: tetap dikunci
  const tahan = { ...dikunci, order_jalan_id: 'o1' };
  assert.strictEqual(T.bolehOrderLagiDitahan(tahan), true);
  assert.strictEqual(sudahClosingAktif(tahan), false);
  assert.strictEqual(T.bolehOrderLagiDitahan({ ...tahan, order_placed: true }), false);
});

t('buangKolomTahan: kolom tahan tidak bisa diisi dari luar', () => {
  const p = T.buangKolomTahan({ id: 1, metode: 'cod', ditahan: false, ditahan_tahap: null, ditahan_hasil: 'x', rts_at: 'y' });
  assert.deepStrictEqual(p, { id: 1, metode: 'cod' });
});

t('no-cod: nomor blacklist tidak disebut soal wilayah', () => {
  const r = N.buildNoCODRule({ cod_available: false, cod_blacklist: true, totalTransfer: 150000, ekspedisi: 'JNE' });
  assert.match(r, /HANYA Transfer/);
  assert.match(r, /JANGAN bilang wilayahnya/);
  assert.doesNotMatch(r, /Wilayah customer ini TIDAK BISA COD/);
  assert.match(N.buildNoCODRule({ cod_available: false }), /Wilayah customer ini TIDAK BISA COD/);
  assert.match(N.buildNoCODRule(null, { blacklist: true }), /HANYA Transfer/);
  assert.strictEqual(N.awalanTanpaCOD(true), N.PESAN_TF_SAJA);
  assert.match(N.awalanTanpaCOD(false), /wilayah kakak/);
});

t('hitungOngkir: blacklist mematikan COD setelah cache', () => {
  const { terapkanBlacklistCOD } = require('./wilayah');
  const hasil = { cod_available: true, totalCOD: 200000, feeCOD: 5000, totalTransfer: 195000, allRates: [{ nama: 'JNE', cod_supported: true }] };
  assert.strictEqual(terapkanBlacklistCOD(hasil, { id: 'p' }), hasil);
  const b = terapkanBlacklistCOD(hasil, { id: 'p', _codBlacklist: true });
  assert.strictEqual(b.cod_available, false);
  assert.strictEqual(b.cod_blacklist, true);
  assert.strictEqual(b.totalCOD, 0);
  assert.strictEqual(b.totalTransfer, 195000);
  assert.strictEqual(b.allRates[0].cod_supported, false);
  assert.strictEqual(hasil.cod_available, true); // objek cache tidak berubah
  assert.strictEqual(terapkanBlacklistCOD(null, { _codBlacklist: true }), null);
});

console.log(`\n${ok} tes lulus`);
