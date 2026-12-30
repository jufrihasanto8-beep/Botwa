/* ── HerbalCare · Supabase + Shared Utilities ── */

/* ── SPA Router: swap .main-content tanpa reload sidebar ── */
const Router = {
  async go(href) {
    const mainEl = document.querySelector('.main-content');
    // Fallback ke full reload kalau tidak ada main-content (misal dashboard)
    if (!mainEl) { window.location.href = href; return; }

    // Fade out konten
    mainEl.style.transition = 'opacity .1s ease';
    mainEl.style.opacity = '0';

    try {
      const res  = await fetch(href);
      const text = await res.text();
      const doc  = new DOMParser().parseFromString(text, 'text/html');
      const newMain = doc.querySelector('.main-content');

      // Kalau halaman tujuan tidak pakai .main-content, full reload
      if (!newMain) { window.location.href = href; return; }

      // Ambil scripts sebelum dihapus dari DOM
      const scripts = [...newMain.querySelectorAll('script')].map(s => s.textContent);
      newMain.querySelectorAll('script').forEach(s => s.remove());

      // Inject style dari halaman baru (hapus style halaman sebelumnya dulu)
      document.querySelectorAll('style[data-page-style]').forEach(s => s.remove());
      doc.querySelectorAll('head style').forEach(s => {
        const el = document.createElement('style');
        el.setAttribute('data-page-style', '1');
        el.textContent = s.textContent;
        document.head.appendChild(el);
      });

      // Swap konten
      mainEl.innerHTML = newMain.innerHTML;
      requestAnimationFrame(() => { mainEl.style.opacity = '1'; });

      // Update title & URL
      const t = doc.querySelector('title');
      if (t) document.title = t.textContent;
      history.pushState({}, '', href);

      // Update active state sidebar
      document.querySelectorAll('.s-btn').forEach(a => {
        a.classList.toggle('active', a.getAttribute('href') === href);
      });

      // Jalankan scripts halaman baru (skip baris sidebar/auth yang sudah ada)
      scripts.forEach(code => {
        const filtered = code.split('\n').filter(line =>
          !line.includes('Auth.guard()') &&
          !line.includes('Auth.requireLogin()') &&
          !line.includes('sidebar-container') &&
          !line.includes('renderSidebar(')
        ).join('\n');
        try {
          const el = document.createElement('script');
          el.textContent = filtered;
          document.body.appendChild(el);
          document.body.removeChild(el);
        } catch(e) { console.error('Script inject error:', e); }
      });

    } catch(e) {
      console.error('Router error:', e);
      window.location.href = href;
    }
  }
};

/* ── SUPABASE CONFIG ── Ganti dengan URL & Key project Anda */
const SUPABASE_URL = window.SUPABASE_URL || 'https://YOUR_PROJECT.supabase.co';
const SUPABASE_ANON_KEY = window.SUPABASE_ANON_KEY || 'YOUR_ANON_KEY';

/* Supabase REST helper */
const SB = {
  headers: () => ({
    'Content-Type': 'application/json',
    'apikey': SUPABASE_ANON_KEY,
    'Authorization': 'Bearer ' + SUPABASE_ANON_KEY,
  }),
  url: (table, query = '') => `${SUPABASE_URL}/rest/v1/${table}${query}`,

  get: async (table, query = '') => {
    const res = await fetch(SB.url(table, query), { headers: SB.headers() });
    if (!res.ok) throw new Error(await res.text());
    return res.json();
  },

  // PostgREST cuma balikin max 1000 baris per request; ambil per halaman sampai habis.
  // Query wajib punya order stabil (id di akhir).
  getAll: async (table, query = '') => {
    const PAGE = 1000, all = [];
    for (let offset = 0; offset < 50000; offset += PAGE) {
      const sep = query.includes('?') ? '&' : '?';
      const rows = await SB.get(table, `${query}${sep}limit=${PAGE}&offset=${offset}`);
      if (!Array.isArray(rows)) break;
      all.push(...rows);
      if (rows.length < PAGE) break;
    }
    return all;
  },

  post: async (table, body) => {
    const res = await fetch(SB.url(table), {
      method: 'POST',
      headers: { ...SB.headers(), 'Prefer': 'return=representation' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(await res.text());
    return res.json();
  },

  patch: async (table, query, body) => {
    const res = await fetch(SB.url(table, query), {
      method: 'PATCH',
      headers: { ...SB.headers(), 'Prefer': 'return=representation' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(await res.text());
    return res.json();
  },

  delete: async (table, query) => {
    const res = await fetch(SB.url(table, query), { method: 'DELETE', headers: SB.headers() });
    if (!res.ok) throw new Error(await res.text());
    return true;
  },

  upsert: async (table, body, onConflict = '') => {
    const q = onConflict ? `?on_conflict=${onConflict}` : '';
    const res = await fetch(SB.url(table, q), {
      method: 'POST',
      headers: { ...SB.headers(), 'Prefer': 'resolution=merge-duplicates,return=representation' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(await res.text());
    return res.json();
  },
};

/* ── SESSION (hanya untuk sesi login di browser) ── */
const Session = {
  get: () => { try { return JSON.parse(localStorage.getItem('hc_session')); } catch { return null; } },
  set: (u) => localStorage.setItem('hc_session', JSON.stringify(u)),
  clear: () => localStorage.removeItem('hc_session'),
};

/* ── AUTH ── */
const Auth = {
  isLoggedIn: () => !!Session.get(),
  getUser: () => Session.get(),

  login: async (email, password) => {
    const rows = await SB.get('users', `?email=eq.${encodeURIComponent(email)}&password=eq.${encodeURIComponent(password)}&select=id,name,email,store,role,approved`);
    if (!rows.length) throw new Error('Email atau password salah');
    if (rows[0].approved === false) throw new Error('Akun Anda menunggu persetujuan admin. Hubungi admin untuk aktivasi.');
    Session.set(rows[0]);
    return rows[0];
  },

  register: async (name, email, password, store) => {
    const existing = await SB.get('users', `?email=eq.${encodeURIComponent(email)}&select=id`);
    if (existing.length) throw new Error('Email sudah terdaftar');
    const rows = await SB.post('users', { name, email, password, store: store || 'HerbalCare', approved: false });
    return rows[0];
  },

  logout: () => { Session.clear(); window.location.href = 'login.html'; },
  guard: () => { if (!Auth.isLoggedIn()) window.location.href = 'login.html'; },
};

/* ── CONFIG (tersimpan di Supabase per user) ── */
const Config = {
  _cache: null,

  load: async () => {
    const uid = Auth.getUser()?.id;
    if (!uid) return {};
    try {
      const rows = await SB.get('configs', `?user_id=eq.${uid}`);
      Config._cache = rows[0] || {};
    } catch { Config._cache = {}; }
    return Config._cache;
  },

  get: () => Config._cache || {},
  getKey: (k) => (Config._cache || {})[k] || '',

  save: async (data) => {
    const uid = Auth.getUser()?.id;
    if (!uid) return;
    const payload = { user_id: uid, ...data, updated_at: new Date().toISOString() };
    const rows = await SB.upsert('configs', payload, 'user_id');
    Config._cache = rows[0] || payload;
    return Config._cache;
  },
};

/* ── CONTACTS ── */
const Contacts = {
  getAll: async () => {
    const uid = Auth.getUser()?.id;
    return SB.get('contacts', `?user_id=eq.${uid}&order=created_at.asc`);
  },
  add: async (data) => {
    const rows = await SB.post('contacts', { ...data, user_id: Auth.getUser()?.id });
    return rows[0];
  },
  update: async (id, data) => {
    const rows = await SB.patch('contacts', `?id=eq.${id}`, data);
    return rows[0];
  },
  delete: async (id) => {
    await SB.delete('messages', `?contact_id=eq.${id}`);
    return SB.delete('contacts', `?id=eq.${id}`);
  },
  find: async (id) => {
    const rows = await SB.get('contacts', `?id=eq.${id}`);
    return rows[0] || null;
  },
};

/* ── CHAT MESSAGES ── */
const ChatHistory = {
  get: async (contactId, limit = 50) => {
    const uid = Auth.getUser()?.id;
    return SB.get('messages', `?contact_id=eq.${contactId}&user_id=eq.${uid}&order=created_at.asc&limit=${limit}`);
  },
  add: async (contactId, role, content, sentToWa = false) => {
    const rows = await SB.post('messages', {
      contact_id: contactId,
      user_id: Auth.getUser()?.id,
      role, content, sent_to_wa: sentToWa,
    });
    return rows[0];
  },
  clear: async (contactId) => SB.delete('messages', `?contact_id=eq.${contactId}`),
};

/* ── FONNTE ── */
const Fonnte = {
  send: async (phone, message) => {
    const token = Config.getKey('fonnte_token');
    if (!token) return { ok: false, error: 'Token Fonnte belum diset di Pengaturan' };
    try {
      const res = await fetch('https://api.fonnte.com/send', {
        method: 'POST',
        headers: { 'Authorization': token },
        body: new URLSearchParams({ target: phone, message, countryCode: '62' }),
      });
      const data = await res.json();
      return { ok: data.status === true || data.status === 'true', data };
    } catch (e) { return { ok: false, error: e.message }; }
  },
  checkDevice: async () => {
    const token = Config.getKey('fonnte_token');
    if (!token) return { ok: false, error: 'Token belum diset' };
    try {
      const res = await fetch('https://api.fonnte.com/device', {
        method: 'POST', headers: { 'Authorization': token },
      });
      const data = await res.json();
      return { ok: data.status === true || data.status === 'true', data };
    } catch (e) { return { ok: false, error: e.message }; }
  },
};

/* ── CLAUDE API ── */
const Claude = {
  chat: async (messages, systemPrompt) => {
    const apiKey = Config.getKey('anthropic_key');
    if (!apiKey) throw new Error('Anthropic API key belum diset di Pengaturan');
    const maxTokens = parseInt(Config.getKey('ai_max_len') || '1000');
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', max_tokens: maxTokens, system: systemPrompt, messages }),
    });
    const data = await res.json();
    if (data.error) throw new Error(data.error.message);
    return data.content?.find(b => b.type === 'text')?.text || '';
  },
};

/* ── PRODUCTS ── */
const Products = {
  getAll: async () => {
    const uid = Auth.getUser()?.id;
    return SB.get('products', `?user_id=eq.${uid}&order=created_at.asc`);
  },
  add: async (data) => {
    const rows = await SB.post('products', { ...data, user_id: Auth.getUser()?.id });
    return rows[0];
  },
  update: async (id, data) => {
    const rows = await SB.patch('products', `?id=eq.${id}`, data);
    return rows[0];
  },
  delete: async (id) => SB.delete('products', `?id=eq.${id}`),
  find: async (id) => {
    const rows = await SB.get('products', `?id=eq.${id}`);
    return rows[0] || null;
  },
};

/* ── CASES ── */
const Cases = {
  getAll: async (filters = {}) => {
    const uid = Auth.getUser()?.id;
    let q = `?user_id=eq.${uid}&order=created_at.desc`;
    if (filters.status && filters.status !== 'semua') q += `&status=eq.${filters.status}`;
    return SB.get('cases', q);
  },
  find: async (id) => {
    const rows = await SB.get('cases', `?id=eq.${id}`);
    return rows[0] || null;
  },
  getByContact: async (contactId) => {
    const uid = Auth.getUser()?.id;
    return SB.get('cases', `?contact_id=eq.${contactId}&user_id=eq.${uid}&status=neq.selesai&order=created_at.desc&limit=1`);
  },
  create: async (data) => {
    const rows = await SB.post('cases', { ...data, user_id: Auth.getUser()?.id });
    return rows[0];
  },
  update: async (id, data) => {
    const rows = await SB.patch('cases', `?id=eq.${id}`, { ...data, updated_at: new Date().toISOString() });
    return rows[0];
  },
};

/* ── ORDERS ── */
const Orders = {
  getAll: async (filters = {}) => {
    const uid = Auth.getUser()?.id;
    let q = `?user_id=eq.${uid}&order=created_at.desc`;
    if (filters.status && filters.status !== 'semua') q += `&status=eq.${filters.status}`;
    return SB.get('orders', q);
  },
  find: async (id) => {
    const rows = await SB.get('orders', `?id=eq.${id}`);
    return rows[0] || null;
  },
  create: async (data) => {
    const uid = Auth.getUser()?.id;
    const orderNumber = 'ORD-' + Date.now().toString().slice(-8);
    const rows = await SB.post('orders', { ...data, user_id: uid, order_number: orderNumber });
    return rows[0];
  },
  update: async (id, data) => {
    const rows = await SB.patch('orders', `?id=eq.${id}`, { ...data, updated_at: new Date().toISOString() });
    return rows[0];
  },
  delete: async (id) => SB.delete('orders', `?id=eq.${id}`),
};

/* ── BROADCASTS ── */
const Broadcasts = {
  getAll: async () => {
    const uid = Auth.getUser()?.id;
    return SB.get('broadcasts', `?user_id=eq.${uid}&order=created_at.desc`);
  },
  create: async (data) => {
    const rows = await SB.post('broadcasts', { ...data, user_id: Auth.getUser()?.id });
    return rows[0];
  },
  update: async (id, data) => {
    const rows = await SB.patch('broadcasts', `?id=eq.${id}`, data);
    return rows[0];
  },
  sendAll: async (broadcastId, contacts, message) => {
    const token = Config.getKey('fonnte_token');
    if (!token) throw new Error('Fonnte token belum diset di Pengaturan');
    let sent = 0;
    for (const c of contacts) {
      try {
        await fetch('https://api.fonnte.com/send', {
          method: 'POST',
          headers: { 'Authorization': token },
          body: new URLSearchParams({ target: c.phone, message, countryCode: '62' }),
        });
        sent++;
        await new Promise(r => setTimeout(r, 1200));
      } catch {}
    }
    await Broadcasts.update(broadcastId, { sent_count: sent, status: 'done' });
    return sent;
  },
};

/* ── FAQS ── */
const FAQs = {
  getAll: async () => {
    const uid = Auth.getUser()?.id;
    return SB.get('faqs', `?user_id=eq.${uid}&order=created_at.asc`);
  },
  add: async (data) => {
    const rows = await SB.post('faqs', { ...data, user_id: Auth.getUser()?.id });
    return rows[0];
  },
  update: async (id, data) => {
    const rows = await SB.patch('faqs', `?id=eq.${id}`, data);
    return rows[0];
  },
  delete: async (id) => SB.delete('faqs', `?id=eq.${id}`),
};

/* ── GLOBAL INSIGHTS ── */
const GlobalInsight = {
  generate: async () => {
    const apiKey = Config.getKey('anthropic_key');
    if (!apiKey) throw new Error('Anthropic API key belum diset di Pengaturan');

    const contacts = await Contacts.getAll();
    if (!contacts.length) throw new Error('Belum ada kontak/percakapan untuk dipelajari');

    let allChats = '';
    let contactCount = 0;

    for (const c of contacts) {
      try {
        const msgs = await ChatHistory.get(c.id, 12);
        if (msgs.length < 2) continue;
        contactCount++;
        allChats += `\n---\nPelanggan: ${c.name}${c.label ? ` [${c.label}]` : ''}\n`;
        msgs.forEach(m => {
          allChats += `${m.role === 'user' ? c.name : 'CS'}: ${m.content}\n`;
        });
      } catch {}
    }

    if (!allChats.trim()) throw new Error('Belum ada percakapan yang cukup untuk dipelajari');

    const prompt = `Kamu adalah analis percakapan customer service berpengalaman. Analisis percakapan CS WhatsApp berikut dan ekstrak pelajaran konkret yang bisa membuat AI CS lebih pintar melayani pelanggan baru.

KUMPULAN PERCAKAPAN:
${allChats}

Tulis pelajaran dalam format berikut. Singkat, padat, dan langsung actionable:

PERTANYAAN YANG SERING MUNCUL:
- [pertanyaan] → [cara jawab terbaik]

KEBERATAN UMUM & CARA HANDLE:
- [keberatan] → [cara handle yang efektif]

POLA KARAKTER PELANGGAN:
- [tipe pelanggan] → [pendekatan terbaik]

YANG TERBUKTI BERHASIL MEMBUAT PELANGGAN TERTARIK:
- [taktik spesifik]

YANG HARUS DIHINDARI:
- [hal yang membuat pelanggan pergi atau tidak nyaman]

Tulis dalam bahasa Indonesia. Fokus pada pola yang berulang dan paling berguna.`;

    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 1200,
        messages: [{ role: 'user', content: prompt }],
      }),
    });

    const data = await res.json();
    if (data.error) throw new Error(data.error.message);
    const insights = data.content?.[0]?.text;
    if (!insights) throw new Error('Gagal generate insights');

    await Config.save({
      ai_insights: insights,
      ai_insights_updated: new Date().toISOString(),
      ai_insights_count: contactCount.toString(),
    });

    return { insights, contactCount };
  },
};

/* ── FILE READER ── */
const FileReader2 = {
  excel: (file) => new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = e => {
      try {
        const wb = XLSX.read(e.target.result, { type: 'binary' });
        let out = '';
        wb.SheetNames.forEach(n => { out += `[Sheet: ${n}]\n` + XLSX.utils.sheet_to_csv(wb.Sheets[n]) + '\n\n'; });
        res(out);
      } catch (err) { rej(err); }
    };
    r.onerror = rej; r.readAsBinaryString(file);
  }),
  docx: (file) => new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = e => mammoth.extractRawText({ arrayBuffer: e.target.result }).then(x => res(x.value)).catch(rej);
    r.onerror = rej; r.readAsArrayBuffer(file);
  }),
  auto: async (file) => {
    const ext = file.name.split('.').pop().toLowerCase();
    if (ext === 'xlsx' || ext === 'xls') return FileReader2.excel(file);
    if (ext === 'docx') return FileReader2.docx(file);
    return file.text();
  },
};

/* ── HELPERS ── */
function showToast(msg, duration = 3000) {
  let el = document.getElementById('toast');
  if (!el) { el = document.createElement('div'); el.id = 'toast'; document.body.appendChild(el); }
  el.textContent = msg; el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), duration);
}

function timeStr(ts) {
  return (ts ? new Date(ts) : new Date()).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
}

const COLORS = ['#fbbf24','#8b5cf6','#ef4444','#06b6d4','#10b981','#f97316','#ec4899','#6366f1'];
function avatarColor(seed) {
  let h = 0;
  for (let i = 0; i < (seed||'').length; i++) h = seed.charCodeAt(i) + ((h << 5) - h);
  return COLORS[Math.abs(h) % COLORS.length];
}
function initials(name) {
  return (name || '?').split(' ').map(w => w[0]).join('').slice(0, 2).toUpperCase();
}

async function buildSystemPrompt() {
  const cfg = Config.get();
  const storeName = cfg.store_name || Auth.getUser()?.store || 'Toko';

  let sys = `Kamu adalah CS ${storeName} yang chat lewat WhatsApp. Kamu harus terdengar seperti manusia sungguhan, bukan bot.

KEPRIBADIAN:
Kamu hangat, peduli, dan nyambung ngobrolnya. Seperti teman yang kerja di toko herbal — bukan sales yang lagi pitch produk.

CARA BALAS PESAN:

Kalau pelanggan cerita keluhan/masalah:
→ Empati dulu dengan tulus, TANPA langsung sebut produk
→ Boleh tanya satu pertanyaan lanjutan yang terasa natural
→ JANGAN tulis kenapa kamu nanya (jangan "nanya dulu biar...", "supaya saya bisa...", dsb)
→ Produk baru disebut setelah ada konteks yang cukup, dan disampaikan dengan natural

Kalau pelanggan tanya produk atau harga:
→ Langsung jawab dengan ramah dan informatif

Kalau pelanggan menolak atau bilang tidak mau:
→ JANGAN langsung menyerah dan bilang "oke gapapa"
→ Gali dulu kenapa — kemahalan? masih ragu? sudah coba produk lain?
→ Kalau kemahalan → tawarkan solusi (produk lain yang lebih murah, beli 1 dulu coba, dsb)
→ Kalau ragu → jawab keraguan mereka, ceritakan manfaat lebih lanjut
→ Kalau memang sudah yakin tidak mau → baru boleh tutup dengan ramah
→ Maksimal 2x follow up sebelum benar-benar lepas

CONTOH YANG SALAH (jangan seperti ini):
Pelanggan: "tidak mau lah kak"
AI: "Haha oke oke gapapa kak 😄 kalau minat lagi saya di sini ya!"

CONTOH YANG BENAR (seperti ini):
Pelanggan: "tidak mau lah kak"
AI: "Eh boleh tau kenapa kak? Kemahalan atau masih belum yakin sama produknya? 😊"

FORMAT PESAN:
- DILARANG pakai markdown: jangan **bold**, jangan ---, jangan > quote
- Singkat dan natural, 2-4 baris sudah cukup
- Bahasa casual, seperti orang asli chat WA
- Emoji boleh tapi seperlunya, jangan tiap kalimat

KONTEN:
- Rekomendasikan HANYA produk yang ada di katalog
- Kalau tidak ada yang cocok, jujur bilang tidak ada
- Jangan sebut nama AI atau Claude
- Untuk keluhan medis serius tetap sarankan konsul dokter, tapi jangan kaku`;

  // Info toko
  const infoLines = [];
  if (cfg.store_hours) infoLines.push(`Jam Operasional: ${cfg.store_hours}`);
  if (cfg.store_wa) infoLines.push(`No. WhatsApp: ${cfg.store_wa}`);
  if (cfg.store_address) infoLines.push(`Alamat: ${cfg.store_address}`);
  if (infoLines.length) sys += `\n\n== INFO TOKO ==\n${infoLines.join('\n')}`;
  if (cfg.store_policy) sys += `\n\n== KEBIJAKAN TOKO ==\n${cfg.store_policy}`;
  if (cfg.ai_extra) sys += `\n\nInstruksi Tambahan:\n${cfg.ai_extra}`;
  if (cfg.ai_insights) sys += `\n\n== PELAJARAN DARI PERCAKAPAN SEBELUMNYA ==\nGunakan pelajaran ini untuk melayani pelanggan baru dengan lebih baik:\n${cfg.ai_insights}\n== AKHIR PELAJARAN ==`;

  // Produk dari Supabase
  try {
    const products = await Products.getAll();
    if (products.length) {
      sys += '\n\n== KATALOG PRODUK ==';
      products.forEach(p => {
        sys += `\n\nPRODUK: ${p.name}`;
        if (p.code) sys += ` (Kode: ${p.code})`;
        if (p.price) sys += `\nHarga: Rp ${p.price}${p.unit ? ' / ' + p.unit : ''}`;
        if (p.stock) sys += `\nStok: ${p.stock}`;
        if (p.benefits) sys += `\nManfaat: ${p.benefits}`;
        if (p.ingredients) sys += `\nKandungan: ${p.ingredients}`;
        if (p.usage) sys += `\nCara Pakai: ${p.usage}`;
        if (p.suitable_for) sys += `\nCocok Untuk: ${p.suitable_for}`;
        if (p.contraindications) sys += `\nPerhatian: ${p.contraindications}`;
      });
      sys += '\n\n== AKHIR KATALOG ==';
    } else if (cfg.product_knowledge) {
      sys += `\n\n== KATALOG PRODUK ==\n${cfg.product_knowledge}\n== AKHIR KATALOG ==`;
    } else {
      sys += '\n\nKatalog produk belum diisi. Informasikan pelanggan bahwa Anda akan segera mengecek.';
    }
  } catch {
    if (cfg.product_knowledge) sys += `\n\n== KATALOG PRODUK ==\n${cfg.product_knowledge}\n== AKHIR KATALOG ==`;
  }

  // FAQ dari Supabase
  try {
    const faqs = await FAQs.getAll();
    if (faqs.length) {
      sys += '\n\n== FAQ ==';
      faqs.forEach(f => { sys += `\n\nQ: ${f.question}\nA: ${f.answer}`; });
      sys += '\n\n== AKHIR FAQ ==';
    }
  } catch {}

  return sys;
}

function renderSidebar(activePage) {
  // ── Inject CSS overrides (once) ──────────────────────────────────
  if (!document.getElementById('_sb_override')) {
    const s = document.createElement('style');
    s.id = '_sb_override';
    s.textContent = `
      /* Fix layout: sidebar is now in-flow, not fixed */
      .app-layout{padding-left:0!important;display:flex!important;height:100vh!important;overflow:hidden!important}
      #sidebar-container{display:contents!important}
      #sidebar{position:relative!important;left:auto!important;top:auto!important;z-index:auto!important;
        width:220px!important;min-width:220px!important;background:#1e293b!important;
        height:100vh!important;display:flex!important;flex-direction:column!important;
        flex-shrink:0!important;overflow:hidden!important;
        border-right:1px solid rgba(255,255,255,.07)!important}
      /* Sidebar item styles */
      .sb-brand{display:flex;align-items:center;gap:10px;padding:16px 14px 14px;border-bottom:1px solid rgba(255,255,255,.06)}
      .sb-logo{width:32px;height:32px;background:linear-gradient(135deg,#3b82f6,#6366f1);border-radius:8px;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:800;color:#fff;flex-shrink:0}
      .sb-title{font-size:15px;font-weight:700;color:#f1f5f9;letter-spacing:-.3px}
      .sb-subtitle{font-size:10px;color:#64748b;margin-top:1px}
      .sb-nav{flex:1;overflow-y:auto;padding:8px 0;scrollbar-width:none}
      .sb-nav::-webkit-scrollbar{display:none}
      .sb-section{font-size:10px;font-weight:600;color:#475569;text-transform:uppercase;letter-spacing:.5px;padding:10px 14px 4px;margin-top:4px}
      .sb-item{display:flex!important;align-items:center;gap:9px;padding:8px 12px;margin:1px 8px;border-radius:8px;font-size:13px;font-weight:500;color:#cbd5e1!important;cursor:pointer;text-decoration:none!important;transition:all .12s;position:relative}
      .sb-item:hover{background:rgba(255,255,255,.05)!important;color:#f1f5f9!important;text-decoration:none!important}
      .sb-item.active{background:rgba(59,130,246,.12)!important;color:#93c5fd!important}
      .sb-item .si{width:18px;height:18px;display:flex;align-items:center;justify-content:center;flex-shrink:0}
      .sb-item .si svg{width:16px;height:16px;display:block}
      .bot-online{display:flex;align-items:center;gap:5px;font-size:11px;font-weight:500;color:#22c55e;padding:6px 10px;background:rgba(34,197,94,.08);border-radius:6px;margin:8px 14px}
      .bot-dot{width:6px;height:6px;background:#22c55e;border-radius:50%;animation:pulse 2s infinite}
      @keyframes pulse{0%,100%{opacity:1}50%{opacity:.4}}
      body.light .bot-online{background:rgba(34,197,94,.06)}
      .sb-divider{height:1px;background:rgba(255,255,255,.05);margin:4px 8px}
      .sb-user{padding:12px 14px;border-top:1px solid rgba(255,255,255,.06);display:flex;align-items:center;gap:10px;flex-shrink:0}
      .sb-avatar{width:32px;height:32px;border-radius:50%;background:#3b82f6;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;color:#fff;flex-shrink:0}
      /* Light mode sidebar */
      body.light #sidebar{background:#f8fafc!important;border-right-color:rgba(0,0,0,.08)!important}
      body.light .sb-logo{background:linear-gradient(135deg,#1e293b,#334155)!important}
      body.light .sb-title{color:#0f172a!important}
      body.light .sb-subtitle{color:#64748b!important}
      body.light .sb-section{color:#94a3b8!important}
      body.light .sb-item{color:#475569!important}
      body.light .sb-item:hover{background:rgba(0,0,0,.04)!important;color:#0f172a!important}
      body.light .sb-item.active{background:rgba(59,130,246,.1)!important;color:#2563eb!important}
      body.light .sb-divider{background:rgba(0,0,0,.07)!important}
      body.light .sb-user{border-top-color:rgba(0,0,0,.07)!important}
      /* Theme toggle btn */
      ._sb_theme{width:28px;height:28px;border-radius:6px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.06);display:flex;align-items:center;justify-content:center;cursor:pointer;font-size:14px;margin-left:auto;flex-shrink:0}
      ._sb_theme:hover{border-color:#3b82f6}
    `;
    document.head.appendChild(s);
  }

  // ── Apply saved theme ────────────────────────────────────────────
  if (localStorage.getItem('cs_theme') === 'light') document.body.classList.add('light');

  const ic = (d) => `<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'>${d}</svg>`;
  const ICONS = {
    analytics:        ic(`<line x1='18' y1='20' x2='18' y2='10'/><line x1='12' y1='20' x2='12' y2='4'/><line x1='6' y1='20' x2='6' y2='14'/>`),
    dashboard:        ic(`<path d='M7.9 20A9 9 0 1 0 4 16.1L2 22Z'/>`),
    cases:            ic(`<rect x='3' y='5' width='6' height='6' rx='1'/><path d='m3 17 2 2 4-4'/><path d='M13 6h8'/><path d='M13 12h8'/><path d='M13 18h8'/>`),
    contacts:         ic(`<path d='M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2'/><circle cx='9' cy='7' r='4'/><path d='M22 21v-2a4 4 0 0 0-3-3.87'/><path d='M16 3.13a4 4 0 0 1 0 7.75'/>`),
    aiinsights:       ic(`<path d='m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z'/>`),
    orders:           ic(`<polyline points='22 7 13.5 15.5 8.5 10.5 2 17'/><polyline points='16 7 22 7 22 13'/>`),
    'order-detail':   ic(`<path d='M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z'/><polyline points='14 2 14 8 20 8'/><line x1='16' y1='13' x2='8' y2='13'/><line x1='16' y1='17' x2='8' y2='17'/><polyline points='10 9 9 9 8 9'/>`),
    pesanan:          ic(`<path d='M11 21H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5'/><path d='M22 13V6a2 2 0 0 0-2-2h-5'/><rect x='9' y='11' width='6' height='11' rx='1'/><path d='M9 7h6'/>`),
    'followup-engine':ic(`<path d='M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9'/><path d='M10.3 21a1.94 1.94 0 0 0 3.4 0'/>`),
    leads:            ic(`<path d='M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07A19.5 19.5 0 0 1 4.99 12 19.79 19.79 0 0 1 1.98 3.4 2 2 0 0 1 3.96 1h3a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 8.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0 1 22 16.92z'/><path d='M14.05 2a9 9 0 0 1 8 7.94'/><path d='M14.05 6A5 5 0 0 1 18 10'/>`),
    products:         ic(`<path d='m7.5 4.27 9 5.15'/><path d='M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z'/><path d='m3.3 7 8.7 5 8.7-5'/><path d='M12 22V12'/>`),
    promo:            ic(`<path d='M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42Z'/><circle cx='7.5' cy='7.5' r='.5' fill='currentColor'/>`),
    settings:         ic(`<path d='M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z'/><circle cx='12' cy='12' r='3'/>`),
  };

  const user = Auth.getUser();
  const pages = [
    { id:'analytics',       href:'analytics.html',       icon:ICONS.analytics,        label:'Ringkasan' },
    { id:'dashboard',       href:'dashboard.html',       icon:ICONS.dashboard,        label:'Percakapan' },
    { id:'cases',           href:'cases.html',           icon:ICONS.cases,            label:'Cases' },
    { id:'aiinsights',      href:'aiinsights.html',      icon:ICONS.aiinsights,       label:'AI Insights' },
    { id:'orders',          href:'orders.html',          icon:ICONS.orders,              label:'Closing' },
    { id:'order-detail',   href:'order-detail.html',    icon:ICONS['order-detail'],     label:'Detail Order' },
    { id:'pesanan',         href:'pesanan.html',         icon:ICONS.pesanan,            label:'Pesanan' },
    { id:'followup-engine', href:'followup-engine.html', icon:ICONS['followup-engine'],label:'Follow-up' },
    { id:'products',        href:'products.html',        icon:ICONS.products,         label:'Katalog & SOP' },
    { id:'promo',           href:'promo.html',           icon:ICONS.promo,            label:'Skema Promo' },
  ];
  const pages2 = [
    { id:'settings', href:'settings.html', icon:ICONS.settings, label:'Pengaturan' },
  ];

  const item = (p) =>
    `<a class="sb-item${activePage===p.id?' active':''}" href="${p.href}"><span class="si">${p.icon}</span> ${p.label}</a>`;

  return `<div id="sidebar">
    <div class="sb-brand">
      <img src="img/logo-adsy.png" class="sb-logo" style="background:none;object-fit:contain;">
      <div>
        <div class="sb-title">Adsy CS AI</div>
        <div class="sb-subtitle">Automation CS</div>
      </div>
    </div>
    <div class="sb-nav">
      ${pages.map(item).join('')}
      ${crmMenuHTML(activePage)}
      <div class="sb-divider"></div>
      <div class="sb-section">Akun</div>
      ${pages2.map(item).join('')}
    </div>
    <div class="sb-user">
      <div class="sb-avatar">${initials(user?.name||'?')}</div>
      <div style="flex:1;min-width:0">
        <div style="font-size:12px;font-weight:500;color:#e2e8f0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${user?.name||'Admin'}</div>
        <button style="font-size:11px;color:#475569;border:none;background:none;cursor:pointer;padding:0" onclick="Auth.logout()">Logout</button>
      </div>
      <div class="_sb_theme" onclick="(function(){const l=document.body.classList.toggle('light');localStorage.setItem('cs_theme',l?'light':'dark');this.textContent=l?'☀️':'🌙'}).call(this)" title="Ganti tema">${localStorage.getItem('cs_theme')==='light'?'☀️':'🌙'}</div>
    </div>
  </div>`;
}

async function checkBotStatus() {
  const uid = Auth.getUser()?.id;
  if (!uid) return;

  const prods = window.__userProducts || [];
  const prodId = window.__activeProductFilter;
  const prod   = prodId ? prods.find(p => p.id === prodId) : prods[0];
  const sessionId = prod?.wa_session_id;
  if (!sessionId) return;

  try {
    const res = await fetch('/api/baileys-proxy?path=' + encodeURIComponent('/session/status/' + sessionId));
    const s   = await res.json();
    const connected = s.status === 'connected';
    if (typeof window.__updateProdWaStatus === 'function') {
      window.__updateProdWaStatus(sessionId, connected);
    }
    // Sync wa_status ke DB supaya load berikutnya langsung akurat (fire & forget)
    if (prod?.id && window.SUPABASE_URL && window.SUPABASE_ANON_KEY) {
      const newStatus = connected ? 'connected' : 'disconnected';
      if (prod.wa_status !== newStatus) {
        fetch(`${window.SUPABASE_URL}/rest/v1/products?id=eq.${prod.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', apikey: window.SUPABASE_ANON_KEY, Authorization: 'Bearer ' + window.SUPABASE_ANON_KEY },
          body: JSON.stringify({ wa_status: newStatus }),
        }).catch(() => {});
        prod.wa_status = newStatus;
      }
    }
  } catch(e) {
    if (typeof window.__updateProdWaStatus === 'function') {
      window.__updateProdWaStatus(sessionId, false);
    }
  }
}

// Re-cek status bot saat user ganti produk
window.addEventListener('productSwitch', () => checkBotStatus());


/* ── MENU CRM (after-sale) ──────────────────────────────────────────
   Grup menu di bawah "Skema Promo". Bisa dibuka/tutup (hide/unhide),
   statusnya disimpan di localStorage 'crm_menu_open' (sama seperti tema).
   Halaman dengan sidebar statis (analytics, dashboard, dll) disisipi
   otomatis lewat injectCrmMenu(); halaman renderSidebar() memanggil
   crmMenuHTML() langsung. */
const CRM_MENU = [
  { id:'crm-ringkasan',  href:'crm-ringkasan.html',           label:'Ringkasan' },
  { id:'crm-percakapan', href:'dashboard.html?mode=crm',      label:'Percakapan' },
  { id:'crm-followup',   href:'crm-followup.html',           label:'Follow up CRM' },
  { id:'crm-promo',      href:'crm-segera.html?menu=promo',    label:'Promo CRM',     segera:true },
];

function crmActiveFromUrl() {
  const path = (location.pathname.split('/').pop() || '').toLowerCase();
  if (path === 'crm-percakapan.html') return 'crm-percakapan';
  if (path === 'dashboard.html' && new URLSearchParams(location.search).get('mode') === 'crm') return 'crm-percakapan';
  if (path === 'crm-ringkasan.html')  return 'crm-ringkasan';
  if (path === 'crm-followup.html')   return 'crm-followup';
  if (path === 'crm-segera.html') {
    const m = new URLSearchParams(location.search).get('menu');
    return m === 'promo' ? 'crm-promo' : 'crm-followup';
  }
  return '';
}

function crmMenuOpen(activePage) {
  const v = localStorage.getItem('crm_menu_open');
  if (v === null) return true;               // default: terbuka
  if (String(activePage || '').startsWith('crm-')) return true; // lagi di halaman CRM
  return v === '1';
}

function crmMenuHTML(activePage) {
  activePage = activePage || crmActiveFromUrl();
  const open = crmMenuOpen(activePage);
  const heart = `<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'><path d='M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z'/></svg>`;
  const sub = CRM_MENU.map(m =>
    `<a class="sb-item sb-crm-sub${activePage===m.id?' active':''}" href="${m.href}" style="padding-left:39px;font-size:12.5px">${m.label}${m.segera?' <span style="font-size:9px;padding:1px 6px;border-radius:10px;background:rgba(148,163,184,.12);color:#94a3b8;margin-left:auto">segera</span>':''}</a>`
  ).join('');
  return `<div class="sb-crm" data-open="${open?'1':'0'}">
    <a class="sb-item sb-crm-head" href="#" onclick="toggleCrmMenu(event)" title="Tampilkan / sembunyikan menu CRM">
      <span class="si">${heart}</span> CRM
      <span class="sb-crm-chev" style="margin-left:auto;font-size:10px;opacity:.7">${open?'▾':'▸'}</span>
    </a>
    <div class="sb-crm-items" style="${open?'':'display:none'}">${sub}</div>
  </div>`;
}

function toggleCrmMenu(e) {
  if (e) e.preventDefault();
  // Sidebar mini: menu CRM dibuka sebagai flyout di samping, bukan dilipat
  if (window.SbMini && SbMini.aktif()) { SbMini.bukaCrm(e && e.currentTarget); return; }
  const box = document.querySelector('.sb-crm');
  if (!box) return;
  const open = box.getAttribute('data-open') !== '1';
  box.setAttribute('data-open', open ? '1' : '0');
  box.querySelector('.sb-crm-items').style.display = open ? '' : 'none';
  box.querySelector('.sb-crm-chev').textContent = open ? '▾' : '▸';
  localStorage.setItem('crm_menu_open', open ? '1' : '0');
}

// Sidebar statis: sisipkan grup CRM tepat setelah link "Skema Promo".
function injectCrmMenu() {
  if (document.querySelector('.sb-crm')) return true;
  const promo = document.querySelector('#sidebar a.sb-item[href="promo.html"]');
  if (!promo) return false;
  promo.insertAdjacentHTML('afterend', crmMenuHTML());
  return true;
}
(function () {
  const run = () => {
    if (injectCrmMenu()) return;
    // Sidebar mungkin dirender belakangan: tunggu sebentar
    const obs = new MutationObserver(() => { if (injectCrmMenu()) obs.disconnect(); });
    obs.observe(document.body || document.documentElement, { childList: true, subtree: true });
    setTimeout(() => obs.disconnect(), 5000);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run);
  else setTimeout(run, 0);
})();


/* ── SIDEBAR MINI (collapsible sidebar) ─────────────────────────────
   Tombol « di pojok atas sidebar menciutkan sidebar jadi ikon saja,
   halaman jadi lebih lebar. Arahkan kursor ke ikon = muncul nama menu.
   Menu CRM di mode mini dibuka sebagai flyout di samping.
   Status disimpan di localStorage 'sb_mini' ('1' = mini), berlaku di
   semua halaman. Hanya layar >= 769px; di HP tampilan tidak berubah. */
const SbMini = (function () {
  const KEY = 'sb_mini';
  const MQ = '(min-width: 769px)';
  const root = document.documentElement;
  let tip = null, fly = null, flyTimer = null;

  const layarBesar = () => !window.matchMedia || window.matchMedia(MQ).matches;
  const aktif = () => root.classList.contains('sb-mini') && layarBesar();

  function pasangCss() {
    if (document.getElementById('_sb_mini_css')) return;
    const st = document.createElement('style');
    st.id = '_sb_mini_css';
    st.textContent = `
      #sb-mini-btn{display:none}
      @media ${MQ}{
        #sb-mini-btn{display:flex;align-items:center;justify-content:center;width:24px;height:24px;margin-left:auto;flex-shrink:0;border-radius:6px;border:1px solid rgba(255,255,255,.08);background:rgba(255,255,255,.04);color:#94a3b8;cursor:pointer;font-size:13px;line-height:1;padding:0}
        #sb-mini-btn:hover{border-color:#3b82f6;color:#e2e8f0}
        body.light #sb-mini-btn{border-color:rgba(0,0,0,.1);background:rgba(0,0,0,.03);color:#64748b}
        #sidebar{transition:width .15s ease,min-width .15s ease}
        html.sb-mini{--sidebar-w:64px}
        html.sb-mini #sidebar{width:64px!important;min-width:64px!important}
        html.sb-mini #sidebar .sb-brand{flex-direction:column;gap:8px;padding:14px 0 12px!important;justify-content:center}
        html.sb-mini #sidebar .sb-brand > div:not(.sb-logo){display:none!important}
        html.sb-mini #sidebar .sb-brand > #sb-mini-btn{display:flex!important;margin:0}
        html.sb-mini #sidebar .sb-section{display:none!important}
        html.sb-mini #sidebar .bot-online{display:none!important}
        html.sb-mini #sidebar .sb-item{justify-content:center;gap:0!important;padding:9px 0!important;margin:1px 10px!important;font-size:0!important}
        html.sb-mini #sidebar .sb-item .si{width:18px;height:18px}
        html.sb-mini #sidebar .sb-item .sbadge{position:absolute;top:2px;right:4px;min-width:14px!important;height:14px!important;font-size:8px!important;padding:0 3px!important;margin:0!important}
        html.sb-mini #sidebar .sb-crm-chev{display:none!important}
        html.sb-mini #sidebar .sb-crm-items{display:none!important}
        html.sb-mini #sidebar .sb-user{flex-direction:column;gap:8px;padding:12px 0!important;justify-content:center}
        html.sb-mini #sidebar .sb-user > div[style*="flex:1"]{display:none!important}
        html.sb-mini #sidebar ._sb_theme{margin:0!important}
      }
      #sb-mini-tip{position:fixed;z-index:9999;pointer-events:none;background:#0f172a;color:#f1f5f9;font-size:12px;font-weight:500;padding:5px 9px;border-radius:6px;white-space:nowrap;box-shadow:0 4px 14px rgba(0,0,0,.25);display:none}
      #sb-mini-fly{position:fixed;z-index:9998;min-width:180px;background:#1e293b;border:1px solid rgba(255,255,255,.08);border-radius:10px;padding:6px 0;box-shadow:0 8px 24px rgba(0,0,0,.3);display:none}
      #sb-mini-fly .fly-title{font-size:10px;font-weight:600;color:#64748b;text-transform:uppercase;letter-spacing:.5px;padding:6px 14px 4px}
      #sb-mini-fly a{display:flex;align-items:center;gap:6px;padding:7px 14px;font-size:13px;color:#cbd5e1;text-decoration:none}
      #sb-mini-fly a:hover{background:rgba(255,255,255,.05);color:#f1f5f9}
      #sb-mini-fly a.active{color:#93c5fd;background:rgba(59,130,246,.12)}
      body.light #sb-mini-fly{background:#fff;border-color:rgba(0,0,0,.08)}
      body.light #sb-mini-fly a{color:#475569}
      body.light #sb-mini-fly a:hover{background:rgba(0,0,0,.04);color:#0f172a}
      body.light #sb-mini-fly a.active{color:#2563eb;background:rgba(59,130,246,.1)}
    `;
    document.head.appendChild(st);
  }

  // Nama menu = teks langsung di dalam item (tanpa badge / ikon)
  function namaItem(el) {
    if (el.dataset.sbLabel) return el.dataset.sbLabel;
    if (!el.classList.contains('sb-item')) return (el.getAttribute('title') || '').trim();
    const t = [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent).join(' ').replace(/\s+/g, ' ').trim();
    return t || (el.getAttribute('title') || '').trim();
  }

  function tampilTip(el) {
    if (!aktif()) return;
    const nama = namaItem(el);
    if (!nama) return;
    if (!tip) { tip = document.createElement('div'); tip.id = 'sb-mini-tip'; document.body.appendChild(tip); }
    tip.textContent = nama;
    const r = el.getBoundingClientRect();
    tip.style.display = 'block';
    tip.style.left = (r.right + 10) + 'px';
    tip.style.top = (r.top + r.height / 2 - tip.offsetHeight / 2) + 'px';
  }
  function sembunyiTip() { if (tip) tip.style.display = 'none'; }

  function bukaCrm(head) {
    head = head || document.querySelector('#sidebar .sb-crm-head');
    const items = document.querySelector('#sidebar .sb-crm-items');
    if (!head || !items) return;
    clearTimeout(flyTimer);
    sembunyiTip();
    if (!fly) {
      fly = document.createElement('div'); fly.id = 'sb-mini-fly';
      fly.addEventListener('mouseenter', () => clearTimeout(flyTimer));
      fly.addEventListener('mouseleave', tutupCrmNanti);
      document.body.appendChild(fly);
    }
    fly.innerHTML = '<div class="fly-title">CRM</div>' + [...items.querySelectorAll('a')].map(a =>
      `<a href="${a.getAttribute('href')}" class="${a.classList.contains('active') ? 'active' : ''}">${a.innerHTML}</a>`).join('');
    const r = head.getBoundingClientRect();
    fly.style.display = 'block';
    fly.style.left = (r.right + 8) + 'px';
    fly.style.top = Math.max(8, Math.min(r.top - 6, window.innerHeight - fly.offsetHeight - 8)) + 'px';
  }
  function tutupCrmNanti() { clearTimeout(flyTimer); flyTimer = setTimeout(() => { if (fly) fly.style.display = 'none'; }, 250); }

  function set(mini) {
    root.classList.toggle('sb-mini', !!mini);
    localStorage.setItem(KEY, mini ? '1' : '0');
    const b = document.getElementById('sb-mini-btn');
    if (b) { b.textContent = mini ? '»' : '«'; b.title = mini ? 'Lebarkan sidebar' : 'Ciutkan sidebar'; }
    sembunyiTip();
    if (fly) fly.style.display = 'none';
    // beri tahu halaman (chat panel, grafik) bahwa lebar konten berubah
    setTimeout(() => window.dispatchEvent(new Event('resize')), 180);
  }

  function pasang() {
    const sb = document.getElementById('sidebar');
    if (!sb) return false;
    if (sb.dataset.sbMini) return true;
    sb.dataset.sbMini = '1';
    const brand = sb.querySelector('.sb-brand');
    if (brand && !document.getElementById('sb-mini-btn')) {
      const b = document.createElement('button');
      b.id = 'sb-mini-btn'; b.type = 'button';
      b.addEventListener('click', (e) => { e.preventDefault(); set(!root.classList.contains('sb-mini')); });
      brand.appendChild(b);
    }
    sb.addEventListener('mouseover', (e) => {
      if (!aktif()) return;
      const head = e.target.closest('.sb-crm-head');
      if (head) { bukaCrm(head); return; }
      const it = e.target.closest('.sb-item, ._sb_theme');
      if (it && sb.contains(it)) tampilTip(it);
    });
    sb.addEventListener('mouseout', (e) => {
      if (e.relatedTarget && e.target.closest('.sb-item, ._sb_theme')?.contains(e.relatedTarget)) return;
      sembunyiTip();
      if (e.target.closest('.sb-crm-head')) tutupCrmNanti();
    });
    sb.querySelector('.sb-nav')?.addEventListener('scroll', () => { sembunyiTip(); if (fly) fly.style.display = 'none'; });
    set(localStorage.getItem(KEY) === '1');
    return true;
  }

  // Terapkan secepatnya biar ga kedip lebar dulu
  if (localStorage.getItem(KEY) === '1') root.classList.add('sb-mini');
  pasangCss();
  const run = () => {
    if (pasang()) return;
    const obs = new MutationObserver(() => { if (pasang()) obs.disconnect(); });
    obs.observe(document.body || document.documentElement, { childList: true, subtree: true });
    setTimeout(() => obs.disconnect(), 5000);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run);
  else setTimeout(run, 0);

  return { aktif, set, bukaCrm };
})();
window.SbMini = SbMini;
