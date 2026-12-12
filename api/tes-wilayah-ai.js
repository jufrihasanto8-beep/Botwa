/**
 * SEMENTARA — endpoint tes langkah AI pencocok alamat (branch tes saja, JANGAN di-merge; hapus setelah tes).
 * Read-only: cuma baca kunci AI dari tabel products (server-side), tidak menulis DB.
 * Butuh header x-tes-token = env TES_WILAYAH_TOKEN (hanya diset untuk Preview branch ini).
 */
const { fetchWithTimeout, sbGet } = require('./_lib/helpers');

const MWAPI_BASE = 'https://api.mwapi.dev';
const PRODUCT_ID = 'd546eb8a-736a-4a77-b12f-31e83941c6c8'; // Notelli Serum (ADSY), ai_provider mwapi
const MODELS = ['claude-sonnet-4-6', 'claude-sonnet-5-5', 'claude-haiku-5-5'];

module.exports = async (req, res) => {
  const token = process.env.TES_WILAYAH_TOKEN || '';
  if (req.method !== 'POST' || token.length < 20 || req.headers['x-tes-token'] !== token) {
    return res.status(404).json({ error: 'not found' });
  }
  const { system = '', prompt, model = MODELS[0], max_tokens = 300 } = req.body || {};
  if (!prompt || typeof prompt !== 'string' || prompt.length > 20000 || !MODELS.includes(model)) {
    return res.status(400).json({ error: 'bad request' });
  }
  let key = null;
  try {
    const rows = await sbGet('products', `?id=eq.${PRODUCT_ID}&select=ai_provider,ai_api_key&limit=1`);
    if (rows[0]?.ai_provider === 'mwapi') key = rows[0].ai_api_key;
  } catch (e) { return res.status(500).json({ error: 'db read failed' }); }
  if (!key) return res.status(500).json({ error: 'no key' });
  const scrub = s => String(s || '').split(key).join('[key]').slice(0, 300);
  try {
    const r = await fetchWithTimeout(`${MWAPI_BASE}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: Math.min(Number(max_tokens) || 300, 800), temperature: 0,
        ...(system ? { system } : {}), messages: [{ role: 'user', content: prompt }] }),
    }, 45000);
    const data = await r.json().catch(() => ({}));
    if (!r.ok || data.error) {
      return res.status(502).json({ error: scrub(data.error?.message || data.error?.type || `HTTP ${r.status}`), status: r.status });
    }
    const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
    return res.status(200).json({ text, usage: data.usage || null, model: data.model || model });
  } catch (e) {
    return res.status(502).json({ error: scrub(e.message) });
  }
};
