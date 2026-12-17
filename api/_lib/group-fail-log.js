/**
 * Catat kirim WA ke GRUP (@g.us) yang gagal ke tabel wa_gagal_kirim.
 * Dibaca bot grup di VPS untuk alert ke grup transfer (khusus user Adsy).
 *
 * Tidak pernah throw: kalau pencatatan gagal, cukup console.error.
 */

const SUPABASE_URL         = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;

function isGroupJid(jid) {
  return typeof jid === 'string' && jid.trim().endsWith('@g.us');
}

async function fetchT(url, options, ms) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(t);
  }
}

const sbH = () => ({
  'Content-Type': 'application/json',
  'apikey': SUPABASE_SERVICE_KEY,
  'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
});

function potong(teks, max) {
  if (teks == null) return null;
  // Array.from supaya emoji (surrogate pair) tidak terpotong setengah
  return Array.from(String(teks)).slice(0, max).join('');
}

/**
 * @param {object} p
 * @param {string} p.sessionId  wa_session_id (nomor CS pengirim)
 * @param {string} p.groupJid   JID grup tujuan
 * @param {string} [p.route]    asal pemanggil, mis. 'send', 'qc-transfer'
 * @param {number} [p.status]   HTTP status dari Baileys (kalau ada)
 * @param {string} [p.alasan]   pesan error
 * @param {string} [p.message]  isi pesan (disimpan 120 karakter pertama)
 * @param {string} [p.userId]   kalau sudah diketahui
 */
async function logGroupSendFail(p = {}) {
  try {
    if (!isGroupJid(p.groupJid)) return;
    if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) return;

    let userId = p.userId || null;
    let csNama = null;
    let csPhone = null;
    if (p.sessionId) {
      const r = await fetchT(
        `${SUPABASE_URL}/rest/v1/products?wa_session_id=eq.${encodeURIComponent(p.sessionId)}&select=user_id,persona_cs_nama,wa_phone&limit=1`,
        { headers: sbH() }, 5000
      ).catch(() => null);
      const rows = r && r.ok ? await r.json().catch(() => []) : [];
      if (rows[0]) {
        userId  = userId || rows[0].user_id || null;
        csNama  = rows[0].persona_cs_nama || null;
        csPhone = rows[0].wa_phone || null;
      }
    }

    const res = await fetchT(`${SUPABASE_URL}/rest/v1/wa_gagal_kirim`, {
      method: 'POST',
      headers: { ...sbH(), 'Prefer': 'return=minimal' },
      body: JSON.stringify({
        user_id: userId,
        session_id: p.sessionId || null,
        cs_nama: csNama,
        cs_phone: csPhone,
        group_jid: p.groupJid.trim(),
        route: p.route || null,
        status: Number.isFinite(p.status) ? p.status : null,
        alasan: potong(p.alasan, 300),
        pesan_awal: potong(p.message, 120),
      }),
    }, 5000);
    if (!res.ok) console.error('[group-fail-log] insert gagal:', res.status, await res.text().catch(() => ''));
  } catch (e) {
    console.error('[group-fail-log] error:', e.message);
  }
}

module.exports = { logGroupSendFail, isGroupJid };
