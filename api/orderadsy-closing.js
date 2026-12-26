/**
 * /api/orderadsy-closing — sapu antrean closing Botwa → order ADSY
 *
 *   GET  (crontab VPS, header Authorization: Bearer CRON_SECRET) → kirim order yang masih antri / retry yang gagal
 *   POST { order_id, ulang? } (header x-cron-secret atau Bearer CRON_SECRET) → kirim satu order sekarang.
 *        ulang:true = set balik ke 'antri' dulu (buat kirim ulang order yang tidak_ketemu / gagal_permanen).
 *
 * Kalau ORDERADSY_CLOSING_URL / ORDERADSY_CLOSING_SECRET belum diisi, endpoint ini langsung selesai tanpa query DB.
 */

const { sbPatch } = require('./_lib/helpers');
const { kirimClosing, sapuAntrean, aktif } = require('./_lib/orderadsy');

const CRON_SECRET = process.env.CRON_SECRET;

module.exports = async function handler(req, res) {
  const auth = req.headers.authorization || '';
  const xSecret = req.headers['x-cron-secret'] || '';
  const boleh = CRON_SECRET && (auth === `Bearer ${CRON_SECRET}` || xSecret === CRON_SECRET);
  if (!boleh) return res.status(401).json({ error: 'unauthorized' });

  if (!aktif()) return res.status(200).json({ ok: true, skipped: 'ORDERADSY_CLOSING_URL/SECRET belum diisi' });

  try {
    if (req.method === 'GET') {
      const hasil = await sapuAntrean(20);
      return res.status(200).json({ ok: true, ...hasil });
    }

    if (req.method === 'POST') {
      const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      const orderId = String(body.order_id || '').trim();
      if (!/^[0-9a-f-]{36}$/i.test(orderId)) return res.status(400).json({ error: 'order_id tidak valid' });
      if (body.ulang) {
        await sbPatch('orders_new', `?id=eq.${orderId}`, { orderadsy_status: 'antri', orderadsy_note: 'kirim ulang manual' });
      }
      const hasil = await kirimClosing(orderId);
      return res.status(200).json({ ok: true, ...hasil });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (e) {
    console.error('[orderadsy-closing] error:', e.message);
    return res.status(500).json({ error: e.message });
  }
};
