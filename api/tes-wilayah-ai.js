/**
 * SEMENTARA — endpoint tes langkah AI pencocok alamat (branch tes saja, JANGAN di-merge; hapus setelah tes).
 * Read-only: baca kunci AI dari tabel products dan form_alamat dari conversations (server-side). Tidak menulis DB.
 * Butuh token = env TES_WILAYAH_TOKEN (hanya diset untuk Preview branch ini).
 * GET ?t=<token>&q=<base64url(gzip(json))>, json = { mode:'pick'|'extract', model?, items:[{i, c, k:[..], l:[..]}] }
 */
const zlib = require('zlib');
const { fetchWithTimeout, sbGet } = require('./_lib/helpers');

const MWAPI_BASE = 'https://api.mwapi.dev';
const PRODUCT_ID = 'd546eb8a-736a-4a77-b12f-31e83941c6c8'; // Notelli Serum (ADSY), ai_provider mwapi
const MODELS = ['claude-sonnet-4-6', 'claude-sonnet-5-5', 'claude-haiku-5-5'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sleep = ms => new Promise(r => setTimeout(r, ms));

const SYS_PICK = 'Kamu pencocok alamat pengiriman di Indonesia. Kamu hanya boleh memilih wilayah dari daftar kandidat yang diberikan, tidak boleh mengarang nama lain. Kalau alamat tidak cukup jelas untuk satu pilihan, jawab null.';
const SYS_EXTRACT = 'Kamu membaca alamat pengiriman di Indonesia yang ditulis pelanggan (sering ada salah ketik dan singkatan). Tulis nama kelurahan/desa, kecamatan, dan kabupaten/kota yang paling mungkin dimaksud, dengan ejaan resmi. Kalau tidak tahu, isi null. Jangan menebak kalau alamat tidak menyebut atau tidak jelas menunjuk lokasinya.';

function promptPick(fa, k, l) {
  const kk = k.map((x, n) => `${n + 1}. ${x}`).join('\n') || '(kosong)';
  const ll = l.map((x, n) => `${n + 1}. ${x}`).join('\n') || '(kosong)';
  return `Alamat dari pelanggan:\n"""${fa}"""\n\nKandidat kecamatan (Kecamatan | Kabupaten/Kota):\n${kk}\n\nKandidat kelurahan/desa (Kelurahan | Kecamatan | Kabupaten/Kota):\n${ll}\n\n` +
    'Pilih kecamatan hanya kalau alamat jelas menunjuk ke salah satu kandidat (nama kecamatan/kelurahan disebut, atau nama jalan/perumahan/tempat terkenal yang kamu yakin letaknya). Kalau ragu, ada dua kemungkinan atau lebih, atau tidak ada kandidat yang cocok, isi null. Kelurahan dipilih hanya kalau disebut atau jelas.\n' +
    'Jawab JSON saja tanpa teks lain: {"kec": nomor kandidat kecamatan atau null, "kel": nomor kandidat kelurahan atau null, "yakin": "tinggi" atau "sedang" atau "rendah"}';
}
function promptExtract(fa) {
  return `Alamat dari pelanggan:\n"""${fa}"""\n\nJawab JSON saja tanpa teks lain: {"kelurahan": string atau null, "kecamatan": string atau null, "kabupaten": string atau null}`;
}

module.exports = async (req, res) => {
  const token = process.env.TES_WILAYAH_TOKEN || '';
  if (req.method !== 'GET' || token.length < 20 || req.query.t !== token) return res.status(404).json({ error: 'not found' });
  let job;
  try {
    job = JSON.parse(zlib.gunzipSync(Buffer.from(String(req.query.q || ''), 'base64url')).toString('utf8'));
  } catch (e) { return res.status(400).json({ error: 'bad q' }); }
  const mode = job.mode === 'extract' ? 'extract' : 'pick';
  const model = MODELS.includes(job.model) ? job.model : MODELS[0];
  const items = Array.isArray(job.items) ? job.items.slice(0, 8) : [];
  if (!items.length || items.some(it => !UUID.test(String(it.c)))) return res.status(400).json({ error: 'bad items' });

  let key = null;
  try {
    const rows = await sbGet('products', `?id=eq.${PRODUCT_ID}&select=ai_provider,ai_api_key&limit=1`);
    if (rows[0]?.ai_provider === 'mwapi') key = rows[0].ai_api_key;
  } catch (e) { return res.status(500).json({ error: 'db read failed' }); }
  if (!key) return res.status(500).json({ error: 'no key' });
  const scrub = s => String(s || '').split(key).join('[key]').slice(0, 300);

  let fas = {};
  try {
    const ids = items.map(it => it.c).join(',');
    const rows = await sbGet('conversations', `?id=in.(${ids})&select=id,state->>form_alamat`);
    for (const r of rows) fas[r.id] = r.form_alamat || '';
  } catch (e) { return res.status(500).json({ error: 'db read failed (conv)' }); }

  const out = [];
  for (let n = 0; n < items.length; n++) {
    const it = items[n];
    const fa = fas[it.c] || '';
    const k = (it.k || []).map(String).slice(0, 80), l = (it.l || []).map(String).slice(0, 20);
    const body = JSON.stringify({ model, max_tokens: 200, temperature: 0,
      system: mode === 'pick' ? SYS_PICK : SYS_EXTRACT,
      messages: [{ role: 'user', content: mode === 'pick' ? promptPick(fa, k, l) : promptExtract(fa) }] });
    let result = null;
    for (let attempt = 0; attempt < 3 && !result; attempt++) {
      if (n > 0 || attempt > 0) await sleep(attempt ? 4000 * attempt : 700);
      try {
        const r = await fetchWithTimeout(`${MWAPI_BASE}/v1/messages`, { method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' }, body }, 40000);
        const data = await r.json().catch(() => ({}));
        if (r.status === 429 || r.status === 529 || r.status >= 500) { if (attempt === 2) result = { i: it.i, error: `HTTP ${r.status}`, calls: attempt + 1 }; continue; }
        if (!r.ok || data.error) { result = { i: it.i, error: scrub(data.error?.message || `HTTP ${r.status}`), calls: attempt + 1 }; break; }
        const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
        result = { i: it.i, text, usage: data.usage || null, model: data.model || model, calls: attempt + 1 };
      } catch (e) { if (attempt === 2) result = { i: it.i, error: scrub(e.message), calls: attempt + 1 }; }
    }
    out.push(result);
  }
  return res.status(200).json({ mode, results: out });
};
