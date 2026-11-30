/**
 * AI helpers — callClaude, resolveAI, extractLokasiHaiku, aiMatchKelurahan, updateRingkasan
 */

const { fetchWithTimeout, sbGet, sbPatch } = require('./helpers');

const ANTHROPIC_BASE = 'https://api.anthropic.com';
const MWAPI_BASE     = 'https://api.mwapi.dev';
const FABLEAI_BASE   = 'https://api.fableaiapi.com';
const PROVIDER_BASE  = { mwapi: MWAPI_BASE, fableai: FABLEAI_BASE };

/* ── RESOLVE AI ENDPOINT — product-level → user-level fallback ── */
function resolveAI(product, userAnthropicKey) {
  // 1. Product punya ai_api_key → pakai sesuai provider
  if (product?.ai_api_key) {
    const base = PROVIDER_BASE[product.ai_provider] || ANTHROPIC_BASE;
    // Kalau pakai 3rd party (MWAPI/FableAI) DAN user punya anthropic_key → set fallback ke Anthropic direct
    const fallback = (base !== ANTHROPIC_BASE && userAnthropicKey)
      ? { key: userAnthropicKey, base: ANTHROPIC_BASE }
      : null;
    return { key: product.ai_api_key, base, fallback };
  }
  // 2. Fallback ke user anthropic_key dari Settings
  if (userAnthropicKey) {
    return { key: userAnthropicKey, base: ANTHROPIC_BASE, fallback: null };
  }
  return { key: null, base: ANTHROPIC_BASE, fallback: null };
}

/* ── CALL CLAUDE ──────────────────────────────────────────── */
async function callClaude(systemPrompt, messages, model = 'claude-haiku-5-5', apiKey = null, baseUrl = null, fallback = null) {
  const key = apiKey;
  if (!key) throw new Error('API key AI belum diset (cek Settings atau Product)');
  const base = baseUrl || ANTHROPIC_BASE;

  // Attempt 1 & 2: primary provider
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetchWithTimeout(`${base}/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': key,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: 2048,
          system: systemPrompt,
          messages,
        }),
      }, 30000);
      const data = await res.json();
      if (data.error) {
        console.log(`[callClaude] Attempt ${attempt + 1} error: ${data.error.message || data.error.type}`);
        if (attempt === 0) { await new Promise(r => setTimeout(r, 1000)); continue; }
        break; // keluar loop, coba fallback
      }
      const textBlock = data.content?.find(b => b.type === 'text');
      if (textBlock?.text) return textBlock.text;
      // Empty response → retry
      if (attempt === 0) {
        console.log(`[callClaude] Empty response, retry...`);
        await new Promise(r => setTimeout(r, 1000));
        continue;
      }
      console.log(`[callClaude] Empty response after retry, content:`, JSON.stringify(data.content?.map(b => b.type)));
      break; // keluar loop, coba fallback
    } catch (e) {
      console.log(`[callClaude] Attempt ${attempt + 1} exception: ${e.message}`);
      if (attempt === 0) { await new Promise(r => setTimeout(r, 1000)); continue; }
      break; // keluar loop, coba fallback
    }
  }

  // Attempt 3: fallback ke Anthropic direct (kalau ada)
  if (fallback?.key) {
    console.log(`[callClaude] ⚡ Fallback ke Anthropic direct...`);
    try {
      const res = await fetchWithTimeout(`${fallback.base}/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': fallback.key,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: 2048,
          system: systemPrompt,
          messages,
        }),
      }, 30000);
      const data = await res.json();
      if (data.error) {
        console.log(`[callClaude] Fallback error: ${data.error.message || data.error.type}`);
        return '';
      }
      const textBlock = data.content?.find(b => b.type === 'text');
      if (textBlock?.text) {
        console.log(`[callClaude] ✅ Fallback berhasil`);
        return textBlock.text;
      }
    } catch (e) {
      console.log(`[callClaude] Fallback exception: ${e.message}`);
    }
  }

  return '';
}

/* ── EXTRACT LOKASI PAKAI HAIKU (untuk reply customer setelah AI tanya alamat) ── */
async function extractLokasiHaiku(text, apiKey, baseUrl = null) {
  const key = apiKey;
  if (!key) return null;
  const base = baseUrl || ANTHROPIC_BASE;
  const prompt = `Dari teks berikut, ekstrak nama kelurahan/desa, kecamatan, dan kabupaten/kota di Indonesia jika ada.
Teks: "${text}"
Jawab dengan JSON saja tanpa penjelasan: {"kelurahan":"...","kecamatan":"...","kabupaten":"..."} atau null jika tidak ada nama wilayah Indonesia yang jelas.
Isi field yang ada saja, kosongkan yang tidak disebutkan. Jangan mengarang.`;
  try {
    const res = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-haiku-5-5', max_tokens: 80, messages: [{ role: 'user', content: prompt }] }),
    });
    const data = await res.json();
    const raw = data.content?.[0]?.text?.trim() || '';
    if (!raw || raw === 'null') return null;
    const parsed = JSON.parse(raw);
    if (!parsed.kecamatan && !parsed.kabupaten && !parsed.kelurahan) return null;
    return parsed;
  } catch { return null; }
}

/* ── AI MATCH KELURAHAN — pakai Haiku untuk analisis jawaban customer ── */
async function aiMatchKelurahan(customerMsg, candidates, kecamatan, kabupaten, apiKey, baseUrl = null) {
  if (!apiKey || !candidates?.length) return null;
  const base = baseUrl || ANTHROPIC_BASE;
  const prompt = `Customer sedang ditanya kelurahan di Kec. ${kecamatan}, ${kabupaten}.
Daftar kelurahan yang valid: ${candidates.join(', ')}

Customer menjawab: "${customerMsg}"

Kelurahan mana yang dimaksud customer? Pertimbangkan typo, singkatan, atau ejaan tidak baku.
Jawab HANYA dengan nama kelurahan persis dari daftar di atas, atau "null" jika benar-benar tidak bisa ditentukan.`;
  try {
    const res = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-haiku-5-5', max_tokens: 50, messages: [{ role: 'user', content: prompt }] }),
    });
    const data = await res.json();
    const raw = (data.content?.[0]?.text || '').trim().replace(/^["']|["']$/g, '');
    if (!raw || raw === 'null') return null;
    // Pastikan jawaban AI memang ada di candidates
    const matched = candidates.find(c => c.toLowerCase() === raw.toLowerCase());
    if (matched) {
      console.log(`[aiMatchKel] "${customerMsg}" → "${matched}" (Sonnet match)`);
      return matched;
    }
    // Fallback: cek partial match (AI mungkin jawab sedikit beda format)
    const partial = candidates.find(c => raw.toLowerCase().includes(c.toLowerCase()) || c.toLowerCase().includes(raw.toLowerCase()));
    if (partial) {
      console.log(`[aiMatchKel] "${customerMsg}" → "${partial}" (partial match from "${raw}")`);
      return partial;
    }
    console.log(`[aiMatchKel] "${customerMsg}" → AI jawab "${raw}" tapi tidak ada di candidates`);
    return null;
  } catch(e) { console.error('[aiMatchKel] Error:', e.message); return null; }
}

/* ── UPDATE RINGKASAN BERJALAN (non-blocking) ─────────────── */
// Cooldown per user — hindari burst Claude call saat banyak conversation aktif bersamaan
const _ringkasanCooldown = new Map(); // aiKey → timestamp terakhir
const RINGKASAN_COOLDOWN_MS = 3 * 60 * 1000; // 3 menit antar ringkasan per user/key

async function updateRingkasan(conversationId, aiKey, aiBase, aiFallback) {
  try {
    // ── Cooldown check: skip kalau user baru panggil < 3 menit lalu ──
    const lastCall = _ringkasanCooldown.get(aiKey) || 0;
    if (Date.now() - lastCall < RINGKASAN_COOLDOWN_MS) {
      console.log(`[updateRingkasan] skip — cooldown ${Math.round((RINGKASAN_COOLDOWN_MS - (Date.now() - lastCall)) / 1000)}s lagi`);
      return;
    }
    _ringkasanCooldown.set(aiKey, Date.now());

    const msgs = await sbGet('conv_messages',
      `?conversation_id=eq.${conversationId}&order=created_at.desc&limit=50`
    );
    if (msgs.length < 6) return; // belum cukup untuk diringkas

    const transcript = msgs.reverse().map(m =>
      `${m.role === 'customer' ? 'Customer' : 'AI'}: ${m.isi}`
    ).join('\n');

    const ringkasan = await callClaude(
      'Buat ringkasan singkat percakapan CS ini dalam 3-5 kalimat bahasa Indonesia. Fokus pada: keluhan customer, produk yang dibahas, tahap percakapan (konsultasi/tertarik/mau beli/sudah order), dan data yang sudah terkumpul (nama/HP/alamat). Singkat dan padat.',
      [{ role: 'user', content: transcript }],
      'claude-haiku-5-5',
      aiKey,
      aiBase,
      aiFallback
    );

    if (ringkasan) {
      await sbPatch('conversations', `?id=eq.${conversationId}`, { ringkasan });
    }
  } catch (e) {
    console.error('updateRingkasan error:', e.message);
  }
}

module.exports = {
  ANTHROPIC_BASE,
  MWAPI_BASE,
  FABLEAI_BASE,
  PROVIDER_BASE,
  resolveAI,
  callClaude,
  extractLokasiHaiku,
  aiMatchKelurahan,
  updateRingkasan,
};
