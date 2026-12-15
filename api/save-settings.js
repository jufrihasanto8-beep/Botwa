/**
 * Vercel Serverless — Save settings (service key, bypass RLS)
 * Handles: users.rekening PATCH + courier_whitelist CRUD
 */
const SUPABASE_URL        = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const CRON_SECRET          = process.env.CRON_SECRET;
const { cekRepeatOrder, labelRepeat, stateSetelahOrder } = require('./_lib/repeat-order');
const { sedangDitahan, setelahOrderMasuk, orderBaruSamaChat, skemaTahanAda, alasanDariError, buangKolomTahan } = require('./_lib/tahan-order');

const sbH = {
  'Content-Type': 'application/json',
  'apikey': SUPABASE_SERVICE_KEY,
  'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
  'Prefer': 'return=representation',
};

async function sbReq(method, path, body) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    method,
    headers: sbH,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(await res.text());
  return method === 'DELETE' ? null : res.json();
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') return res.status(200).end();

  // ── GET: baca courier_whitelist pakai service key (bypass RLS) ──
  if (req.method === 'GET') {
    const { userId, user_id, action, key } = req.query || {};

    // Catalog/produk list dari Laporan Akuisisi Supabase (untuk dropdown di Edit Produk)
    if (action === 'catalog-list') {
      const LAPORAN_URL = (process.env.LAPORAN_SUPABASE_URL || '').replace(/\/$/, '');
      const LAPORAN_KEY = process.env.LAPORAN_SUPABASE_SERVICE_KEY || '';
      if (!LAPORAN_URL || !LAPORAN_KEY) return res.status(500).json({ error: 'Laporan Supabase tidak dikonfigurasi' });
      try {
        const r = await fetch(`${LAPORAN_URL}/rest/v1/catalog?select=id,name&order=name.asc`, {
          headers: { apikey: LAPORAN_KEY, Authorization: `Bearer ${LAPORAN_KEY}` },
          signal: AbortSignal.timeout(8000)
        });
        if (!r.ok) throw new Error(await r.text());
        const rows = await r.json();
        return res.json({ products: rows.map(c => ({ id: c.id, name: c.name })) });
      } catch(e) {
        return res.status(500).json({ error: e.message || 'Gagal memuat produk' });
      }
    }

    // Advertiser list dari Autopilot Supabase (untuk dropdown Laporan Akuisisi)
    if (action === 'adv-list') {
      const AUTOPILOT_URL = (process.env.AUTOPILOT_SUPABASE_URL || '').replace(/\/$/, '');
      const AUTOPILOT_KEY = process.env.AUTOPILOT_SUPABASE_SERVICE_KEY;
      if (!AUTOPILOT_URL || !AUTOPILOT_KEY) return res.status(500).json({ error: 'Autopilot tidak dikonfigurasi' });
      try {
        const q = new URLSearchParams({ role: 'in.(advertiser,admin,superadmin)', status: 'eq.active', select: 'name', order: 'name.asc' });
        const r = await fetch(`${AUTOPILOT_URL}/rest/v1/profiles?${q}`, {
          headers: { apikey: AUTOPILOT_KEY, Authorization: `Bearer ${AUTOPILOT_KEY}` },
          signal: AbortSignal.timeout(8000)
        });
        if (!r.ok) throw new Error(await r.text());
        const profiles = await r.json();
        return res.json({ names: profiles.map(p => p.name).filter(Boolean) });
      } catch(e) {
        return res.status(500).json({ error: e.message || 'Gagal memuat advertiser' });
      }
    }

    // Autofill area: wilayah_id (kabupaten/provinsi) + Mengantar (kodepos)
    if (action === 'area-autofill') {
      const kel = (req.query.kel || '').trim();
      const kec = (req.query.kec || '').trim();
      if (!kel && !kec) return res.status(400).json({ error: 'kel atau kec wajib' });
      try {
        // Cari dengan kombinasi kelurahan + kecamatan (paling akurat)
        let sbData = [];
        if (kel && kec) {
          sbData = await sbReq('GET',
            `wilayah_id?kelurahan=ilike.*${encodeURIComponent(kel)}*&kecamatan=ilike.*${encodeURIComponent(kec)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=5`
          );
        }
        // Fallback: hanya kecamatan kalau kombinasi tidak ketemu
        if (!sbData.length && kec) {
          sbData = await sbReq('GET',
            `wilayah_id?kecamatan=ilike.*${encodeURIComponent(kec)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=5`
          );
        }
        // Fallback: hanya kelurahan
        if (!sbData.length && kel) {
          sbData = await sbReq('GET',
            `wilayah_id?kelurahan=ilike.*${encodeURIComponent(kel)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=5`
          );
        }

        // Ambil kodepos dari Mengantar pakai query kombinasi (sebagai fallback jika wilayah_id tidak punya)
        const mngQ = [kel, kec].filter(Boolean).join(', ');
        const mngRes = await fetch(`https://app.mengantar.com/api/address/autofill?keyword=${encodeURIComponent(mngQ)}`, {
          headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json', 'Referer': 'https://www.mengantar.com/' }
        }).then(r => r.json()).catch(() => null);

        const mngList = mngRes?.data || (Array.isArray(mngRes) ? mngRes : []);
        const mngItem = mngList[0] || {};
        // Coba semua kemungkinan field name kodepos dari Mengantar
        const kodeposMng = mngItem.ZIP_CODE || mngItem.posCode || '';

        const mengantar_dest_id = mngItem._id || null;
        const data = sbData.map(r => ({ ...r, kodepos: r.kodepos || kodeposMng, mengantar_dest_id }));
        return res.status(200).json({ ok: true, data });
      } catch(e) {
        return res.status(500).json({ error: e.message });
      }
    }

    // Proxy: fetch Mengantar origin addresses (bypass CORS)
    if (action === 'mengantar-origins') {
      if (!key) return res.status(400).json({ error: 'key wajib' });
      try {
        const BASE = `https://app.mengantar.com/api/public/${key}`;
        const CANDIDATES = ['address', 'warehouse', 'pickup', 'origin', 'sender'];
        let found = null;
        for (const slug of CANDIDATES) {
          const mRes = await fetch(`${BASE}/${slug}`, { headers: { 'Accept': 'application/json' } });
          const mText = await mRes.text();
          if (mRes.ok) {
            let json; try { json = JSON.parse(mText); } catch { json = mText; }
            found = { slug, json };
            break;
          }
          // 404 → coba berikutnya; error lain → stop
          if (mRes.status !== 404) {
            return res.status(200).json({ ok: false, status: mRes.status, slug, raw: mText });
          }
        }
        if (!found) return res.status(200).json({ ok: false, error: 'Tidak ada endpoint yang cocok', tried: CANDIDATES });
        return res.status(200).json({ ok: true, slug: found.slug, data: found.json });
      } catch(e) {
        return res.status(500).json({ error: e.message });
      }
    }

    // Cari origin_id dari alamat toko
    if (action === 'cari-origin') {
      const { keyword } = req.query;
      if (!keyword) return res.status(400).json({ error: 'keyword wajib' });
      try {
        const r = await fetch(`https://app.mengantar.com/api/address/autofill?keyword=${encodeURIComponent(keyword)}`, {
          headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json', 'Referer': 'https://www.mengantar.com/' }
        });
        const json = await r.json();
        const arr = Array.isArray(json) ? json : (json?.data || []);
        return res.status(200).json({ ok: true, results: arr.slice(0, 10) });
      } catch(e) { return res.status(500).json({ error: e.message }); }
    }

    // Test ongkir (tidak perlu userId)
    if (action === 'test-ongkir') {
      const { origin_id, wilayah, weight = 1 } = req.query;
      if (!origin_id || !wilayah) return res.status(400).json({ error: 'origin_id dan wilayah wajib' });
      const MNG_H = { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json', 'Referer': 'https://www.mengantar.com/' };
      const mngGet = async (path, ms = 20000) => {
        const ctrl = new AbortController();
        const tid = setTimeout(() => ctrl.abort(), ms);
        try {
          const r = await fetch(`https://app.mengantar.com/api/${path}`, { headers: MNG_H, signal: ctrl.signal });
          clearTimeout(tid);
          if (!r.ok) return { error: `HTTP ${r.status}` };
          return r.json();
        } catch(e) { clearTimeout(tid); return { error: e.message }; }
      };

      // Cari semua keyword secara paralel, kumpulkan semua hasil
      const parts = wilayah.split(',').map(s => s.trim()).filter(Boolean);
      const searches = await Promise.all(parts.map(async q => {
        const t = Date.now();
        const json = await mngGet(`address/autofill?keyword=${encodeURIComponent(q)}`);
        const arr = Array.isArray(json) ? json : (json?.data || []);
        return { q, ms: Date.now()-t, count: arr.length, first: arr[0]||null, error: json?.error, areas: arr };
      }));

      // Gabungkan semua hasil unik dari semua keyword
      const seenIds = new Set();
      const allAreas = searches.flatMap(s => s.areas || []).filter(a => {
        const id = a._id || a.id;
        if (!id || seenIds.has(id)) return false;
        seenIds.add(id); return true;
      });
      if (!allAreas.length) return res.status(200).json({ ok: false, searches: searches.map(s => ({ q: s.q, ms: s.ms, count: s.count, first: s.first, error: s.error })), error: 'Semua keyword tidak ditemukan' });

      // Scoring — cocokkan semua field area vs bagian wilayah
      const partsLower = parts.map(s => s.toLowerCase().replace(/^(kabupaten|kota|kab\.?)\s*/i, ''));
      const [wKel='', wKec='', wKab='', wProv=''] = partsLower;
      const score = a => {
        const sub  = (a.SUBDISTRICT_NAME || '').toLowerCase();
        const dist = (a.DISTRICT_NAME    || '').toLowerCase();
        const city = (a.CITY_NAME        || '').toLowerCase().replace(/^(kabupaten|kota|kab\.?)\s*/i, '');
        const prov = (a.PROVINCE_NAME    || '').toLowerCase();
        let s = 0;
        if (wKel && sub.includes(wKel))  s += 4;
        if (wKec && dist.includes(wKec)) s += 3;
        if (wKab && city.includes(wKab)) s += 2;
        if (wProv && prov.includes(wProv)) s += 1;
        return s;
      };
      allAreas.sort((a, b) => score(b) - score(a));
      const bestArea = allAreas[0];
      const areaId = bestArea._id || bestArea.id;

      const t2 = Date.now();
      const rates = await mngGet(`order/allEstimatePublic?origin_id=${origin_id}&destination_id=${areaId}&weight=${weight}`, 30000);
      const ms2 = Date.now()-t2;
      if (!rates?.success) return res.status(200).json({ ok: false, searches: searches.map(s => ({ q: s.q, ms: s.ms, count: s.count, first: s.first, error: s.error })), areaId, bestAreaLabel: [bestArea.SUBDISTRICT_NAME, bestArea.DISTRICT_NAME, bestArea.CITY_NAME, bestArea.PROVINCE_NAME].filter(Boolean).join(', '), allEstimateMs: ms2, error: 'allEstimatePublic gagal', raw: rates });
      const kurir = Object.entries(rates.data||{})
        .filter(([,i]) => !i.unsupported && (i.price||0) > 0)
        .map(([name,i]) => ({ name, price: i.price, est: i.estimatedDate||'' }))
        .sort((a,b) => a.price - b.price);
      return res.status(200).json({ ok: true, searches: searches.map(s => ({ q: s.q, ms: s.ms, count: s.count, first: s.first, error: s.error })), areaId, bestAreaLabel: [bestArea.SUBDISTRICT_NAME, bestArea.DISTRICT_NAME, bestArea.CITY_NAME, bestArea.PROVINCE_NAME].filter(Boolean).join(', '), allEstimateMs: ms2, kurir });
    }

    const uid = userId || user_id;
    if (!uid) return res.status(400).json({ error: 'userId wajib' });
    try {
      const data = await sbReq('GET', `courier_whitelist?user_id=eq.${uid}&order=nama.asc`);
      return res.status(200).json({ ok: true, data });
    } catch(e) {
      return res.status(500).json({ error: e.message });
    }
  }

  if (req.method !== 'POST') return res.status(405).end();

  const body = req.body || {};

  // ── Legacy: update kolom users (rekening / anthropic_key / default_sumber) ──
  if (body.user_id && ('rekening' in body || 'anthropic_key' in body || 'group_jid' in body || 'mengantar_key' in body || 'mengantar_webhook_secret' in body || 'mengantar_origin_id' in body || 'mengantar_area_id' in body || 'default_sumber' in body)) {
    try {
      const patch = {};
      if ('rekening' in body)                 patch.rekening                 = body.rekening;
      if ('anthropic_key' in body)            patch.anthropic_key            = body.anthropic_key;
      if ('group_jid' in body)                patch.group_jid                = body.group_jid;
      if ('mengantar_key' in body)            patch.mengantar_key            = body.mengantar_key;
      if ('mengantar_webhook_secret' in body) patch.mengantar_webhook_secret = body.mengantar_webhook_secret;
      if ('mengantar_origin_id' in body)      patch.mengantar_origin_id      = body.mengantar_origin_id;
      if ('mengantar_area_id' in body)        patch.mengantar_area_id        = body.mengantar_area_id;
      if ('default_sumber' in body) {
        const ALLOWED_SUMBER = ['ctwa', 'form', 'inbound'];
        if (!ALLOWED_SUMBER.includes(body.default_sumber)) return res.status(400).json({ error: 'default_sumber tidak valid' });
        patch.default_sumber = body.default_sumber;
      }
      await sbReq('PATCH', `users?id=eq.${body.user_id}`, patch);
      return res.status(200).json({ ok: true });
    } catch(e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // ── Template notif ──
  // ── Simpan model AI config per tipe percakapan ──
  if (body.userId && body.table === 'ai_model_config' && body.payload) {
    const { ctwa, form, inbound } = body.payload;
    const allowed = ['claude-sonnet-4-6', 'claude-haiku-4-5-20251001'];
    const config = {};
    if (ctwa    && allowed.includes(ctwa))    config.ctwa    = ctwa;
    if (form    && allowed.includes(form))    config.form    = form;
    if (inbound && allowed.includes(inbound)) config.inbound = inbound;
    try {
      await sbReq('PATCH', `users?id=eq.${body.userId}`, { ai_model_config: config });
      return res.status(200).json({ ok: true });
    } catch(e) {
      return res.status(500).json({ error: e.message });
    }
  }

if (body.userId && body.table === 'users_template' && body.payload) {
    const allowedUsers    = ['template_resi_dikirim', 'template_tiba_kota', 'template_out_for_delivery', 'template_delivered', 'template_bermasalah', 'template_retur'];
    const allowedProducts = ['template_form_lead']; // disimpan di products, bukan users

    const userPatch    = {};
    const productPatch = {};
    for (const key of allowedUsers)    { if (key in body.payload) userPatch[key]    = body.payload[key]; }
    for (const key of allowedProducts) { if (key in body.payload) productPatch[key] = body.payload[key]; }

    try {
      const ops = [];
      if (Object.keys(userPatch).length)
        ops.push(sbReq('PATCH', `users?id=eq.${body.userId}`, userPatch));
      if (Object.keys(productPatch).length && body.product_id)
        ops.push(sbReq('PATCH', `products?id=eq.${body.product_id}&user_id=eq.${body.userId}`, productPatch));
      await Promise.all(ops);
      return res.status(200).json({ ok: true });
    } catch(e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // ── Hitung ongkir Mengantar untuk closing manual ──
  if (body.action === 'hitung-ongkir') {
    const { userId, dest_id, product_id, qty = 1 } = body;
    if (!userId || !dest_id || !product_id) return res.status(400).json({ error: 'userId, dest_id, product_id wajib' });
    try {
      // Ambil origin_id dari user + data produk sekaligus
      const [userRows, prodRows] = await Promise.all([
        sbReq('GET', `users?id=eq.${userId}&select=mengantar_area_id,mengantar_key`),
        sbReq('GET', `products?id=eq.${product_id}&select=harga,harga_bundling,berat_gram,promo_ongkir`),
      ]);
      const user = userRows[0] || {};
      const prod = prodRows[0] || {};
      const originId = user.mengantar_area_id || process.env.MENGANTAR_ORIGIN_ID;
      if (!originId) return res.status(400).json({ error: 'origin_id belum diset' });

      const beratKg = ((prod.berat_gram || 1000) / 1000) * qty;
      const MNG_HEADERS = { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json', 'Referer': 'https://www.mengantar.com/' };

      const ratesRes = await fetch(
        `https://app.mengantar.com/api/order/allEstimatePublic?origin_id=${originId}&destination_id=${dest_id}&weight=${beratKg}`,
        { headers: MNG_HEADERS }
      ).then(r => r.json()).catch(() => null);

      if (!ratesRes?.success || !ratesRes.data) return res.status(200).json({ ok: false, error: 'Ongkir tidak tersedia untuk area ini' });

      // Pilih kurir terbaik dari whitelist user
      const whitelist = await sbReq('GET', `courier_whitelist?user_id=eq.${userId}&aktif=eq.true`).catch(() => []);
      const namaSet = new Set(whitelist.map(w => (w.nama || '').toLowerCase()));
      const rawData = ratesRes.data || {};
      let rates = Object.entries(rawData)
        .filter(([name, info]) => !name.toLowerCase().includes('cargo') && !info.unsupported && (info.price || 0) > 0)
        .map(([name, info]) => ({ name, price: info.price || 0 }))
        .sort((a, b) => a.price - b.price);

      // Prioritaskan kurir yang ada di whitelist
      const whitelisted = rates.filter(r => namaSet.size === 0 || namaSet.has(r.name.toLowerCase()));
      const best = (whitelisted.length ? whitelisted : rates)[0];
      if (!best) return res.status(200).json({ ok: false, error: 'Tidak ada kurir tersedia' });

      // Hitung promo ongkir
      let promo = prod.promo_ongkir || {};
      if (typeof promo === 'string') try { promo = JSON.parse(promo); } catch { promo = {}; }
      let ongkirPromo = best.price;
      if (promo.tipe === 'gratis_penuh') ongkirPromo = 0;
      else if (promo.tipe === 'potong' || promo.tipe === 'gratis_sd') ongkirPromo = Math.max(0, best.price - (promo.nilai || 0));

      // Resolve harga bundling
      let bundling = prod.harga_bundling || [];
      if (typeof bundling === 'string') try { bundling = JSON.parse(bundling); } catch { bundling = []; }
      let harga = (prod.harga || 0) * qty;
      const exact = bundling.find(b => b.qty == qty);
      if (exact) harga = exact.harga;
      else {
        const lower = bundling.filter(b => b.qty < qty).sort((a, b) => b.qty - a.qty)[0];
        if (lower) harga = lower.harga + (prod.harga || 0) * (qty - lower.qty);
      }

      const feeCOD = Math.ceil((harga + ongkirPromo) * 0.03);
      return res.status(200).json({
        ok: true,
        kurir: best.name,
        ongkir: best.price,
        ongkir_promo: ongkirPromo,
        fee_cod: feeCOD,
        total_transfer: harga + ongkirPromo,
        total_cod: harga + ongkirPromo + feeCOD,
      });
    } catch(e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // ── Generic CRUD: table + action ──
  const { userId, table, action, id, payload, convId, convPatch } = body;
  const ALLOWED = ['courier_whitelist', 'orders_new'];
  if (!userId || !table || !ALLOWED.includes(table)) {
    return res.status(400).json({ error: 'Parameter tidak valid' });
  }

  try {
    let data;
    if (action === 'insert') {
      // ── Guard anti-double: kalau orders_new + ada conversation_id, cek dulu ──
      // Kunci hanya kalau order sebelumnya di chat ini masih jalan (pending/dikirim).
      // Order lama sudah beres (selesai/cancel/retur) → boleh closing lagi, label Repeat Order.
      // Aturan baru (Alam 15 Des): order kedua saat paket lama masih jalan TIDAK ditolak,
      // tetap masuk lalu ditahan database (tidak bisa dapat resi). Yang ditolak hanya klik dobel.
      let cekRepeat = null;
      if (table === 'orders_new' && (payload?.conversation_id || payload?.customer_id)) {
        cekRepeat = await cekRepeatOrder(payload.conversation_id || null, payload.customer_id || null);
        if (payload?.conversation_id && cekRepeat.masihJalan && !(await skemaTahanAda())) {
          // Migration tahan order belum jalan → perilaku lama
          return res.status(409).json({ ok: false, error: 'Order sebelumnya di percakapan ini masih jalan (belum selesai) — tidak bisa double closing' });
        }
        if (payload?.conversation_id && await orderBaruSamaChat(payload.conversation_id, 2)) {
          return res.status(409).json({ ok: false, error: 'Order untuk percakapan ini baru saja dibuat (kurang dari 2 menit lalu). Cek daftar order dulu.' });
        }
      }
      // ── Guard TF: closing manual Transfer belum di-ACC finance → jangan bikin order dulu ──
      // Data order disimpan di state conversation, lalu dibuat otomatis saat QC di-approve (api/qc-transfer).
      const metodeIns = String(payload?.metode || '').toLowerCase();
      if (table === 'orders_new' && payload?.conversation_id && (metodeIns === 'transfer' || metodeIns === 'tf')) {
        const approvedQC = await sbReq('GET', `transfer_qc?conversation_id=eq.${payload.conversation_id}&qc_status=eq.approved&select=id&limit=1`);
        if (!approvedQC.length) {
          const pendingQC = await sbReq('GET', `transfer_qc?conversation_id=eq.${payload.conversation_id}&qc_status=eq.pending&select=id&limit=1`);
          const convRows  = await sbReq('GET', `conversations?id=eq.${payload.conversation_id}&select=id,state&limit=1`);
          const baseState = convPatch?.state || convRows[0]?.state || {};
          const patch = {
            ...(convPatch || {}),
            state: {
              ...baseState,
              manual_order_pending:    payload,
              manual_order_pending_at: new Date().toISOString(),
            },
          };
          await sbReq('PATCH', `conversations?id=eq.${payload.conversation_id}`, patch);
          console.log(`[closing-manual] TF belum di-ACC — order conv ${payload.conversation_id} ditahan sampai QC approve`);
          return res.status(200).json({ ok: true, pending_qc: true, has_pending_qc: pendingQC.length > 0, data: null });
        }
      }
      const payloadFinal = table === 'orders_new' ? labelRepeat(buangKolomTahan(payload), cekRepeat) : payload;
      data = await sbReq('POST', table, payloadFinal);
      // Order ditahan (paket lama nomor+SKU sama masih jalan / nomor RTS bayar COD) → kabari grup CS
      if (table === 'orders_new' && sedangDitahan(data?.[0])) {
        await setelahOrderMasuk(data[0]).catch(e => console.error('[closing-manual] notif tahan gagal:', e.message));
      }
      // Kalau ada convPatch sekaligus (closing manual), patch conversations juga
      if (convId && convPatch) {
        const newOrderId = table === 'orders_new' ? data?.[0]?.id : null;
        // Penanda closing lama dipertahankan (riwayat); order terbaru di last_order_id
        const patchFinal = (newOrderId && convPatch.state)
          ? { ...convPatch, state: { ...convPatch.state, ...stateSetelahOrder(convPatch.state, newOrderId) } }
          : convPatch;
        await sbReq('PATCH', `conversations?id=eq.${convId}`, patchFinal);
      }
      // Trigger validation agent untuk closing manual
      if (table === 'orders_new' && data?.[0]?.id) {
        const host = req.headers.host || 'csadsy.vercel.app';
        fetch(`https://${host}/api/validate-order`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-cron-secret': CRON_SECRET || '' },
          body: JSON.stringify({ order_id: data[0].id }),
        }).catch(e => console.error('[validate-trigger] Error:', e.message));
      }
    } else if (action === 'update') {
      if (!id) return res.status(400).json({ error: 'id wajib untuk update' });
      data = await sbReq('PATCH', `${table}?id=eq.${id}&user_id=eq.${userId}`,
        table === 'orders_new' ? buangKolomTahan(payload) : payload);
    } else if (action === 'delete') {
      if (!id) return res.status(400).json({ error: 'id wajib untuk delete' });
      await sbReq('DELETE', `${table}?id=eq.${id}&user_id=eq.${userId}`);
      data = null;
    } else {
      return res.status(400).json({ error: 'action tidak valid' });
    }
    return res.status(200).json({ ok: true, data });
  } catch(e) {
    const alasanTahan = alasanDariError(e.message);
    if (alasanTahan) return res.status(409).json({ ok: false, ditahan: true, error: `Order ditahan, tidak bisa dikirim: ${alasanTahan}` });
    return res.status(500).json({ error: e.message });
  }
};

// Kolom tahan hanya diatur database & api/_lib/tahan-order.js, bukan dari dashboard
