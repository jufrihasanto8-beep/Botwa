'use strict';
/* Tes lokal pengirim CRM tanpa jaringan: node test.js */
const assert = require('assert');
process.env.SUPABASE_URL = 'https://sb.test';
process.env.SUPABASE_SERVICE_KEY = 'k';
process.env.WEBHOOK_SECRET = 's';
process.env.CRM_ENV_FILE = '/nonexistent';
process.env.CRM_GATEWAY_URL = 'http://gw.test';
const L = require('./lib');

/* ── lib ── */
assert.strictEqual(L.normalisasiNomor('0812-3456-7890'), '6281234567890');
assert.strictEqual(L.normalisasiNomor('+62 812 3456 7890'), '6281234567890');
assert.strictEqual(L.normalisasiNomor('812345678'), '62812345678');
assert.strictEqual(L.normalisasiNomor('12'), '');
const jam = (h, m) => new Date(Date.UTC(2026, 11, 30, h - 7, m)); // jam WIB -> Date
assert.strictEqual(L.dalamJamKirim('08:00', '20:00', jam(8, 0)), true);
assert.strictEqual(L.dalamJamKirim('08:00', '20:00', jam(7, 59)), false);
assert.strictEqual(L.dalamJamKirim('08:00', '20:00', jam(20, 0)), false);
assert.strictEqual(L.dalamJamKirim('20:00', '02:00', jam(23, 0)), true);
assert.strictEqual(L.awalHariWIB(jam(1, 30)), '2026-12-29T17:00:00.000Z');
const env = L.parseEnv('A=1\nexport B="dua tiga"\n# x\nC=4 # komentar\n');
assert.deepStrictEqual(env, { A: '1', B: 'dua tiga', C: '4' });
const order = { qty: 2, sampai_at: '2026-12-20T03:00:00Z', no_resi: 'R1', ekspedisi: 'jne', customer_nama: 'Budi',
  alamat: { jalan: 'Jl. A', kecamatan: 'Ngemplak', kabupaten: 'Kab. Sleman', provinsi: 'DIY' } };
const pesan = L.isiVariabel('Hai {nama}, {produk} {qty} box sampai {tgl_sampai} (H+{hari}), habis {perkiraan_habis}. {ekspedisi} {resi}. {alamat}',
  { order, produk: { nama: 'Serum', durasi_konsumsi_hari: 15 }, customer: { nama: 'Budi S' } }, jam(10, 0));
assert.strictEqual(pesan, 'Hai Budi S, Serum 2 box sampai 20 Desember 2026 (H+10), habis 19 Januari 2027. JNE R1. Jl. A, Ngemplak, Kab. Sleman, DIY');
assert.strictEqual(L.pilihVariasi({ variasi: ['a', ' ', 'b'] }, () => 0.99), 'b');
assert.strictEqual(L.pilihVariasi({ variasi: [], isi: 'x' }), 'x');
const j = L.jedaAcak(5, 15, () => 0.5); assert.ok(j === 10000);
console.log('lib OK');

/* ── putaran dengan fetch palsu ── */
function skenario(o) {
  const panggilan = { patch: [], post: [], gateway: [] };
  const row = {
    id: 'j1aaaaaaaa', user_id: 'u1uuuuuuuu', status: 'menunggu', percobaan: 0, customer_id: 'c1', conversation_id: 'v1',
    jadwal_at: new Date(Date.now() - 3600000).toISOString(),
    orders_new: { id: 'o1', product_id: 'p1', customer_id: 'c1', status: 'selesai', status_tracking: 'DELIVERED', qty: 1,
      sampai_at: new Date(Date.now() - 2 * 86400000).toISOString(), customer_nama: 'Budi', customer_phone: '0812' },
    crm_fu_aturan: { nama: 'D+1', aktif: true, mode: 'template', product_ids: null, variasi: ['Halo {nama}, {produk} udah dicoba?'], gambar_url: null },
    ...(o.row || {}),
  };
  global.fetch = async (url, opt = {}) => {
    const u = new URL(url); const m = opt.method || 'GET';
    const json = (d, s = 200) => ({ ok: s < 300, status: s, text: async () => JSON.stringify(d), json: async () => d });
    if (u.host === 'gw.test') {
      if (u.pathname.startsWith('/session/status/')) return json({ status: o.sesi || 'connected' });
      if (u.pathname === '/send') { panggilan.gateway.push(JSON.parse(opt.body)); return o.gwGagal ? json({ error: 'boom' }, 500) : json({ ok: true, wamid: 'W1' }); }
    }
    const tabel = u.pathname.replace('/rest/v1/', '');
    if (m === 'PATCH') { panggilan.patch.push({ tabel, q: u.search, body: JSON.parse(opt.body) }); return json([{ id: 'x' }]); }
    if (m === 'POST' && tabel === 'rpc/crm_refresh_jadwal') return json({ dibuat: 0, diubah: 0 });
    if (m === 'POST') { panggilan.post.push({ tabel, body: JSON.parse(opt.body) }); return json(null, 201); }
    if (tabel === 'crm_pengaturan') return json([{ user_id: 'u1uuuuuuuu', kirim_aktif: o.aktif !== false, nomor_tes: o.nomorTes || null,
      jam_mulai: '00:00', jam_selesai: '00:00', batas_per_nomor: o.batas || 20, jeda_chat_jam: 3, maks_coba: 3 }]);
    if (tabel === 'crm_fu_jadwal') return json(u.searchParams.get('select') === 'session_id' ? (o.terkirimHariIni || []) : [row]);
    if (tabel === 'orders_new') return json(o.repeat ? [{ id: 'o2' }] : []);
    if (tabel === 'customers') return json([{ nama: 'Budi', wa_number: '6281200000001', reply_jid: null, opt_out_promo: false }]);
    if (tabel === 'conversations') return json([{ status: o.convStatus || 'selesai' }]);
    if (tabel === 'conv_messages') return json(o.baruChat ? [{ id: 'm' }] : []);
    if (tabel === 'products') return json([{ id: 'p1', nama: 'Serum', durasi_konsumsi_hari: 30, wa_session_id: 'sesiA' }]);
    throw new Error('url tak dikenal ' + url);
  };
  return panggilan;
}
const statusAkhir = (p) => p.patch.filter(x => x.tabel === 'crm_fu_jadwal' && x.q.includes('id=eq.j1')).map(x => x.body.status).filter(Boolean);

(async () => {
  // tidur dipercepat
  const realSetTimeout = global.setTimeout;
  global.setTimeout = (fn, ms, ...a) => realSetTimeout(fn, Math.min(ms, 5), ...a);
  const { putaran } = require('./index');

  let p = skenario({});
  await putaran();
  assert.strictEqual(p.gateway.length, 1);
  assert.strictEqual(p.gateway[0].wa_number, '6281200000001');
  assert.strictEqual(p.gateway[0].session_id, 'sesiA');
  assert.strictEqual(p.gateway[0].message, 'Halo Budi, Serum udah dicoba?');
  assert.deepStrictEqual(statusAkhir(p), ['mengirim', 'terkirim']);
  const cm = p.post.find(x => x.tabel === 'conv_messages');
  assert.ok(cm && cm.body.isi === '[CRM: D+1] Halo Budi, Serum udah dicoba?' && cm.body.wamid === 'W1');
  console.log('live OK');

  p = skenario({ nomorTes: '0812 9999 0000' });
  await putaran();
  assert.strictEqual(p.gateway[0].wa_number, '6281299990000');
  assert.deepStrictEqual(statusAkhir(p), ['mengirim', 'menunggu']);
  assert.ok(p.patch.some(x => x.body.tes_at));
  assert.ok(!p.post.some(x => x.tabel === 'conv_messages'));
  console.log('mode tes OK');

  p = skenario({ nomorTes: '12' });
  await putaran();
  assert.strictEqual(p.gateway.length, 0);
  console.log('nomor tes salah = tidak kirim OK');

  p = skenario({ repeat: true });
  await putaran();
  assert.strictEqual(p.gateway.length, 0);
  assert.ok(p.patch.some(x => x.body.status === 'batal' && x.body.alasan === 'sudah_repeat'));
  console.log('sudah repeat OK');

  p = skenario({ convStatus: 'eskalasi' });
  await putaran();
  assert.strictEqual(p.gateway.length, 0);
  assert.ok(p.patch.some(x => x.body.status === 'ditahan' && x.body.alasan === 'komplain'));
  console.log('eskalasi OK');

  p = skenario({ baruChat: true });
  await putaran();
  assert.strictEqual(p.gateway.length, 0);
  assert.deepStrictEqual(statusAkhir(p), []);
  console.log('customer baru chat = tunda OK');

  p = skenario({ aktif: false });
  await putaran();
  assert.strictEqual(p.gateway.length, 0);
  console.log('saklar off OK');

  p = skenario({ sesi: 'disconnected' });
  await putaran();
  assert.strictEqual(p.gateway.length, 0);
  console.log('WA putus = tidak kirim OK');

  p = skenario({ batas: 2, terkirimHariIni: [{ session_id: 'sesiA' }, { session_id: 'sesiA' }] });
  await putaran();
  assert.strictEqual(p.gateway.length, 0);
  console.log('batas per nomor OK');

  p = skenario({ gwGagal: true });
  await putaran();
  assert.deepStrictEqual(statusAkhir(p), ['mengirim', 'menunggu']);
  p = skenario({ gwGagal: true, row: { percobaan: 2 } });
  await putaran();
  assert.deepStrictEqual(statusAkhir(p), ['mengirim', 'gagal']);
  console.log('gagal kirim + batas percobaan OK');

  p = skenario({ row: { crm_fu_aturan: { nama: 'X', aktif: true, mode: 'template', product_ids: ['p9'], variasi: ['a'] } } });
  await putaran();
  assert.ok(p.patch.some(x => x.body.alasan === 'produk_dikeluarkan'));
  assert.strictEqual(p.gateway.length, 0);
  console.log('produk dikeluarkan OK');

  console.log('SEMUA TES PENGIRIM CRM LULUS');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
