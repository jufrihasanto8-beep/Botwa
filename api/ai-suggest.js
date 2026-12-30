/**
 * AI Suggest Reply + Customer Risk Detection
 * Routes:
 *   GET ?action=risk&wa_number=&wilayah= → customer risk check
 *   POST (default) → AI suggest reply
 */
const ANTHROPIC_KEY     = process.env.ANTHROPIC_KEY;
const SUPABASE_URL      = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;

const MWAPI_BASE     = 'https://api.mwapi.dev';
const ANTHROPIC_BASE = 'https://api.anthropic.com';

const { panggilAI, teksPertama } = require('./_lib/ai');

function resolveAI(product, userAnthropicKey) {
  if (product?.ai_api_key) {
    const base = product.ai_provider === 'mwapi' ? MWAPI_BASE : ANTHROPIC_BASE;
    // Cadangan: key Anthropic dari Settings user (sama seperti bot utama)
    const fallback = (base !== ANTHROPIC_BASE && userAnthropicKey)
      ? { key: userAnthropicKey, base: ANTHROPIC_BASE }
      : null;
    return { key: product.ai_api_key, base, fallback };
  }
  if (userAnthropicKey) return { key: userAnthropicKey, base: ANTHROPIC_BASE, fallback: null };
  return { key: ANTHROPIC_KEY, base: ANTHROPIC_BASE, fallback: null };
}

const GAGAL_AI = 'AI tidak menjawab (utama dan cadangan gagal), coba lagi sebentar';

/* ── FETCH WITH TIMEOUT ───────────────────────────────────── */
async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    return res;
  } finally {
    clearTimeout(timeoutId);
  }
}

const SB_HEADERS = { 'apikey': SUPABASE_SERVICE_KEY, 'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}` };

async function sbGet(path) {
  const res = await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/${path}`, { headers: SB_HEADERS }, 5000);
  return res.json();
}

async function getUserAnthropicKey(userId) {
  if (!userId) return null;
  try {
    const data = await sbGet(`users?id=eq.${userId}&select=anthropic_key&limit=1`);
    return data[0]?.anthropic_key || null;
  } catch { return null; }
}

const MNG_PUBLIC_HEADERS = {
  'User-Agent': 'Mozilla/5.0',
  'Accept': 'application/json',
};

// Hitung ongkir dari wilayah string via Mengantar public API
async function hitungOngkirByWilayah(wilayah, product, userId, qty = 1) {
  try {
    const fmt = n => `Rp ${Number(n || 0).toLocaleString('id-ID')}`;

    const [userRows, whitelist] = await Promise.all([
      sbGet(`users?id=eq.${userId}&select=mengantar_area_id&limit=1`),
      sbGet(`courier_whitelist?user_id=eq.${userId}&aktif=eq.true`),
    ]);
    const originId = userRows[0]?.mengantar_area_id || process.env.MENGANTAR_ORIGIN_ID;
    console.log(`[ai-suggest] hitungOngkir: wilayah="${wilayah}" originId=${originId || 'null'}`);
    if (!originId) return null;

    // Cari destination via autofill
    const searchRes = await fetchWithTimeout(
      `https://app.mengantar.com/api/address/autofill?keyword=${encodeURIComponent(wilayah)}`,
      { headers: MNG_PUBLIC_HEADERS }, 15000
    ).then(r => r.json()).catch(() => null);
    const areas = Array.isArray(searchRes) ? searchRes : (searchRes?.data || []);
    const area = areas[0];
    const areaId = area?._id || area?.id;
    console.log(`[ai-suggest] autofill "${wilayah}" → areaId=${areaId}`);
    if (!areaId) return null;

    // Ambil rates via allEstimatePublic (pakai price bukan estimatedSpecialPrice)
    const beratKg = ((product?.berat_gram || 1000) / 1000) * qty;
    const ratesRes = await fetchWithTimeout(
      `https://app.mengantar.com/api/order/allEstimatePublic?origin_id=${originId}&destination_id=${areaId}&weight=${beratKg}`,
      { headers: MNG_PUBLIC_HEADERS }, 20000
    ).then(r => r.json()).catch(() => null);
    if (!ratesRes?.success || !ratesRes.data) return null;

    let rates = Object.entries(ratesRes.data)
      .filter(([name, info]) => !name.toLowerCase().includes('cargo') && !info.unsupported && (info.price || 0) > 0)
      .map(([name, info]) => ({ courier_name: name, price: info.price, cod_supported: !info.unsupported_cod }));
    if (!rates.length) return null;

    // Filter whitelist
    const namaSet = new Set((whitelist || []).map(w => (w.nama || '').toLowerCase()));
    if (namaSet.size > 0) {
      const norm = s => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const filtered = rates.filter(r => namaSet.has(norm(r.courier_name)));
      if (filtered.length) rates = filtered;
    }
    rates.sort((a, b) => a.price - b.price);
    const best = rates[0];
    if (!best) return null;

    // Promo ongkir
    let promo = product?.promo_ongkir || {};
    if (typeof promo === 'string') try { promo = JSON.parse(promo); } catch { promo = {}; }
    let ongkirPromo = best.price;
    if (promo.tipe === 'gratis_penuh') ongkirPromo = 0;
    else if (promo.tipe === 'potong' || promo.tipe === 'gratis_sd') ongkirPromo = Math.max(0, best.price - (promo.nilai || 0));

    // Harga bundling
    let bundling = product?.harga_bundling || [];
    if (typeof bundling === 'string') try { bundling = JSON.parse(bundling); } catch { bundling = []; }
    let harga = (product?.harga || 0) * qty;
    const exact = Array.isArray(bundling) && bundling.find(b => b.qty == qty);
    if (exact) harga = exact.harga;

    const ongkirDisplay = best.price !== ongkirPromo
      ? `~${fmt(best.price)}~ ${fmt(ongkirPromo)}`
      : fmt(ongkirPromo);

    // COD: pakai kurir termurah yang support COD (sama seperti hitungOngkir di wilayah.js).
    // Kalau tidak ada satupun → wilayah tanpa COD: totalCOD & feeCOD = 0, cod_available = false.
    const bestCod = rates.filter(r => r.cod_supported).sort((a, b) => a.price - b.price)[0] || null;
    const codAvailable = !!bestCod;
    let codOngkirPromo = 0;
    if (bestCod) {
      codOngkirPromo = bestCod.price;
      if (promo.tipe === 'gratis_penuh') codOngkirPromo = 0;
      else if (promo.tipe === 'potong' || promo.tipe === 'gratis_sd') codOngkirPromo = Math.max(0, bestCod.price - (promo.nilai || 0));
    }
    const feeCOD = codAvailable ? Math.ceil((harga + codOngkirPromo) * 0.03) : 0;

    return {
      kurir: best.courier_name,
      ongkirAsli: best.price,
      ongkirPromo,
      ongkirDisplay,
      feeCOD,
      harga,
      totalTF: harga + ongkirPromo,
      totalCOD: codAvailable ? harga + codOngkirPromo + feeCOD : 0,
      cod_available: codAvailable,
      codKurir: bestCod?.courier_name || null,
      codOngkirPromo,
    };
  } catch(e) {
    console.error('[ai-suggest] hitungOngkirByWilayah error:', e.message);
    return null;
  }
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  // ── GET: Customer Risk Detection (gabungan dari customer-risk.js) ──
  if (req.method === 'GET' && req.query?.action === 'risk') {
    return handleCustomerRisk(req, res);
  }

  // ── GET: Cek Ongkir by keyword (dari dashboard) ──
  if (req.method === 'GET' && req.query?.action === 'cek-ongkir') {
    return handleCekOngkir(req, res);
  }

  if (req.method !== 'POST') return res.status(405).end();

  // Fallback parse kalau body belum di-parse Vercel
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch(e) {} }
  const { action, messages, product, userId, hari, tipe } = body || {};
  console.log('[ai-suggest] action:', action, 'hari:', hari, 'body_type:', typeof req.body);

  // ── Resolve AI provider (mwapi / anthropic) ──
  const userKey = await getUserAnthropicKey(userId);
  const ai = resolveAI(product, userKey);
  const apiKey  = ai.key || ANTHROPIC_KEY;
  const aiBase  = ai.base;
  if (!apiKey) return res.status(500).json({ error: 'ANTHROPIC_KEY belum diset' });

  // ── ACTION: generate teks follow-up ──
  if (action === 'followup-text') {

    const hariKe   = hari || 2;
    const image_url = body.image_url || null;
    const tipeLabel = { ai: 'AI natural', testimoni: 'testimoni customer', promo: 'promo/diskon', custom: 'pesan custom' }[tipe] || 'custom';

    const toneGuide = hariKe === 2
      ? 'Hari 2 — masih hangat, sambung dari konteks terakhir, jangan kaku'
      : hariKe <= 3
        ? `Hari ${hariKe} — agak soft, kasih value atau social proof ringan`
        : `Hari ${hariKe} — tone penutup, beri ruang tapi pintu tetap terbuka`;

    const imageNote = image_url
      ? `\n- Ada gambar yang akan dikirim bersamaan. Buat caption yang RELEVAN dengan isi gambar tersebut. Caption harus natural, bukan deskripsi gambar.`
      : '';

    const prompt = `Kamu CS WhatsApp toko produk herbal. Buat 1 pesan follow-up untuk customer yang belum balas.

Konteks:
- Follow-up Hari ke-${hariKe} (H+${hariKe - 1} setelah lead masuk)
- Tipe: ${tipeLabel}${imageNote}
- Customer sudah dapat info produk sebelumnya tapi belum balas

Aturan WAJIB:
- Maksimal 2 kalimat
- Natural, hangat, tidak memaksa
- Pakai {nama} untuk nama customer (sistem ganti otomatis)
- 1 emoji saja
- DILARANG markdown (*bold*, dll) — ini WhatsApp
- DILARANG kata: "sistem", "admin", "CS", "tim", "diproses"
- ${toneGuide}

Tulis pesannya langsung, tanpa penjelasan.`;

    // Build message content — tambah gambar kalau ada
    const userContent = image_url
      ? [
          { type: 'image', source: { type: 'url', url: image_url } },
          { type: 'text', text: prompt },
        ]
      : prompt;

    try {
      const hasil = await panggilAI({
        key: apiKey, base: aiBase, fallback: ai.fallback, label: 'ai-suggest followup-text',
        timeoutMs: 20000, fallbackTimeoutMs: 20000,
        body: {
          model: image_url ? 'claude-sonnet-4-6' : 'claude-haiku-4-5-20251001',
          max_tokens: 150,
          messages: [{ role: 'user', content: userContent }],
        },
      });
      if (!hasil) return res.status(500).json({ error: GAGAL_AI });
      return res.status(200).json({ text: teksPertama(hasil.data).trim() });
    } catch(e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // ── ACTION: variasi pesan Follow up CRM (setelah paket sampai) ──
  if (action === 'crm-fu-variasi') {
    const { nama_rule, patokan, produk_nama, jumlah, contoh } = body;
    const n = Math.max(1, Math.min(5, parseInt(jumlah) || 3));
    const hariN = parseInt(hari) || 1;
    const waktu = patokan === 'habis'
      ? `${hariN} hari sebelum perkiraan stok produk customer habis (saatnya menawarkan lanjut order)`
      : `${hariN} hari setelah paket diterima customer`;
    const produkTeks = Array.isArray(produk_nama) && produk_nama.length ? produk_nama.join(', ') : 'produk herbal';
    const contohTeks = Array.isArray(contoh) && contoh.filter(Boolean).length
      ? `\nVariasi yang sudah ada (jangan diulang, buat yang berbeda):\n- ${contoh.filter(Boolean).slice(0, 5).join('\n- ')}`
      : '';
    const prompt = `Kamu CS WhatsApp toko produk herbal. Buat ${n} variasi pesan follow-up untuk customer yang SUDAH membeli dan paketnya SUDAH sampai.

Konteks:
- Nama follow-up: ${nama_rule || '-'}
- Dikirim: ${waktu}
- Produk: ${produkTeks}${contohTeks}

Aturan WAJIB:
- Tiap variasi maksimal 3 kalimat, natural, hangat, tidak memaksa
- Pakai {nama} untuk nama customer dan {produk} untuk nama produk (sistem ganti otomatis)
- Maksimal 1 emoji per variasi
- DILARANG markdown (*bold*, dll), ini WhatsApp
- DILARANG kata: "sistem", "admin", "CS", "tim", "diproses"
- Jangan janji harga, diskon, atau hasil kesehatan tertentu

Tulis hanya variasinya, satu per baris, diawali "- ", tanpa penjelasan.`;
    try {
      const hasil = await panggilAI({
        key: apiKey, base: aiBase, fallback: ai.fallback, label: 'ai-suggest crm-fu-variasi',
        timeoutMs: 25000, fallbackTimeoutMs: 25000,
        body: { model: 'claude-haiku-4-5-20251001', max_tokens: 600, messages: [{ role: 'user', content: prompt }] },
      });
      if (!hasil) return res.status(500).json({ error: GAGAL_AI });
      const variasi = teksPertama(hasil.data).split('\n')
        .map(l => l.replace(/^\s*(?:[-•*]|\d+[.)])\s*/, '').trim())
        .filter(l => l.length > 5)
        .slice(0, n);
      return res.status(200).json({ variasi });
    } catch(e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // ── ACTION: analytics insights ──
  if (action === 'analytics-insights') {
    const { prompt: insightPrompt } = body;
    if (!insightPrompt) return res.status(400).json({ error: 'prompt wajib' });
    try {
      const hasil = await panggilAI({
        key: apiKey, base: aiBase, fallback: ai.fallback, label: 'ai-suggest insights',
        timeoutMs: 20000, fallbackTimeoutMs: 20000,
        body: { model: 'claude-haiku-4-5-20251001', max_tokens: 400, messages: [{ role: 'user', content: insightPrompt }] },
      });
      if (!hasil) return res.status(500).json({ error: GAGAL_AI });
      return res.status(200).json({ text: teksPertama(hasil.data).trim() });
    } catch(e) {
      return res.status(500).json({ error: e.message });
    }
  }

  if (!messages?.length) return res.status(400).json({ error: 'messages wajib' });

  const { convState = {}, customerAlamat = {} } = body || {};

  // ── Detect skenario stuck ongkir ──────────────────────────────
  const fmt = n => `Rp ${Number(n || 0).toLocaleString('id-ID')}`;

  const ongkirState     = convState.ongkir || null;
  const wilayahState    = convState.wilayah || null;
  const proposedWilayah = convState.proposed_wilayah || null;
  const orderPlaced     = convState.order_placed || false;

  console.log(`[ai-suggest] userId=${userId} wilayah=${wilayahState} ongkir=${!!ongkirState} proposed=${proposedWilayah} product=${product?.nama}`);

  let ongkirContext = '';

  if (orderPlaced) {
    // Order sudah selesai — tidak perlu inject apapun, biarkan AI baca konteks normal
  } else if (ongkirState) {
    // Skenario A: ongkir sudah ada di state → inject data total ke system prompt
    const harga = product?.harga || ongkirState.harga || 0;
    const ongkirAsli  = ongkirState.ongkirAsli  || 0;
    const ongkirPromo = ongkirState.ongkirPromo ?? ongkirAsli;
    const feeCOD      = ongkirState.feeCOD      || 0;
    const totalTF     = ongkirState.totalTransfer || (harga + ongkirPromo);
    const totalCOD    = ongkirState.totalCOD     || (harga + ongkirPromo + feeCOD);
    const kurir       = ongkirState.ekspedisi    || 'KURIR';
    const wilayah     = ongkirState.area?.kecamatan
      ? [ongkirState.area.kelurahan, ongkirState.area.kecamatan, ongkirState.area.kota || ongkirState.area.kabupaten].filter(Boolean).join(', ')
      : wilayahState || 'wilayah customer';
    const ongkirDisplay = ongkirAsli !== ongkirPromo
      ? `~${fmt(ongkirAsli)}~ ${fmt(ongkirPromo)}`
      : fmt(ongkirPromo);
    const prodNama = product?.nama || 'Produk';

    ongkirContext = ongkirState.cod_available === false
      ? `\n\nDATA ONGKIR (sudah dihitung sistem, WAJIB tampilkan di saran):
- Wilayah tujuan: ${wilayah}
- Ekspedisi: ${kurir}
- Ongkir: ${ongkirDisplay}
- Transfer: ${prodNama} ${fmt(harga)} + ongkir ${ongkirDisplay} = TOTAL ${fmt(totalTF)}
- Wilayah ini TIDAK BISA COD. Pembayaran hanya Transfer.

DILARANG menawarkan COD, menulis total COD, atau tanya "COD atau Transfer?". Kalau customer minta COD → bilang COD belum tersedia untuk wilayahnya, ajak lanjut Transfer.
Format angka: tanpa desimal, pakai titik ribuan.`
      : `\n\nDATA ONGKIR (sudah dihitung sistem, WAJIB tampilkan di saran):
- Wilayah tujuan: ${wilayah}
- Ekspedisi: ${kurir}
- Ongkir: ${ongkirDisplay}
- Transfer: ${prodNama} ${fmt(harga)} + ongkir ${ongkirDisplay} = TOTAL ${fmt(totalTF)}
- COD: ${prodNama} ${fmt(harga)} + ongkir ${ongkirDisplay} + admin ${fmt(feeCOD)} = TOTAL ${fmt(totalCOD)}

Kalau customer belum pilih metode bayar → tampilkan total keduanya + tanya "Mau COD atau Transfer kak? 😊"
Kalau customer sudah pilih COD → tampilkan total COD + minta data lengkap yang belum ada.
Kalau customer sudah pilih Transfer → tampilkan total Transfer.
Format angka: tanpa desimal, pakai titik ribuan.`;

  } else if (wilayahState && !ongkirState) {
    // Skenario B: wilayah confirmed tapi ongkir belum dihitung → hitung sekarang
    const qty = convState.qty || 1;
    const hasilOngkir = await hitungOngkirByWilayah(wilayahState, product, userId, qty);
    if (hasilOngkir) {
      const fmt = n => `Rp ${Number(n || 0).toLocaleString('id-ID')}`;
      const prodNama = product?.nama || 'Produk';
      ongkirContext = `\n\nDATA ONGKIR (baru dihitung, WAJIB tampilkan di saran):
- Wilayah tujuan: ${wilayahState}
- Ekspedisi: ${hasilOngkir.kurir}
- Ongkir: ${hasilOngkir.ongkirDisplay}
- Transfer: ${prodNama} ${fmt(hasilOngkir.harga)} + ongkir ${hasilOngkir.ongkirDisplay} = TOTAL ${fmt(hasilOngkir.totalTF)}
${hasilOngkir.cod_available
  ? `- COD${hasilOngkir.codKurir && hasilOngkir.codKurir !== hasilOngkir.kurir ? ` (via ${hasilOngkir.codKurir})` : ''}: ${prodNama} ${fmt(hasilOngkir.harga)} + ongkir ${fmt(hasilOngkir.codOngkirPromo)} + admin ${fmt(hasilOngkir.feeCOD)} = TOTAL ${fmt(hasilOngkir.totalCOD)}

Kalau customer belum pilih metode bayar → tampilkan total keduanya + tanya "Mau COD atau Transfer kak? 😊"`
  : `- Wilayah ini TIDAK BISA COD. Pembayaran hanya Transfer.

DILARANG menawarkan COD, menulis total COD, atau tanya "COD atau Transfer?". Kalau customer minta COD → bilang COD belum tersedia untuk wilayahnya, ajak lanjut Transfer.`}
Format angka: tanpa desimal, pakai titik ribuan.`;
    } else {
      ongkirContext = `\n\nSITUASI: Wilayah customer (${wilayahState}) diketahui tapi ongkir gagal dihitung.
JANGAN tebak atau estimasi ongkir. Sarankan balasan: "Sebentar ya kak, aku cek ongkirnya dulu 😊"`;
    }

  } else if (proposedWilayah && !wilayahState) {
    // Skenario C: wilayah belum dikonfirmasi (proposed) dan ongkir belum dihitung
    ongkirContext = `\n\nSITUASI: Wilayah customer (${proposedWilayah}) belum terkonfirmasi dan ongkir belum dihitung.
Saran balasan: minta customer balas ulang dengan kecamatan saja supaya sistem bisa hitung otomatis. Contoh: "Kak boleh ketik ulang kecamatannya saja ya, biar aku bisa cek ongkirnya 😊"`;

  }

  // Bersihkan messages sebelum dikirim ke Claude
  const cleaned = messages
    .map(m => ({
      role: m.role,
      // Hapus semua marker internal dan pesan sistem
      content: (m.content || '')
        .replace(/\[SISTEM[^\]]*\]/g, '')
        .replace(/\[WILAYAH_OK:[^\]]+\]/g, '')
        .replace(/\[CEK_ONGKIR:[^\]]+\]/g, '')
        .replace(/\[NAMA:[^\]]+\]/g, '')
        .replace(/\[KELUHAN:[^\]]+\]/g, '')
        .replace(/\[ALAMAT_OK:[^\]]+\]/g, '')
        .replace(/\[ORDER_CONFIRMED\]/g, '')
        .replace(/\[ORDER_DATA:[^\]]+\]/g, '')
        .replace(/\[ESCALATE\]/g, '')
        .replace(/\[GANTI_KURIR:[^\]]+\]/g, '')
        .trim(),
    }))
    .filter(m => m.content.length > 0)                 // buang pesan kosong setelah dibersihkan
    .filter(m => !m.content.startsWith('[SISTEM'))      // buang sisa injeksi sistem
    .filter(m => !m.content.startsWith('[KTP '))        // buang notif KTP
    .filter(m => !m.content.startsWith('[Gambar '));    // buang notif gambar

  // Pastikan role alternating (Claude API wajib user→assistant→user)
  const alternating = [];
  for (const msg of cleaned) {
    const last = alternating[alternating.length - 1];
    if (last && last.role === msg.role) {
      last.content += '\n' + msg.content; // gabung consecutive same role
    } else {
      alternating.push({ ...msg });
    }
  }

  // Simpan pesan yang akan di-strip ke extraContext (biar tetap terbaca di system prompt)
  let extraContext = '';

  // Strip leading assistant → simpan ke extraContext
  if (alternating.length && alternating[0].role === 'assistant') {
    extraContext += `\n\nPESAN AWAL BOT (sambutan/konteks form):\n"${alternating[0].content}"`;
    alternating.shift();
  }
  // Strip trailing assistant → simpan ke extraContext
  const trailingBot = [];
  while (alternating.length && alternating[alternating.length - 1].role === 'assistant') {
    trailingBot.unshift(alternating.pop());
  }
  if (trailingBot.length) {
    extraContext += `\n\nPESAN TERAKHIR BOT (belum dibalas customer):\n"${trailingBot.map(m => m.content).join('\n')}"`;
  }

  if (!alternating.length) return res.status(400).json({ error: 'Tidak ada pesan customer yang valid' });

  // Build info harga produk (bundling jika ada, satuan jika tidak)
  let produkInfo = '';
  if (product) {
    let bundling = product.harga_bundling || [];
    if (typeof bundling === 'string') try { bundling = JSON.parse(bundling); } catch { bundling = []; }
    if (Array.isArray(bundling) && bundling.length) {
      const bundlingTxt = bundling.map(b => `${b.qty} box = Rp ${Number(b.harga).toLocaleString('id-ID')}${b.prioritas ? ' (PRIORITAS)' : ''}`).join(', ');
      produkInfo = `Produk: ${product.nama} | Paket: ${bundlingTxt} | JANGAN sebut harga satuan`;
    } else {
      produkInfo = `Produk: ${product.nama}, Harga: Rp ${Number(product.harga || 0).toLocaleString('id-ID')}`;
    }
  }

  // Build konteks state conversation biar Haiku tau situasi
  let stateContext = '';
  if (convState) {
    const parts = [];
    if (convState.tahap) parts.push(`Tahap: ${convState.tahap}`);
    if (convState.nama_customer) parts.push(`Nama customer: ${convState.nama_customer}`);
    if (convState.form_alamat) parts.push(`Alamat dari form: ${convState.form_alamat}`);
    if (convState.wilayah) parts.push(`Wilayah: ${convState.wilayah}`);
    if (convState.proposed_wilayah && !convState.wilayah) parts.push(`Wilayah (belum konfirm): ${convState.proposed_wilayah}`);
    if (convState.metode_bayar) parts.push(`Metode bayar: ${convState.metode_bayar}`);
    if (convState.qty) parts.push(`Qty: ${convState.qty}`);
    if (convState.order_placed) parts.push(`Status: ORDER SUDAH DIKIRIM`);
    if (parts.length) stateContext = `\n\nSTATUS PERCAKAPAN:\n${parts.join('\n')}`;
  }

  const sysPrompt = `Kamu CS toko yang membalas pesan WhatsApp customer. Nama kamu "Sari".
Tugas: buat SATU balasan terbaik untuk melanjutkan percakapan ini.
${produkInfo}
Rules:
- Pendek (1-3 kalimat), hangat, natural, tidak formal
- DILARANG markdown (*bold*, _italic_, dll) — ini WhatsApp
- Panggil "Kak", emoji secukupnya
- Jangan ulangi apa yang sudah dibahas
- Baca seluruh konteks percakapan dan buat balasan yang RELEVAN dengan pesan terakhir${stateContext}${extraContext}${ongkirContext}`;

  try {
    // Primary 20 detik → cadangan 20 detik
    const hasil = await panggilAI({
      key: apiKey, base: aiBase, fallback: ai.fallback, label: 'ai-suggest reply',
      timeoutMs: 20000, fallbackTimeoutMs: 20000,
      body: {
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 200,
        system: sysPrompt,
        messages: alternating,
      },
    });
    if (!hasil) return res.status(500).json({ error: GAGAL_AI });
    return res.status(200).json({ reply: teksPertama(hasil.data) });
  } catch(e) {
    return res.status(500).json({ error: e.message });
  }
};

/* ── CUSTOMER RISK DETECTION (dari customer-risk.js) ─────── */
async function handleCustomerRisk(req, res) {
  const VALIDASI_URL = process.env.VALIDASI_SUPABASE_URL;
  const VALIDASI_KEY = process.env.VALIDASI_SUPABASE_KEY;
  const valH = { 'Content-Type': 'application/json', 'apikey': VALIDASI_KEY, 'Authorization': `Bearer ${VALIDASI_KEY}` };
  const valGet = async (path) => {
    const r = await fetch(`${VALIDASI_URL}/rest/v1/${path}`, { headers: valH, signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(await r.text());
    return r.json();
  };
  function normalizeHP(hp) {
    let n = String(hp || '').replace(/\D/g, '');
    if (n.startsWith('0')) n = '62' + n.slice(1);
    if (!n.startsWith('62')) n = '62' + n;
    return n;
  }

  const { wa_number, wilayah } = req.query;
  if (!wa_number) return res.status(400).json({ error: 'wa_number wajib' });

  const hp = normalizeHP(wa_number);
  const result = { hp, rts: null, wilayah: null };

  try {
    const orders = await valGet(`all_orderan?hp=eq.${hp}&select=status_akhir&limit=500`);
    const total = orders.length;
    const retur = orders.filter(r => (r.status_akhir || '').toLowerCase().includes('retur')).length;
    result.rts = {
      total, retur, pernah: retur > 0,
      label: retur === 0 ? 'Tidak pernah RTS' : retur === 1 ? '1x RTS' : `${retur}x RTS`,
      level: retur === 0 ? 'aman' : retur <= 2 ? 'hati' : 'tinggi',
    };
  } catch(e) { console.error('RTS check error:', e.message); }

  if (wilayah) {
    try {
      const parts = wilayah.split(',').map(s => s.trim());
      const namaLabel = parts[0];
      const kodepos = req.query.kodepos || '';

      // Prioritas 1: pakai tabel kodepos_stats (pre-calculated, instan)
      if (kodepos) {
        const stats = await valGet(`kodepos_stats?kodepos=eq.${encodeURIComponent(kodepos)}&limit=1`).catch(() => []);
        if (stats.length) {
          const s = stats[0];
          result.wilayah = {
            nama: namaLabel, total: s.total, retur: s.retur, pct: s.pct,
            label: s.pct === 0 ? 'Aman' : s.pct < 15 ? `Sedang (${s.pct}%)` : `Tinggi (${s.pct}%)`,
            level: s.pct === 0 ? 'aman' : s.pct < 15 ? 'sedang' : 'tinggi',
          };
        } else {
          result.wilayah = { nama: namaLabel, label: 'Data kurang', level: 'unknown', total: 0 };
        }
      } else {
        // Fallback: scan all_orderan (lebih lambat, bisa timeout di DB besar)
        const kecamatan = parts[0];
        const kota = parts[1] || parts[0];
        let orders = await valGet(`all_orderan?kecamatan=ilike.${encodeURIComponent(kecamatan)}&select=status_akhir&limit=500`);
        if (orders.length < 3 && kota !== kecamatan) {
          orders = await valGet(`all_orderan?kabupaten=ilike.${encodeURIComponent(kota)}&select=status_akhir&limit=500`);
        }
        const wTotal = orders.length;
        const wRetur = orders.filter(r => (r.status_akhir || '').toLowerCase().includes('retur')).length;
        if (wTotal >= 3) {
          const pct = Math.round((wRetur / wTotal) * 100);
          result.wilayah = {
            nama: kecamatan, total: wTotal, retur: wRetur, pct,
            label: pct === 0 ? 'Aman' : pct < 15 ? `Sedang (${pct}%)` : `Tinggi (${pct}%)`,
            level: pct === 0 ? 'aman' : pct < 15 ? 'sedang' : 'tinggi',
          };
        } else {
          result.wilayah = { nama: kecamatan, label: 'Data kurang', level: 'unknown', total: wTotal };
        }
      }
    } catch(e) { console.error('Wilayah check error:', e.message); }
  }

  return res.status(200).json(result);
}

/* ── CEK ONGKIR BY KEYWORD (dashboard) ─────────────────────── */
async function handleCekOngkir(req, res) {
  const { wilayah, product_id, user_id } = req.query;
  if (!wilayah || !product_id || !user_id) {
    return res.status(400).json({ error: 'wilayah, product_id, user_id wajib' });
  }

  try {
    const prods = await sbGet(`products?id=eq.${product_id}&limit=1`);
    const product = prods[0];
    if (!product) return res.status(404).json({ error: 'Produk tidak ditemukan' });

    // Hitung ongkir per qty
    let bundling = product.harga_bundling || [];
    if (typeof bundling === 'string') try { bundling = JSON.parse(bundling); } catch { bundling = []; }

    const qtySet = new Set([1]);
    if (Array.isArray(bundling) && bundling.length) {
      bundling.forEach(b => qtySet.add(b.qty));
    } else {
      qtySet.add(2).add(3);
    }
    const qtyList = [...qtySet].sort((a, b) => a - b);

    const results = [];
    // Hitung sekali untuk qty=1 dulu — ambil kurir & ongkir dasar
    const base = await hitungOngkirByWilayah(wilayah, product, user_id, 1);
    if (!base) return res.status(200).json({ ok: false, error: 'Wilayah tidak ditemukan atau ongkir tidak tersedia', results: [] });

    for (const qty of qtyList) {
      const hasil = await hitungOngkirByWilayah(wilayah, product, user_id, qty);
      if (hasil) {
        const paket = Array.isArray(bundling) && bundling.find(b => b.qty === qty);
        results.push({
          qty,
          label: paket ? `${qty} box (paket)` : `${qty} box`,
          harga: hasil.harga,
          kurir: hasil.kurir,
          ongkirAsli: hasil.ongkirAsli,
          ongkirPromo: hasil.ongkirPromo,
          feeCOD: hasil.feeCOD,
          totalTF: hasil.totalTF,
          totalCOD: hasil.totalCOD,
          cod_available: hasil.cod_available,
          codKurir: hasil.codKurir,
          codOngkirPromo: hasil.codOngkirPromo,
        });
      }
    }

    return res.status(200).json({ ok: true, wilayah, kurir: base.kurir, cod_available: base.cod_available, codKurir: base.codKurir, results });
  } catch (e) {
    console.error('[cek-ongkir] Error:', e.message);
    return res.status(500).json({ error: e.message });
  }
}
