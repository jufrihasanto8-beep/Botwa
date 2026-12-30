/* Tes lokal CRM tahap 4 (tanpa jaringan): node api/_lib/crm-reply.test.js */
const assert = require('assert');
const Module = require('module');

// ── Modul palsu untuk helpers / ai / customer / send ──
const log = { post: [], kirim: [], simpan: [], ai: [] };
let ordersPalsu = [], aiBalas = 'Pakainya 2x sehari ya kak 😊', aiError = null, history = [];
const palsu = {
  './helpers': {
    sbGet: async (t) => (t === 'orders_new' ? ordersPalsu : t === 'products' ? [{ id: 'p2', nama: 'Kapsul', product_knowledge: 'x' }] : []),
    sbPost: async (t, b) => { log.post.push({ t, b }); return [{ id: 'convBaru', ...b }]; },
  },
  './ai': { callClaude: async (sys, msgs) => { log.ai.push({ sys, msgs }); if (aiError) throw aiError; return aiBalas; } },
  './customer': {
    getContextMessages: async () => history.map(m => ({ ...m })),
    saveMessage: async (conv, role, isi, wamid) => { log.simpan.push({ conv, role, isi, wamid }); return [{}]; },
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

const reset = () => { for (const k in log) log[k] = []; aiBalas = 'Pakainya 2x sehari ya kak 😊'; aiError = null; history = [{ role: 'user', content: 'cara pakainya gimana kak' }]; };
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

  console.log(`\n${n} tes lulus`);
})().catch(e => { console.error('GAGAL:', e); process.exit(1); });
