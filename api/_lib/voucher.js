/**
 * Voucher — detect, validate, apply, redeem spin wheel voucher codes
 */

const { sbGet, sbPatch } = require('./helpers');

const VOUCHER_PATTERN = /\bTA-[A-Z0-9]{6}\b/;
const VOUCHER_EXPIRY_DAYS = 30;

/* ── Detect voucher code in message ── */
function detectVoucher(message) {
  const match = (message || '').match(VOUCHER_PATTERN);
  return match ? match[0] : null;
}

/* ── Validate voucher — check exists, not expired, not redeemed, match customer phone ── */
async function validateVoucher(code, customerPhone) {
  if (!code) return { valid: false, error: 'Kode voucher kosong' };

  const rows = await sbGet('spin_results',
    `?prize_code=eq.${encodeURIComponent(code)}&limit=1`
  ).catch(() => []);

  if (!rows.length) return { valid: false, error: 'Kode voucher tidak ditemukan' };

  const v = rows[0];

  // Check expired (30 days from created_at)
  const expiry = new Date(v.created_at);
  expiry.setDate(expiry.getDate() + VOUCHER_EXPIRY_DAYS);
  if (new Date() > expiry) return { valid: false, error: 'Voucher sudah expired', voucher: v };

  // Check already redeemed
  if (v.redeemed_at) return { valid: false, error: 'Voucher sudah pernah digunakan', voucher: v };

  // Check customer phone match — normalize both
  const normalize = (p) => (p || '').replace(/\D/g, '').replace(/^0/, '62').replace(/^\+/, '');
  if (v.customer_phone && customerPhone) {
    const vPhone = normalize(v.customer_phone);
    const cPhone = normalize(customerPhone);
    if (vPhone && cPhone && !vPhone.endsWith(cPhone.slice(-10)) && !cPhone.endsWith(vPhone.slice(-10))) {
      return { valid: false, error: 'Voucher ini bukan milik kamu kak', voucher: v };
    }
  }

  return { valid: true, voucher: v };
}

/* ── Parse discount from prize name ── */
function parseVoucherDiscount(prizeName) {
  if (!prizeName) return { type: 'none', value: 0 };
  const name = prizeName.toLowerCase();

  // Gratis ongkir → 100% off
  if (/gratis\s*ongkir/i.test(name)) return { type: 'gratis_ongkir', value: 0 };

  // Potongan ongkir Rp X
  const potMatch = name.match(/potongan\s*ongkir.*?(\d[\d.]*)/);
  if (potMatch) {
    const val = parseInt(potMatch[1].replace(/\./g, '')) || 0;
    // "5rb" → 5000, "10rb" → 10000
    const rbMatch = name.match(/(\d+)\s*r(?:ibu|b)/i);
    if (rbMatch) return { type: 'potongan_ongkir', value: parseInt(rbMatch[1]) * 1000 };
    return { type: 'potongan_ongkir', value: val };
  }

  // Diskon X%
  const pctMatch = name.match(/diskon\s*(\d+)\s*%/i);
  if (pctMatch) return { type: 'diskon_persen', value: parseInt(pctMatch[1]) };

  // Hadiah produk → manual handling by admin
  if (/hadiah\s*produk/i.test(name)) return { type: 'hadiah_produk', value: 0 };

  // Belum beruntung / coba lagi
  if (/belum beruntung|coba lagi/i.test(name)) return { type: 'none', value: 0 };

  return { type: 'unknown', value: 0 };
}

/* ── Apply voucher discount to ongkir ── */
function applyVoucherToOngkir(ongkirPromo, prizeName) {
  const disc = parseVoucherDiscount(prizeName);
  switch (disc.type) {
    case 'gratis_ongkir':
      return 0;
    case 'potongan_ongkir':
      return Math.max(0, ongkirPromo - disc.value);
    case 'diskon_persen':
      return Math.max(0, Math.round(ongkirPromo * (1 - disc.value / 100)));
    default:
      return ongkirPromo; // no discount
  }
}

/* ── Redeem voucher — mark as used ── */
async function redeemVoucher(code, orderId) {
  try {
    await sbPatch('spin_results', `?prize_code=eq.${encodeURIComponent(code)}`, {
      redeemed_at: new Date().toISOString(),
      redeemed_order_id: orderId || null,
    });
    console.log(`[voucher] Redeemed ${code} for order ${orderId}`);
    return true;
  } catch (e) {
    console.error(`[voucher] Redeem error: ${e.message}`);
    return false;
  }
}

/* ── Get active (unredeemed) voucher for customer phone ── */
async function getActiveVoucher(customerPhone) {
  if (!customerPhone) return null;
  const normalize = (p) => (p || '').replace(/\D/g, '').replace(/^0/, '62').replace(/^\+/, '');
  const phone = normalize(customerPhone);
  if (!phone) return null;

  // Cari voucher yang belum redeemed & belum expired
  const rows = await sbGet('spin_results',
    `?redeemed_at=is.null&customer_phone=like.*${phone.slice(-10)}*&order=created_at.desc&limit=5`
  ).catch(() => []);

  for (const v of rows) {
    const expiry = new Date(v.created_at);
    expiry.setDate(expiry.getDate() + VOUCHER_EXPIRY_DAYS);
    if (new Date() <= expiry && !/belum beruntung|coba lagi/i.test(v.prize_name)) {
      return v;
    }
  }
  return null;
}

module.exports = {
  VOUCHER_PATTERN,
  detectVoucher,
  validateVoucher,
  parseVoucherDiscount,
  applyVoucherToOngkir,
  redeemVoucher,
  getActiveVoucher,
};
