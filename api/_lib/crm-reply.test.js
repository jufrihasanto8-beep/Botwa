/* Tes lokal CRM tahap 4 (tanpa jaringan): node api/_lib/crm-reply.test.js */
const assert = require('assert');
const Module = require('module');

// ── Modul palsu untuk helpers / ai / customer / send ──
const log = { post: [], kirim: [], simpan: [], ai: [], patch: [], state: [], get: [] };
let promoKirimPalsu = [];
let ordersPalsu = [], aiBalas = 'Pakainya 2x sehari ya kak 😊', aiError = null, history = [];
const palsu = {
  './helpers': {
    sbGet: async (t, q) => { log.get.push({ t, q }); return t === 'orders_new' ? ordersPalsu : t === 'products' ? [{ id: 'p2', nama: 'Kapsul', product_knowledge: 'x' }] : t === 'crm_promo_kirim' ? promoKirimPalsu : []; },
    sbPatch: async (t, q, b) => { log.patch.push({ t, q, b }); return [{}]; },
    sbPost: async (t, b) => { log.post.push({ t, b }); return [{ id: 'convBaru', ...b }]; },
  },
  './ai': { callClaude: async (sys, msgs) => { log.ai.push({ sys, msgs }); if (aiError) throw aiError; return aiBalas; } },
  './customer': {
    getContextMessages: async () => history.map(m => ({ ...m })),
    saveMessage: async (conv, role, isi, wamid) => { log.simpan.push({ conv, role, isi, wamid }); return [{}]; },
    updateConvState: async (id, upd) => { log.state.push({ id, upd }); },
  },
  './send': { sendWA: async (s, j, t) => { log.kirim.push({ s, j, t }); return { wamid: 'W1' }; } },
};
const asli = Module._load;
Module._load = function (req, parent, isMain) {
  if (parent && /crm-reply\.js$/.test(parent.filename) && palsu[req]) return palsu[req];
  return asli.apply(this, arguments);
};
const C = require('./crm-reply');
Module._load = asli;

const reset = () => { for (const k in log) log[k] = []; promoKirimPalsu = []; aiBalas = 'Pakainya 2x sehari ya kak 😊'; aiError = null; history = [{ role: 'user', content: 'cara pakainya gimana kak' }]; };
const hariLalu = (n) => new Date(Date.now() - n * 864e5).toISOString();
const product = { id: 'p1', nama: 'Serum', crm_ai_pendampingan: true, durasi_konsumsi_hari: 30, product_knowledge: 'Pakai 2x sehari', harga: 150000, persona_cs_nama: 'Mara' };
const conversation = { id: 'c1', status: 'selesai', sumber: 'form', product_id: 'p1', state: { closed_order_id: 'o1' } };
const customer = { id: 'cu1', nama: 'Budi Santoso' };
const orderSampai = { id: 'o1', product_id: 'p1', qty: 1, metode: 'cod', status: 'selesai', status_tracking: 'DELIVERED', sampai: true, sampai_at: hariLalu(5),
  alamat: { kelurahan: 'Sindumartani', kecamatan: 'Ngemplak', kabupaten: 'Kabupaten Sleman', provinsi: 'DI Yogyakarta' } };
const ctx = (o = {}) => ({ conversation, convState: conversation.state, customer, product, userId: 'u1', waSession: 's1', replyJid: '62812', pesan: 'cara pakainya gimana kak', aiKey: 'k', model: 'm', ...o });

(async () => {
  let n = 0; const ok = (m) => { n++; console.log('✓', m); };

  // fungsi murni
  const st = C.hitungStok({ qty: 2, sampai_at: hariLalu(10) }, 15);
  assert.strictEqual(st.hariSejak, 10); assert.strictEqual(st.sisaHari, 20); ok('hitungStok: 2 box x 15 hari, H+10 → sisa 20 hari');
  assert.strictEqual(C.hitungStok({ qty: 1, sampai_at: hariLalu(3) }, null).habisAt, null); ok('hitungStok: durasi kosong → habis tidak diketahui');
  assert.strictEqual(C.wilayahDariAlamat(orderSampai.alamat), 'Sindumartani, Ngemplak, Kabupaten Sleman, DI Yogyakarta'); ok('wilayah dari alamat order lama');
  assert.ok(!C.orderSudahSampai({ ...orderSampai, status_tracking: 'RTS' })); assert.ok(!C.orderSudahSampai({ ...orderSampai, sampai: false }));
  assert.ok(!C.orderSudahSampai({ ...orderSampai, status: 'cancelled' })); assert.ok(C.orderSudahSampai(orderSampai)); ok('orderSudahSampai: RTS / belum sampai / batal ditolak');
  assert.strictEqual(C.bersihkan('Siap kak [ORDER_CONFIRMED] [WILAYAH_OK:x]'), 'Siap kak'); ok('marker closing dibuang dari balasan pendampingan');
  assert.ok(C.buatPrompt({ product, customer, order: orderSampai, stok: C.hitungStok({ qty: 1, sampai_at: hariLalu(25) }, 30) }).includes('KECUALI satu kali'));
  assert.ok(!C.buatPrompt({ product, customer, order: orderSampai, stok: C.hitungStok({ qty: 1, sampai_at: hariLalu(5) }, 30) }).includes('KECUALI satu kali'));
  ok('tawaran repeat cuma kalau stok habis <= 7 hari');

  // tidak ditangani → alur lama
  reset(); ordersPalsu = [orderSampai];
  assert.strictEqual((await C.tanganiCRM(ctx({ product: { ...product, crm_ai_pendampingan: false } }))).handled, false); ok('saklar mati → alur lama');
  assert.strictEqual((await C.tanganiCRM(ctx({ conversation: { ...conversation, status: 'baru' } }))).handled, false); ok('chat belum closing → alur lama');
  assert.strictEqual((await C.tanganiCRM(ctx({ convState: { closed_order_id: 'o1', cancel_confirm_pending: true } }))).handled, false); ok('lagi konfirmasi batal → alur lama');
  assert.strictEqual((await C.tanganiCRM(ctx({ convState: { closed_order_id: 'o1', delivery_issue: true } }))).handled, false); ok('masalah pengiriman → alur lama');
  ordersPalsu = [{ ...orderSampai, sampai: false, status_tracking: 'ON PROCESS' }];
  assert.strictEqual((await C.tanganiCRM(ctx())).handled, false); assert.strictEqual(log.ai.length, 0); ok('paket masih di jalan → alur lama, AI tidak dipanggil');
  ordersPalsu = [orderSampai]; aiError = new Error('429');
  await assert.rejects(C.tanganiCRM(ctx())); ok('AI error → dilempar, pintu di webhook lanjut alur lama');

  // pendampingan
  reset(); ordersPalsu = [orderSampai];
  let r = await C.tanganiCRM(ctx());
  assert.deepStrictEqual(r, { handled: true, aksi: 'pendampingan' });
  assert.strictEqual(log.kirim[0].t, 'Pakainya 2x sehari ya kak 😊');
  assert.deepStrictEqual(log.simpan.map(x => [x.conv, x.role, x.wamid]), [['c1', 'ai', 'W1']]);
  assert.ok(log.ai[0].sys.includes('MODE PENDAMPINGAN') && log.ai[0].sys.includes('Pakai 2x sehari'));
  assert.strictEqual(log.post.length, 0); ok('pendampingan: balas di chat lama, tanpa bikin order/chat baru');

  // mau order lagi → chat baru
  reset(); ordersPalsu = [orderSampai]; aiBalas = '[MAU_ORDER]';
  r = await C.tanganiCRM(ctx({ pesan: 'mau order lagi 2 box kak' }));
  assert.strictEqual(r.aksi, 'repeat_chat_baru'); assert.strictEqual(r.conversationBaruId, 'convBaru');
  const conv = log.post.find(p => p.t === 'conversations').b;
  assert.strictEqual(conv.status, 'baru'); assert.strictEqual(conv.product_id, 'p1'); assert.strictEqual(conv.customer_id, 'cu1'); assert.strictEqual(conv.sumber, 'form');
  assert.strictEqual(conv.state.prev_wilayah, 'Sindumartani, Ngemplak, Kabupaten Sleman, DI Yogyakarta');
  assert.ok(conv.state.reopened_at && !conv.state.wilayah && !conv.state.closed_order_id);
  assert.ok(!log.post.some(p => p.t === 'orders_new')); ok('mau order: chat baru status baru + alamat lama, belum ada order dicatat');
  assert.ok(log.kirim[0].t.includes('Sindumartani') && log.kirim[0].t.includes('berapa box') && log.kirim[0].t.includes('kak Budi'));
  assert.deepStrictEqual(log.simpan.map(x => [x.conv, x.role]), [['convBaru', 'customer'], ['convBaru', 'ai'], ['c1', 'ai']]);
  ok('mau order: tanya alamat lama + jumlah, pesan dicatat di chat baru');

  // ── Voucher spin & hadiah Promo CRM ──
  reset(); ordersPalsu = [orderSampai];
  r = await C.tanganiCRM(ctx({ pesan: 'kak ini kode voucherku TA-AB12CD' }));
  assert.strictEqual(r.handled, false); assert.strictEqual(log.ai.length, 0); ok('kode voucher spin → alur klaim voucher lama, AI tidak dipanggil');

  const stSpin = { closed_order_id: 'o1', active_voucher: { code: 'TA-AB12CD', prize_name: 'Gratis Ongkir', disc: { type: 'gratis_ongkir', value: 0 } } };
  reset(); ordersPalsu = [orderSampai]; aiBalas = '[MAU_ORDER]';
  r = await C.tanganiCRM(ctx({ convState: stSpin, pesan: 'order lagi kak' }));
  let cb = log.post.find(p => p.t === 'conversations').b;
  assert.strictEqual(cb.state.active_voucher.code, 'TA-AB12CD'); assert.strictEqual(cb.state.active_voucher.sumber, 'spin');
  assert.deepStrictEqual(log.state, [{ id: 'c1', upd: { active_voucher: null } }]);
  assert.ok(log.kirim[0].t.includes('Gratis Ongkir otomatis dipotong')); assert.ok(log.ai[0].sys.includes('Potongan'));
  assert.ok(!log.get.some(g => g.t === 'crm_promo_kirim')); ok('voucher spin di chat lama ikut ke chat repeat, dilepas dari chat lama');

  reset(); ordersPalsu = [orderSampai]; aiBalas = '[MAU_ORDER]';
  r = await C.tanganiCRM(ctx({ convState: { closed_order_id: 'o1', active_voucher: { code: 'TA-ZZ', prize_name: 'Voucher Pulsa 10rb' } } }));
  cb = log.post.find(p => p.t === 'conversations').b;
  assert.ok(!cb.state.active_voucher); assert.strictEqual(log.state.length, 0); ok('voucher hadiah manual (pulsa) tidak dibawa, tetap diurus admin');

  const promoRow = (o = {}) => ({ id: 'pk123456-x', product_id: 'p1', sent_at: hariLalu(3), crm_promo: { id: 'pr1', nama: 'Akhir tahun', hadiah: 'Diskon Produk 10%', berlaku_hari: 14, product_ids: null }, ...o });
  reset(); ordersPalsu = [orderSampai]; aiBalas = '[MAU_ORDER]'; promoKirimPalsu = [promoRow()];
  r = await C.tanganiCRM(ctx({ pesan: 'mau order lagi kak' }));
  cb = log.post.find(p => p.t === 'conversations').b;
  assert.strictEqual(cb.state.active_voucher.prize_name, 'Diskon Produk 10%'); assert.strictEqual(cb.state.active_voucher.disc.type, 'diskon_produk_persen');
  assert.strictEqual(cb.state.active_voucher.code, 'CRM-PK123456'); assert.strictEqual(cb.state.active_voucher.sumber, 'promo_crm');
  const pt = log.patch.find(p => p.t === 'crm_promo_kirim');
  assert.ok(pt.q.includes('id=eq.pk123456-x') && pt.q.includes('hadiah_dipasang_at=is.null')); assert.strictEqual(pt.b.hadiah_conversation_id, 'convBaru');
  assert.ok(log.kirim[0].t.includes('Diskon Produk 10% otomatis dipotong')); ok('hadiah Promo CRM terpasang di chat repeat + ditandai dipakai');

  reset(); promoKirimPalsu = [promoRow({ sent_at: hariLalu(20) })];
  assert.strictEqual(await C.hadiahPromo({ customerId: 'cu1', productId: 'p1' }), null); ok('hadiah promo lewat masa berlaku → tidak dipasang');
  promoKirimPalsu = [promoRow({ product_id: 'p9', crm_promo: { ...promoRow().crm_promo, product_ids: ['p9'] } })];
  assert.strictEqual(await C.hadiahPromo({ customerId: 'cu1', productId: 'p1' }), null); ok('hadiah promo produk lain → tidak dipasang');
  promoKirimPalsu = [promoRow({ crm_promo: { ...promoRow().crm_promo, hadiah: null } })];
  assert.strictEqual(await C.hadiahPromo({ customerId: 'cu1', productId: 'p1' }), null); ok('promo tanpa hadiah → tidak ada potongan');
  promoKirimPalsu = [promoRow({ crm_promo: { ...promoRow().crm_promo, hadiah: 'Potongan Ongkir Rp 10.000' } })];
  const hp = await C.hadiahPromo({ customerId: 'cu1', productId: 'p1' });
  assert.deepStrictEqual(hp.disc, { type: 'potongan_ongkir', value: 10000 }); ok('format hadiah halaman cocok sama pemotong voucher lama (Rp 10.000)');

  reset(); ordersPalsu = [orderSampai]; aiBalas = 'Pakainya 2x sehari ya kak'; promoKirimPalsu = [promoRow()];
  r = await C.tanganiCRM(ctx());
  assert.strictEqual(r.aksi, 'pendampingan'); assert.strictEqual(log.patch.length, 0); assert.ok(log.ai[0].sys.includes('Diskon Produk 10%'));
  ok('pendampingan biasa: AI tahu ada potongan, tapi hadiah belum dipakai');

  console.log(`\n${n} tes lulus`);
})().catch(e => { console.error('GAGAL:', e); process.exit(1); });
