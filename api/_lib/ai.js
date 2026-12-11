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

/* ── STRIP THINKING LEAK — hapus reasoning yang bocor ke output ── */
function stripThinkingLeak(text) {
  if (!text) return text;

  // Kalau ada "Final answer:" → pakai teks setelahnya saja (itu jawaban yang sudah direvisi)
  const finalMatch = text.match(/\n\n\s*Final answer:\s*\n+([\s\S]+)$/i);
  if (finalMatch) {
    const final = finalMatch[1].trim();
    if (final.length >= 10) {
      console.log(`[stripThinking] Pakai "Final answer" (${text.length} → ${final.length} chars)`);
      return final;
    }
  }

  // Strip pola thinking: "Wait,", "Let me think", "Actually,", "Hmm,", dll
  const thinkingPattern = /\n\n(?:Wait|Actually|Hmm|Let me|I need to|I should|I think|No,|Also,|Hold on|Okay so|The aturan|However,|But wait)[^\n]*(?:\n(?![\n])[^\n]*)*/gi;
  let cleaned = text.replace(thinkingPattern, '');
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n').trim();
  if (cleaned !== text) {
    console.log(`[stripThinking] Stripped ${text.length - cleaned.length} chars of leaked reasoning`);
  }
  return cleaned;
}

/* ── CALL CLAUDE ──────────────────────────────────────────── */
async function callClaude(systemPrompt, messages, model = 'claude-haiku-5-5', apiKey = null, baseUrl = null, fallback = null) {
  const key = apiKey;
  if (!key) throw new Error('API key AI belum diset (cek Settings atau Product)');
  const base = baseUrl || ANTHROPIC_BASE;

  // Single attempt primary provider (25s timeout) — langsung fallback kalau gagal
  // Vercel Hobby limit 60s, jadi ga bisa retry 2x (25+25 = 50s habis sebelum fallback)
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
    }, 25000);
    const data = await res.json();
    if (data.error) {
      console.log(`[callClaude] Primary error: ${data.error.message || data.error.type}`);
    } else {
      const textBlock = data.content?.find(b => b.type === 'text');
      if (textBlock?.text) return stripThinkingLeak(textBlock.text);
      console.log(`[callClaude] Empty response, content:`, JSON.stringify(data.content?.map(b => b.type)));
    }
  } catch (e) {
    console.log(`[callClaude] Primary exception: ${e.message}`);
  }

  // Fallback ke Anthropic direct (kalau ada)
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
      }, 25000);
      const data = await res.json();
      if (data.error) {
        console.log(`[callClaude] Fallback error: ${data.error.message || data.error.type}`);
        return '';
      }
      const textBlock = data.content?.find(b => b.type === 'text');
      if (textBlock?.text) {
        console.log(`[callClaude] ✅ Fallback berhasil`);
        return stripThinkingLeak(textBlock.text);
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
    const res = await fetchWithTimeout(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-haiku-5-5', max_tokens: 1024, messages: [{ role: 'user', content: prompt }] }),
    }, 10000);
    const data = await res.json();
    const raw = (data.content?.find(b => b.type === 'text')?.text || '').trim();
    if (!raw || raw === 'null') return null;
    const parsed = JSON.parse(raw);
    if (!parsed.kecamatan && !parsed.kabupaten && !parsed.kelurahan) return null;
    return parsed;
  } catch { return null; }
}

/* ── BACA ALAMAT DETAIL PAKAI HAIKU 4.5 (jalan/RT/dusun/patokan dari balasan customer) ──
 * Dipanggil hanya saat bot lagi nunggu alamat detail (hemat token).
 * Return { is_alamat: boolean, detail: string } atau null kalau gagal (caller fallback ke regex).
 */
const HAIKU_ALAMAT_MODEL = 'claude-haiku-4-5-20251001';
async function bacaAlamatDetailHaiku(text, { wilayah = '' } = {}, apiKey, baseUrl = null) {
  if (!apiKey || !text) return null;
  const base = baseUrl || ANTHROPIC_BASE;
  const prompt = `Kamu membaca balasan customer WhatsApp toko online. Bot baru saja menanyakan alamat detail pengiriman (nama jalan, RT/RW, dusun, nomor rumah, atau patokan rumah).
${wilayah ? `Wilayah customer yang sudah diketahui: ${wilayah}.\n` : ''}Balasan customer: "${String(text).slice(0, 500)}"

Apakah balasan ini berisi alamat detail atau patokan rumah (contoh: "Jl. Melati no 5", "Dusun 1", "RT 2 RW 3", "50m di belakang gereja HKBP", "depan SD Negeri 3")?
- Jawaban setuju saja (ok, iya, siap), pertanyaan, atau cuma nama desa/kecamatan/kabupaten TANPA jalan/dusun/RT/patokan = BUKAN alamat detail.
- Kalau iya, salin bagian alamat detail/patokannya apa adanya dari teks customer (boleh rapikan spasi), tanpa nama desa/kecamatan/kabupaten/provinsi kalau bisa dipisah. Jangan mengarang.
Jawab JSON saja tanpa penjelasan: {"is_alamat":true,"detail":"..."} atau {"is_alamat":false,"detail":""}`;
  try {
    const res = await fetchWithTimeout(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: HAIKU_ALAMAT_MODEL, max_tokens: 200, messages: [{ role: 'user', content: prompt }] }),
    }, 10000);
    if (!res.ok) { console.error(`[bacaAlamat] HTTP ${res.status}`); return null; }
    const data = await res.json();
    const raw = (data.content?.find(b => b.type === 'text')?.text || '').trim();
    const jsonStr = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').match(/\{[\s\S]*\}/)?.[0];
    if (!jsonStr) return null;
    const parsed = JSON.parse(jsonStr);
    if (typeof parsed.is_alamat !== 'boolean') return null;
    const detail = String(parsed.detail || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    return { is_alamat: parsed.is_alamat && detail.length >= 3, detail };
  } catch (e) { console.error('[bacaAlamat] Error:', e.message); return null; }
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
    const res = await fetchWithTimeout(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-haiku-5-5', max_tokens: 1024, messages: [{ role: 'user', content: prompt }] }),
    }, 10000);
    const data = await res.json();
    const raw = (data.content?.find(b => b.type === 'text')?.text || '').trim().replace(/^["']|["']$/g, '');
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
  bacaAlamatDetailHaiku,
  updateRingkasan,
};
