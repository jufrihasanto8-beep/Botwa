/**
 * /api/gmail — handles semua Gmail integration
 *
 * Routing:
 *   GET  ?action=url&user_id=xxx&product_id=yyy  → generate Google OAuth URL (per produk)
 *   GET  ?action=status&product_id=yyy           → cek status koneksi Gmail produk
 *   GET  ?action=disconnect&product_id=yyy       → putus koneksi Gmail produk
 *   GET  ?code=xxx&state=xxx                     → OAuth callback dari Google
 *   POST header x-cron-secret                   → gmail poller (cron tiap 5 menit)
 *   POST body { form_token, ... }               → form lead dari orderonline.id / n8n
 */

const SUPABASE_URL         = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const GOOGLE_CLIENT_ID     = process.env.GOOGLE_CLIENT_ID;
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const BAILEYS_URL          = process.env.BAILEYS_URL;
const WEBHOOK_SECRET       = process.env.WEBHOOK_SECRET;
const CRON_SECRET          = process.env.CRON_SECRET;
const ANTHROPIC_KEY        = process.env.ANTHROPIC_KEY;
const APP_URL              = 'https://csadsy.vercel.app';
const REDIRECT_URI         = `${APP_URL}/api/gmail`;

const SCOPE = [
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/userinfo.email',
].join(' ');

const { siapkanWilayah, tambahanGreeting } = require('./_lib/wilayah-matcher');
const { resolveAI } = require('./_lib/ai');
const { MENGANTAR_ORIGIN_ID } = require('./_lib/wilayah');

// ── Supabase helpers ──────────────────────────────────────
const sbH = {
  'Content-Type': 'application/json',
  'apikey': SUPABASE_SERVICE_KEY,
  'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
  'Prefer': 'return=representation',
};
async function sbGet(table, query = '') {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}${query}`, { headers: sbH });
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}
async function sbPost(table, body) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}`, {
    method: 'POST', headers: sbH, body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}
async function sbPatch(table, query, body) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${table}${query}`, {
    method: 'PATCH',
    headers: { ...sbH, 'Prefer': 'return=minimal' },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(await r.text());
}

// ── Normalisasi nomor WA ──────────────────────────────────
function normalizeWA(hp) {
  let n = (hp || '').replace(/\D/g, '');
  if (n.startsWith('0')) n = '62' + n.slice(1);
  if (n.startsWith('8')) n = '62' + n;
  if (!n.startsWith('62')) n = '62' + n;
  return n;
}

// ── Google OAuth helpers ──────────────────────────────────
async function getAccessToken(refreshToken) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      refresh_token: refreshToken,
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      grant_type: 'refresh_token',
    }),
  });
  const d = await r.json();
  if (d.error) throw new Error(`Token error: ${d.error} — ${d.error_description}`);
  return d.access_token;
}

// ── Gmail API helpers ─────────────────────────────────────
async function searchEmails(accessToken, lastChecked) {
  // Filter: hanya email setelah gmail_last_checked (atau hari ini kalau baru connect)
  const afterDate = lastChecked
    ? new Date(lastChecked).toISOString().slice(0, 10).replace(/-/g, '/')
    : new Date().toISOString().slice(0, 10).replace(/-/g, '/');
  const q = encodeURIComponent(`(from:support@orderonline.id OR from:sufiruhana14@gmail.com) is:unread in:anywhere after:${afterDate}`);
  const r = await fetch(
    `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${q}&maxResults=10`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  const d = await r.json();
  return d.messages || [];
}
async function getEmail(accessToken, id) {
  const r = await fetch(
    `https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=full`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  return r.json();
}
async function markAsRead(accessToken, id) {
  await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}/modify`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ removeLabelIds: ['UNREAD'] }),
  });
}
function decodeBase64(data) {
  if (!data) return '';
  return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf-8');
}
function extractBody(payload) {
  if (!payload) return '';
  if (payload.body?.data) return decodeBase64(payload.body.data);
  if (payload.parts) {
    const html = payload.parts.find(p => p.mimeType === 'text/html');
    if (html?.body?.data) return decodeBase64(html.body.data);
    const txt = payload.parts.find(p => p.mimeType === 'text/plain');
    if (txt?.body?.data) return decodeBase64(txt.body.data);
    for (const p of payload.parts) { const b = extractBody(p); if (b) return b; }
  }
  return '';
}
function parseOrderEmail(body) {
  // Helper: extract value dari <td>Label</td> ... <td>Value</td> (table format OrderAdsy)
  function extractTdValue(label) {
    const re = new RegExp(`<td[^>]*>\\s*${label}\\s*</td>\\s*<td[^>]*>\\s*(?:<strong>)?\\s*([^<\\n]+)`, 'i');
    return re.exec(body);
  }

  const namaMatch   = extractTdValue('Nama')
                   || body.match(/Nama[^:]*:\s*<\/?(b|strong|td)[^>]*>\s*([^<\n]+)/i)
                   || body.match(/Nama[^:]*:\s*([^\n<]+)/i);

  // HP: tangkap semua variasi label (No. Telepon, Telepon, HP, WA, WhatsApp, Phone, Handphone, Nomor)
  const hpMatch     = extractTdValue('No\\.?\\s*WhatsApp')
                   || body.match(/(?:No\.?\s*)?(?:Telepon|HP|WA|WhatsApp|Phone|Handphone|Nomor\s*(?:WA|HP|Telepon)?)[^:]*:\s*<\/?(b|strong|td)[^>]*>\s*([+\d][\d\s\-()]{7,})/i)
                   || body.match(/(?:No\.?\s*)?(?:Telepon|HP|WA|WhatsApp|Phone|Handphone|Nomor\s*(?:WA|HP|Telepon)?)[^:]*:\s*([+\d][\d\s\-()]{7,})/i)
                   // fallback: cari pola nomor Indonesia di mana saja (08xx/628xx/+628xx, min 10 digit)
                   || body.match(/(?<!\d)((?:\+?62|0)[8]\d{8,11})(?!\d)/);

  const alamatMatch = extractTdValue('Alamat')
                   || body.match(/Alamat[^:]*:\s*<\/?(b|strong|td)[^>]*>\s*([^<\n]+)/i)
                   || body.match(/Alamat[^:]*:\s*([^\n<]+)/i);

  // Produk: handle format <td><strong>Nama Produk</strong> Rp0</td> (OrderAdsy)
  const produkTdMatch = body.match(/<td[^>]*>Produk\s*<\/td>\s*<td[^>]*>\s*(?:<strong>)?\s*([^<]+)/i);
  const produkMatch = produkTdMatch
                   || body.match(/<td[^>]*>\s*([A-Za-z][^<]{3,80}?)\s*<\/td>\s*(?:<[^>]+>)*\s*Rp/i)
                   || body.match(/([A-Za-z][^\n<]{3,60}?)\s+Rp[\d.,]+/i);

  // Order ID: support UUID (OrderAdsy) dan numeric (OrderOnline)
  const orderIdMatch = body.match(/Order\s*ID[^<]*<\/td>\s*<td[^>]*>\s*([a-f0-9-]{36}|[a-f0-9]{32,}|\d+)/i)
                    || body.match(/Order\s*ID[^:]*:\s*([a-f0-9-]{36}|[a-f0-9]{32,}|\d+)/i);

  const hp = (hpMatch?.[hpMatch.length - 1] || '').replace(/[\s\-()]/g, '').trim();

  // Bersihkan produk dari suffix "Rp0" / harga
  let rawProduk = (produkMatch?.[1] || '').trim();
  rawProduk = rawProduk.replace(/\s*Rp[\d.,]*\s*$/, '').trim();

  // Validasi: buang alamat kalau isinya cuma tanggal/waktu (regex greedy ambil field salah)
  const DATE_PATTERN = /^\d{1,2}[-/]\d{1,2}[-/]\d{2,4}(\s+\d{1,2}:\d{2})?$/;
  const rawAlamat = (alamatMatch?.[alamatMatch.length - 1] || '').replace(/,\s*-\s*/g, ', ').trim();
  const alamat    = DATE_PATTERN.test(rawAlamat) ? '' : rawAlamat;

  return {
    nama:    (namaMatch?.[namaMatch.length - 1]   || '').trim(),
    hp,
    alamat,
    produk:  rawProduk,
    orderId: (orderIdMatch?.[1]                   || '').trim(),
  };
}

// ── Parse alamat dari string → JSONB + cek kelengkapan ───
function parseAlamat(raw) {
  if (!raw) return { jsonb: null, lengkap: false };

  // Coba parse format prose dengan keyword embedded
  // Contoh: "Dusun X desa Y kecamatan Z kabupaten A provinsi B"
  const kecamatanMatch = raw.match(/\bkecamatan\s+(.+?)(?=\s+(?:kabupaten|kota|provinsi)|,|$)/i);
  const kabupatenMatch = raw.match(/\b(?:kabupaten|kota)\s+(.+?)(?=\s+provinsi|,|$)/i);
  const provinsiMatch  = raw.match(/\bprovinsi\s+(\w+(?:\s+\w+)?)/i); // maks 2 kata (semua nama provinsi RI ≤ 2 kata)
  const desaMatch      = raw.match(/\b(?:desa|kelurahan|kel\.?)\s+(.+?)(?=\s+(?:kecamatan|kabupaten|provinsi)|,|$)/i);

  if (kecamatanMatch || kabupatenMatch || provinsiMatch) {
    const kecamatan = kecamatanMatch?.[1]?.trim() || '';
    const kabupaten = kabupatenMatch?.[1]?.trim() || '';
    const provinsi  = provinsiMatch?.[1]?.trim() || '';
    const kelurahan = desaMatch?.[1]?.trim() || '';

    // Jalan = teks sebelum keyword admin pertama (desa/kelurahan/kecamatan/kabupaten/provinsi)
    const firstKeywordIdx = raw.search(/\b(?:desa|kelurahan|kel\.?|kecamatan|kabupaten|kota|provinsi)\b/i);
    let jalan = firstKeywordIdx > 0 ? raw.slice(0, firstKeywordIdx).trim().replace(/,+$/, '') : '';

    // Teks setelah provinsi (landmark/patokan) → tambahkan ke jalan
    if (provinsiMatch) {
      const afterIdx = raw.toLowerCase().indexOf(provinsiMatch[0].toLowerCase()) + provinsiMatch[0].length;
      const afterProv = raw.slice(afterIdx).replace(/^[\s,]+/, '').trim();
      if (afterProv) jalan = jalan ? `${jalan}, ${afterProv}` : afterProv;
    }

    if (!jalan) jalan = raw; // fallback kalau tidak ada teks sebelum keyword

    const jsonb = { jalan, kelurahan, kecamatan, kabupaten, provinsi };
    const lengkap = !!(jalan && kabupaten && jalan.length > 3 && kabupaten.length > 2);
    return { jsonb, lengkap };
  }

  // Fallback: split by comma (format: "jalan, kecamatan, kabupaten, provinsi")
  const parts = raw.split(',').map(p => p.trim()).filter(p => p && p !== '-');

  let jalan = '', kecamatan = '', kabupaten = '', provinsi = '';

  if (parts.length >= 4) {
    [jalan, kecamatan, kabupaten, provinsi] = parts;
  } else if (parts.length === 3) {
    [jalan, kabupaten, provinsi] = parts;
  } else if (parts.length === 2) {
    [jalan, kabupaten] = parts;
  } else {
    jalan = parts[0] || raw;
  }

  const jsonb = { jalan, kecamatan, kabupaten, provinsi };

  // Alamat dianggap lengkap kalau minimal ada jalan + kabupaten
  const lengkap = !!(jalan && kabupaten && jalan.length > 3 && kabupaten.length > 2);

  return { jsonb, lengkap };
}

// ── Render template dengan variabel ──────────────────────
function renderTemplate(template, { nama, produk, alamat, hp }) {
  const namaSapa = nama ? nama.split(' ')[0] : 'kak';
  return template
    .replace(/\{nama\}/gi,   namaSapa)
    .replace(/\{produk\}/gi, produk  || '')
    .replace(/\{alamat\}/gi, alamat  || '')
    .replace(/\{wa\}/gi,     hp      || '')
    .trim();
}

// ── Generate greeting AI fleksibel ───────────────────────
async function generateAIGreeting({ nama, produk, alamat, hp, csNama, keluhan, statusWilayah = null }) {
  if (!ANTHROPIC_KEY) return null;

  const namaKak = nama ? nama.split(' ')[0] : null;
  const hasAlamat = !!(alamat && alamat.trim().length > 5);

  let dataInfo = '';
  if (namaKak) dataInfo += `\n- Nama customer: ${nama}`;
  if (hp) dataInfo += `\n- No WA: ${hp}`;
  if (hasAlamat) dataInfo += `\n- Alamat: ${alamat}`;
  if (keluhan) dataInfo += `\n- Keluhan/catatan dari form: ${keluhan}`;

  // statusWilayah dari pencocok alamat: TERKUNCI (total ditempel di bawah) / SARAN (pertanyaan kecamatan ditempel di bawah)
  const tujuan = statusWilayah === 'TERKUNCI'
    ? `Alamat customer sudah jelas dan ongkirnya sudah dihitung sistem. Sistem akan menempelkan rincian total di bawah pesanmu. Kamu cukup: sapa, ucapkan terima kasih atas pesanannya, dan bilang singkat bahwa totalnya kami tuliskan di bawah. JANGAN tanya alamat, JANGAN minta konfirmasi alamat, JANGAN tanya mau pesan berapa, JANGAN tulis angka atau harga apa pun.`
    : statusWilayah === 'SARAN'
    ? `Sistem akan menempelkan pertanyaan konfirmasi kecamatan di bawah pesanmu. Kamu cukup: sapa dan ucapkan terima kasih atas pesanannya. JANGAN tanya alamat dan JANGAN konfirmasi alamat sendiri.`
    : hasAlamat
    ? `Customer sudah kasih data lengkap. Kamu perlu: konfirmasi datanya benar atau tidak, dan tanya mau pesan berapa banyak.`
    : `Customer belum kasih alamat. Kamu perlu: tanya alamat lengkap pengiriman dan mau pesan berapa banyak.`;

  const prompt = `Kamu ${csNama || 'Sari'}, CS WhatsApp. Customer baru order ${produk || 'produk'} lewat form online.

Data yang masuk:${dataInfo || '\n- Cuma nomor WA, belum ada nama/alamat'}
${keluhan ? `\nCustomer juga bilang: "${keluhan}"` : ''}

${tujuan}

Tulis 1 pesan WA. Bebas gayanya — yang penting natural kayak orang beneran chat, bukan robot. Jangan sebut harga/total. Max 1 emoji. WAJIB pakai bahasa sederhana yang dipahami semua orang termasuk orang tua — DILARANG pakai istilah gaul/slang Inggris (btw, qty, fyi, dll). Langsung tulis pesannya.`;

  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 300,
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    const data = await res.json();
    const text = data.content?.[0]?.text?.trim();
    if (text && text.length > 20) {
      console.log(`[gmail] AI greeting generated (${text.length} chars)`);
      return text;
    }
    return null;
  } catch(e) {
    console.error('[gmail] AI greeting error:', e.message);
    return null;
  }
}

// ── Proses satu order lead (shared oleh poller & form-lead) ──
// overrideProduct: objek produk dari DB (kalau sudah diketahui, misal dari cron per-produk)
//                  null → akan cari sendiri berdasarkan nama produk di email
// ── Cek alamat form + hitung ongkir selama jeda greeting (pencocok DB + AI aturan aman) ──
async function siapkanWilayahLead(userId, prod, alamat) {
  if (!prod?.id) return null;
  const [prodRows, userRows] = await Promise.all([
    sbGet('products', `?id=eq.${prod.id}&select=*&limit=1`).catch(() => []),
    sbGet('users', `?id=eq.${userId}&select=anthropic_key,mengantar_area_id&limit=1`).catch(() => []),
  ]);
  const product = prodRows[0];
  if (!product) return null;
  const ai = resolveAI(product, userRows[0]?.anthropic_key || null);
  const siap = await siapkanWilayah(alamat, {
    product, qty: 1,
    userMngAreaId: userRows[0]?.mengantar_area_id || MENGANTAR_ORIGIN_ID,
    aiKey: ai.key, aiBase: ai.base, aiFallback: ai.fallback,
  });
  return siap ? { ...siap, product } : null;
}

async function processLead(userId, { nama, hp, alamat, produk, keluhan, orderId }, overrideProduct = null, opts = {}) {
  const waNumber = normalizeWA(hp);

  // Parse alamat
  const { jsonb: alamatJsonb, lengkap: alamatLengkap } = parseAlamat(alamat);

  // ── Cek apakah customer sudah ada ───────────────────────
  const existing    = await sbGet('customers', `?user_id=eq.${userId}&wa_number=eq.${waNumber}&limit=1`);
  const isNewCustomer = existing.length === 0;
  let customerId;

  if (existing.length) {
    customerId = existing[0].id;
    const patch = {};
    if (nama && !existing[0].nama) patch.nama = nama;
    if (alamatJsonb && !existing[0].alamat?.kabupaten) patch.alamat = alamatJsonb;
    if (Object.keys(patch).length) await sbPatch('customers', `?id=eq.${customerId}`, patch);
  } else {
    const c = await sbPost('customers', {
      user_id: userId, wa_number: waNumber,
      nama: nama || null, alamat: alamatJsonb || null,
    });
    customerId = c[0]?.id;
  }

  // ── Tentukan produk yang dipakai ────────────────────────
  let matchedProd = overrideProduct;
  if (!matchedProd) {
    // Fallback: cari berdasarkan nama produk di email (untuk form_lead)
    const prodRows = await sbGet('products',
      `?user_id=eq.${userId}&aktif=eq.true&order=created_at.asc&select=id,nama,wa_session_id,template_form_lead,persona_cs_nama`
    ).catch(() => []);
    if (produk && prodRows.length) {
      const produkLower = produk.toLowerCase();
      matchedProd = prodRows.find(p => p.nama && p.nama.toLowerCase().includes(produkLower))
                 || prodRows.find(p => produkLower.includes(p.nama?.toLowerCase()));
    }
    if (!matchedProd) matchedProd = prodRows[0] || null;
  }

  const waSession = matchedProd?.wa_session_id || userId;
  console.log('[gmail] waSession:', waSession, '| produk email:', produk, '| matched:', matchedProd?.nama || 'none');

  // ── Upsert conversation (filter per product_id) ─────────
  const prodFilter = matchedProd?.id ? `&product_id=eq.${matchedProd.id}` : '';
  const existingConv = customerId ? await sbGet('conversations',
    `?user_id=eq.${userId}&customer_id=eq.${customerId}${prodFilter}&order=created_at.desc&limit=1`
  ) : [];

  let convId;
  const isNewConversation = existingConv.length === 0;
  const convState = {
    tahap: (isNewCustomer || isNewConversation) ? 'awal' : existingConv[0]?.state?.tahap || 'awal',
    is_form_lead: true,
    form_produk: produk || null,
    form_alamat: alamat || null,
    form_keluhan: keluhan || null,
    // Order ID lead di order ADSY (dari email form). Dipakai buat nyocokin closing → order ADSY.
    ...(orderId ? { form_order_id: String(orderId).trim() } : {}),
    alamat_lengkap: alamatLengkap,
    followed_up: false,
    order_placed: existingConv[0]?.state?.order_placed || false,
  };

  if (existingConv.length) {
    convId = existingConv[0].id;
    if (existingConv[0].sumber === 'inbound') {
      console.log(`[form-lead] conv ${convId} (${waNumber}) inbound → form: chat masuk duluan sebelum lead form`);
    }
    await sbPatch('conversations', `?id=eq.${convId}`, {
      // Email form = sumber pasti. Chat yang masuk duluan (label inbound) ikut jadi form.
      // CTWA tetap CTWA karena datang dari iklan.
      ...(existingConv[0].sumber === 'ctwa' ? {} : { sumber: 'form' }),
      state: { ...existingConv[0].state, ...convState },
    });
  } else {
    const c = await sbPost('conversations', {
      user_id: userId, customer_id: customerId || null,
      product_id: matchedProd?.id || null,
      sumber: 'form', status: 'baru', prioritas: 'high',
      state: convState,
    });
    convId = c[0]?.id;
  }

  // ── Customer lama + conversation lama untuk produk ini → update data saja ─
  if (!isNewCustomer && !isNewConversation) {
    return { waNumber, convId, ok: true, skipped: true, reason: 'customer lama, data diperbarui' };
  }

  // ── Customer baru ATAU produk baru → simpan greeting pending (jeda 3 menit) ───
  // Tidak langsung kirim WA — tunggu dulu, kalau customer redirect & chat duluan
  // maka greeting tidak perlu dikirim. Cron followup akan kirim setelah delay.
  const csNama = matchedProd?.persona_cs_nama || null;

  // ── Pakai jeda greeting untuk cek alamat & hitung ongkir ──
  // Gagal / lewat batas waktu / fungsi SQL belum dipasang → greeting biasa, bot cek alamat saat customer balas.
  let siap = null;
  let tambahan = null;
  if (convId && alamat && alamat.trim().length > 8 && opts.bolehCekAlamat !== false) {
    siap = await Promise.race([
      siapkanWilayahLead(userId, matchedProd, alamat),
      new Promise(r => setTimeout(() => r(null), 25000)),
    ]).catch(e => { console.error('[gmail] cek alamat error:', e.message); return null; });
    if (siap?.stateUpdate) {
      const update = { ...siap.stateUpdate, ...(siap.ongkir ? { ongkir_dari_form: true } : {}) };
      const fresh = await sbGet('conversations', `?id=eq.${convId}&select=state&limit=1`).catch(() => []);
      await sbPatch('conversations', `?id=eq.${convId}`, { state: { ...(fresh[0]?.state || convState), ...update } })
        .catch(e => console.error('[gmail] simpan hasil cek alamat gagal:', e.message));
      Object.assign(convState, update);
      tambahan = tambahanGreeting(siap, siap.product);
      console.log(`[gmail] cek alamat lead ${waNumber}: ${siap.hasil.status} (${siap.hasil.sumber})${siap.ongkir ? ' + ongkir' : ''}${tambahan ? ' → greeting ditambah' : ''}`);
    }
  }
  const statusWilayah = tambahan ? siap.hasil.status : null;

  // AI greeting fleksibel — fallback ke template/default kalau AI gagal
  let pesan = await generateAIGreeting({
    nama, produk: produk || matchedProd?.nama, alamat, hp, csNama, keluhan, statusWilayah,
  });

  if (!pesan) {
    // Fallback: template dari settings atau default
    const tmpl = matchedProd?.template_form_lead || null;
    const namaSapa  = nama ? nama.split(' ')[0] : 'kak';
    const produkTxt = produk ? ` untuk *${produk}*` : '';
    pesan = tmpl
      ? renderTemplate(tmpl, { nama, produk, alamat, hp })
      : `Halo *${namaSapa}* 👋\n\nTerima kasih sudah melakukan pemesanan${produkTxt}! 🙏\n\nKami sedang memproses pesanan kakak. Boleh kami konfirmasi dulu beberapa detailnya?`;
    console.log('[gmail] AI greeting gagal, pakai fallback template/default');
  }
  if (tambahan) pesan = `${pesan}\n\n${tambahan}`;

  // POST ke VPS /schedule-greeting — timer 3 menit di VPS memory (Opsi D)
  // Kalau customer chat duluan, VPS cancel timer otomatis
  if (convId && BAILEYS_URL) {
    try {
      const greetRes = await fetch(`${BAILEYS_URL}/schedule-greeting`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          secret: WEBHOOK_SECRET,
          session_id: waSession,
          wa_number: waNumber,
          message: pesan,
          conv_id: convId,
        }),
        signal: AbortSignal.timeout(10000),
      });
      const greetData = await greetRes.json().catch(() => ({}));
      console.log(`[gmail] Greeting scheduled via VPS for ${waNumber} — ${JSON.stringify(greetData)}`);
    } catch (e) {
      console.error(`[gmail] VPS schedule-greeting gagal: ${e.message} — fallback simpan ke Supabase`);
      // Fallback: simpan ke Supabase state agar cron followup bisa kirim
      await sbPatch('conversations', `?id=eq.${convId}`, {
        state: {
          ...convState,
          pending_greeting: {
            message: pesan,
            wa_session: waSession,
            wa_number: waNumber,
            created_at: new Date().toISOString(),
          },
        },
      }).catch(e2 => console.error('[gmail] Fallback pending_greeting juga gagal:', e2.message));
    }
  }

  return { waNumber, convId, ok: true, pending: true, reason: 'greeting dijeda 3 menit via VPS timer' };
}

// ═══════════════════════════════════════════════════════════
// MAIN HANDLER
// ═══════════════════════════════════════════════════════════
module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-cron-secret');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const { action, user_id, product_id, code, state, error } = req.query;

  // ──────────────────────────────────────────────────────
  // GET: OAuth & Status routes
  // ──────────────────────────────────────────────────────
  if (req.method === 'GET') {

    // Generate OAuth URL — state = "userId::productId"
    if (action === 'url') {
      if (!user_id || !product_id) return res.status(400).json({ error: 'user_id dan product_id wajib' });
      const oauthState = `${user_id}::${product_id}`;
      const params = new URLSearchParams({
        client_id: GOOGLE_CLIENT_ID, redirect_uri: REDIRECT_URI,
        response_type: 'code', scope: SCOPE,
        access_type: 'offline', prompt: 'consent', state: oauthState,
      });
      return res.json({ url: `https://accounts.google.com/o/oauth2/v2/auth?${params}` });
    }

    // Cek status — per produk
    if (action === 'status') {
      if (!product_id) return res.status(400).json({ error: 'product_id wajib' });
      const rows = await sbGet('products', `?id=eq.${product_id}&select=gmail_email,gmail_last_checked&limit=1`);
      const row  = rows[0] || {};
      return res.json({ connected: !!row.gmail_email, gmail_email: row.gmail_email || null,
                        gmail_last_checked: row.gmail_last_checked || null });
    }

    // Disconnect — per produk
    if (action === 'disconnect') {
      if (!product_id) return res.status(400).json({ error: 'product_id wajib' });
      await sbPatch('products', `?id=eq.${product_id}`,
        { gmail_email: null, gmail_refresh_token: null, gmail_last_checked: null });
      return res.json({ ok: true });
    }

    // OAuth callback dari Google — state = "userId::productId"
    if (error) return res.redirect(`${APP_URL}/settings.html?gmail=cancelled`);

    if (code && state) {
      try {
        const [stateUserId, stateProductId] = state.split('::');
        if (!stateUserId || !stateProductId) throw new Error('state tidak valid');

        const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            code, client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET,
            redirect_uri: REDIRECT_URI, grant_type: 'authorization_code',
          }),
        });
        const tokens = await tokenRes.json();
        if (tokens.error) return res.redirect(`${APP_URL}/settings.html?gmail=error&reason=${tokens.error}`);

        const uiRes  = await fetch('https://www.googleapis.com/oauth2/v2/userinfo',
          { headers: { Authorization: `Bearer ${tokens.access_token}` } });
        const uiData = await uiRes.json();

        // Simpan ke products table (per produk)
        await sbPatch('products', `?id=eq.${stateProductId}&user_id=eq.${stateUserId}`, {
          gmail_email: uiData.email || null,
          gmail_refresh_token: tokens.refresh_token,
          gmail_last_checked: new Date().toISOString(),
        });

        return res.redirect(`${APP_URL}/settings.html?gmail=success&email=${encodeURIComponent(uiData.email || '')}`);
      } catch(e) {
        console.error('OAuth callback error:', e);
        return res.redirect(`${APP_URL}/settings.html?gmail=error&reason=server`);
      }
    }

    return res.status(400).json({ error: 'Invalid GET request' });
  }

  // ──────────────────────────────────────────────────────
  // POST: Cron poller atau Form Lead
  // ──────────────────────────────────────────────────────
  if (req.method === 'POST') {
    const cronSecret = req.headers['x-cron-secret'];
    const body       = req.body || {};

    // ── Gmail Poller (cron) — loop per produk ─────────────
    if (cronSecret === CRON_SECRET || cronSecret === WEBHOOK_SECRET) {
      const start   = Date.now();
      const results = [];

      // Ambil semua produk yang sudah hubungkan Gmail
      const products = await sbGet('products',
        `?gmail_refresh_token=not.is.null&aktif=eq.true&select=id,nama,user_id,gmail_email,gmail_refresh_token,gmail_last_checked,wa_session_id,template_form_lead,persona_cs_nama`
      );

      if (!products.length) return res.json({ ok: true, message: 'Tidak ada Gmail terhubung di produk manapun' });

      for (const product of products) {
        const log = { product_id: product.id, produk: product.nama, user_id: product.user_id, gmail: product.gmail_email, processed: 0, errors: [] };
        try {
          const token    = await getAccessToken(product.gmail_refresh_token);
          const messages = await searchEmails(token, product.gmail_last_checked);
          log.emails_found = messages.length;

          for (const msg of messages) {
            try {
              const email     = await getEmail(token, msg.id);
              const emailBody = extractBody(email.payload);
              if (!emailBody) { await markAsRead(token, msg.id); continue; }

              const orderData = parseOrderEmail(emailBody);
              if (!orderData.hp) {
                console.warn('[gmail] HP tidak ditemukan di email', msg.id, '— snippet:', emailBody.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 300));
                await markAsRead(token, msg.id);
                continue;
              }

              // Kirim produk langsung — tidak perlu match nama lagi
              // Cek alamat + ongkir makan waktu; kalau batch sudah lama, sisanya dicek saat customer balas
              const leadResult = await processLead(product.user_id, orderData, product, { bolehCekAlamat: Date.now() - start < 30000 });
              await markAsRead(token, msg.id);
              log.processed++;
              if (!log.details) log.details = [];
              log.details.push({
                hp: orderData.hp,
                nama: orderData.nama,
                wa_sent: leadResult.ok && !leadResult.skipped,
                skipped: leadResult.skipped || false,
                skip_reason: leadResult.reason || null,
                not_registered: leadResult.not_registered || false,
                send_error: leadResult.send_error || null,
                conv_saved: leadResult.conv_saved || false,
                conv_error: leadResult.conv_error || null,
              });
            } catch(e) {
              log.errors.push({ msg_id: msg.id, error: e.message });
              try { await markAsRead(token, msg.id); } catch(_) {}
            }
          }
          // Update gmail_last_checked di products table
          await sbPatch('products', `?id=eq.${product.id}`, { gmail_last_checked: new Date().toISOString() });
        } catch(e) { log.errors.push({ error: e.message }); }
        results.push(log);
      }
      return res.json({ ok: true, duration_ms: Date.now() - start, results });
    }

    // ── Form Lead (dari OrderAdsy / n8n / manual) ──────────────
    const { form_token, nama, hp, alamat, produk, keluhan, order_id } = body;
    if (form_token) {
      // Catat setiap kiriman token (termasuk yang ditolak), supaya kalau ada chat form
      // yang ketandai inbound bisa dicek: token-nya datang atau tidak.
      const tokenKode = String(form_token).slice(0, 4) + '…';
      const hpLog = hp ? normalizeWA(hp) : '-';
      console.log(`[form-lead] token masuk ${tokenKode} hp=${hpLog} produk=${produk || '-'} order_id=${order_id || '-'}`);
      if (!hp) {
        console.warn(`[form-lead] ditolak: hp kosong (token ${tokenKode}, produk=${produk || '-'})`);
        return res.status(400).json({ error: 'hp wajib diisi' });
      }

      // Cek form_token di products dulu (per produk), fallback ke users (per user, legacy)
      const prods = await sbGet('products', `?form_token=eq.${form_token}&aktif=eq.true&select=id,nama,user_id,wa_session_id,template_form_lead,persona_cs_nama&limit=1`).catch(() => []);
      if (prods.length) {
        const prod = prods[0];
        const result = await processLead(prod.user_id, { nama, hp, alamat, produk: produk || prod.nama, keluhan, orderId: order_id }, prod);
        return res.status(200).json({ ok: true, ...result });
      }

      // Fallback: cek di users table (legacy)
      const users = await sbGet('users', `?form_token=eq.${form_token}&select=id&limit=1`);
      if (!users.length) {
        // Token produk nonaktif juga jatuh ke sini
        console.warn(`[form-lead] ditolak: form_token tidak valid / produk nonaktif (token ${tokenKode}, hp=${hpLog}, produk=${produk || '-'})`);
        return res.status(401).json({ error: 'form_token tidak valid' });
      }
      const result = await processLead(users[0].id, { nama, hp, alamat, produk, keluhan, orderId: order_id });
      return res.status(200).json({ ok: true, ...result });
    }

    return res.status(400).json({ error: 'Invalid POST request' });
  }

  return res.status(405).json({ error: 'Method not allowed' });
};
