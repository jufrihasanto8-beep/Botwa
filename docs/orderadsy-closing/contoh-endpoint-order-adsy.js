/**
 * CONTOH endpoint untuk repo order ADSY: api/closing-dari-botwa.js
 * (bukan bagian dari Botwa, file ini cuma referensi)
 *
 * Env di Vercel order ADSY:
 *   BOTWA_CLOSING_SECRET   sama persis dengan ORDERADSY_CLOSING_SECRET di Botwa
 *   SUPABASE_URL, SUPABASE_SERVICE_KEY
 *   META_PIXEL_ID, META_CAPI_TOKEN   (kalau order ADSY sudah punya fungsi kirim CAPI, pakai yang itu saja)
 *   META_GRAPH_VERSION     mis. v21.0
 *
 * GANTI nama tabel/kolom di bawah sesuai skema order ADSY:
 *   leads: id, wa, kode_produk, status, created_at, qty, harga, total, metode,
 *          fbp, fbc, ip, user_agent, page_url, nama, kota, botwa_order_id, capi_purchase_at, capi_error
 */

const crypto = require('crypto');

const SB_URL = process.env.SUPABASE_URL;
const SB_KEY = process.env.SUPABASE_SERVICE_KEY;
const sbH = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json' };

const STATUS_SUDAH_FINAL = ['closing', 'batal', 'cancel']; // sesuaikan nilai status di order ADSY

const sha = v => crypto.createHash('sha256').update(String(v).trim().toLowerCase()).digest('hex');

function samakanWA(n) {
  let d = String(n || '').replace(/\D/g, '');
  if (d.startsWith('0')) d = '62' + d.slice(1);
  if (d && !d.startsWith('62')) d = '62' + d;
  return d;
}

function samaSecret(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

async function sbGet(path) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { headers: sbH });
  if (!r.ok) throw new Error(`GET ${path}: ${r.status} ${await r.text()}`);
  return r.json();
}
async function sbPatch(path, body) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, {
    method: 'PATCH', headers: { ...sbH, Prefer: 'return=representation' }, body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`PATCH ${path}: ${r.status} ${await r.text()}`);
  return r.json();
}

async function cariLead(d) {
  // 1) Paling pasti: Order ID dari email form
  if (d.orderadsy_order_id) {
    const rows = await sbGet(`leads?id=eq.${encodeURIComponent(d.orderadsy_order_id)}&limit=1`).catch(() => []);
    if (rows[0]) return rows[0];
  }
  // 2) WA + kode produk, lead terbaru 14 hari terakhir
  const wa = samakanWA(d.wa);
  if (!wa) return null;
  const wa08 = '0' + wa.slice(2);
  const sejak = new Date(Date.now() - 14 * 86400000).toISOString();
  let q = `leads?or=(wa.eq.${wa},wa.eq.${wa08})&created_at=gte.${sejak}&order=created_at.desc&limit=5`;
  if (d.kode_produk) q += `&kode_produk=eq.${encodeURIComponent(d.kode_produk)}`;
  const rows = await sbGet(q);
  // Utamakan yang belum final; kalau semua sudah closing, kembalikan yang terbaru (nanti jadi "already")
  return rows.find(l => !STATUS_SUDAH_FINAL.includes(String(l.status).toLowerCase())) || rows[0] || null;
}

async function kirimCapiPurchase(lead, d) {
  const url = `https://graph.facebook.com/${process.env.META_GRAPH_VERSION || 'v21.0'}/${process.env.META_PIXEL_ID}/events`
    + `?access_token=${encodeURIComponent(process.env.META_CAPI_TOKEN)}`;
  const wa = samakanWA(d.wa || lead.wa);
  const namaDepan = String(d.nama || lead.nama || '').trim().split(/\s+/)[0] || '';
  const kota = String(d.kota || lead.kota || '').toLowerCase().replace(/^(kota|kabupaten|kab\.?)\s+/, '').replace(/[^a-z]/g, '');

  const event = {
    event_name: 'Purchase',
    event_time: Math.floor(new Date(d.closing_at || Date.now()).getTime() / 1000),
    event_id: d.event_id || d.botwa_order_id,          // dedup dengan klik manual
    action_source: 'website',
    event_source_url: lead.page_url || undefined,
    user_data: {
      ph: wa ? [sha(wa)] : undefined,
      fn: namaDepan ? [sha(namaDepan)] : undefined,
      ct: kota ? [sha(kota)] : undefined,
      country: [sha('id')],
      external_id: [sha(lead.id)],
      fbp: lead.fbp || undefined,
      fbc: lead.fbc || undefined,
      client_ip_address: lead.ip || undefined,
      client_user_agent: lead.user_agent || undefined,
    },
    custom_data: {
      currency: 'IDR',
      value: d.harga_produk || d.total || 0,             // samakan dengan nilai yang dipakai tombol Konfirmasi Closing
      num_items: d.qty || 1,
      content_ids: d.kode_produk ? [d.kode_produk] : undefined,
      content_type: 'product',
    },
  };
  const r = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ data: [event] }),
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`CAPI ${r.status}: ${t.slice(0, 300)}`);
  return t;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed' });
  if (!samaSecret(req.headers['x-orderadsy-secret'], process.env.BOTWA_CLOSING_SECRET)) {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }

  const d = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  if (!d.botwa_order_id) return res.status(400).json({ ok: false, error: 'botwa_order_id wajib' });

  try {
    const lead = await cariLead(d);
    if (!lead) return res.status(404).json({ ok: false, status: 'not_found' });

    // Sudah closing (CS klik manual duluan, atau kiriman ulang dari Botwa) → jangan kirim CAPI lagi
    if (STATUS_SUDAH_FINAL.includes(String(lead.status).toLowerCase())) {
      if (!lead.botwa_order_id) await sbPatch(`leads?id=eq.${lead.id}`, { botwa_order_id: d.botwa_order_id }).catch(() => {});
      return res.status(200).json({ ok: true, status: 'already', lead_id: lead.id });
    }

    // Ubah jadi closing, sama kayak tombol "Konfirmasi Closing"
    // Filter status di PATCH = kunci biar dua request barengan ga sama-sama lolos
    const updated = await sbPatch(`leads?id=eq.${lead.id}&status=eq.${encodeURIComponent(lead.status)}`, {
      status: 'closing',
      qty: d.qty,
      harga: d.harga_produk,
      total: d.total,
      metode: d.metode,
      botwa_order_id: d.botwa_order_id,
      closing_at: d.closing_at,
    });
    if (!updated.length) return res.status(200).json({ ok: true, status: 'already', lead_id: lead.id });

    // CAPI Purchase. Kalau gagal, lead tetap closing; catat errornya, jangan balas 5xx.
    try {
      await kirimCapiPurchase(updated[0], d);
      await sbPatch(`leads?id=eq.${lead.id}`, { capi_purchase_at: new Date().toISOString(), capi_error: null });
    } catch (e) {
      console.error('[closing-dari-botwa] CAPI gagal:', e.message);
      await sbPatch(`leads?id=eq.${lead.id}`, { capi_error: e.message.slice(0, 300) }).catch(() => {});
    }

    return res.status(200).json({ ok: true, status: 'closing', lead_id: lead.id });
  } catch (e) {
    console.error('[closing-dari-botwa] error:', e.message);
    return res.status(500).json({ ok: false, error: e.message });
  }
};
