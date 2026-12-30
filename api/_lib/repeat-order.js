/**
 * Repeat order — customer yang sudah pernah closing di chat yang sama boleh order lagi
 * kalau order sebelumnya sudah beres (selesai/terkirim, cancel, retur).
 *
 * Aturan (keputusan Alam, 15 Des 2026):
 *  - Penanda closing lama (state.closed_order_id) TIDAK dilepas, tetap jadi riwayat.
 *  - Order baru di chat yang sama boleh masuk kalau semua order sebelumnya sudah beres,
 *    dan diberi label Repeat Order (orders_new.is_repeat_order + repeat_of_order_id).
 *  - Selama masih ada order yang jalan (pending / dikirim) → tetap dikunci (anti-double).
 *  - Order baru tercatat di state.last_order_id.
 */

const { sbGet } = require('./helpers');

// Status orders_new yang dianggap sudah beres (bukan order yang masih jalan)
const STATUS_BERES = ['selesai', 'delivered', 'diterima', 'cancelled', 'canceled', 'batal', 'retur', 'returned'];
// Status yang menandakan customer benar-benar pernah terima barang → order berikutnya = repeat
const STATUS_TERKIRIM = ['selesai', 'delivered', 'diterima'];
// Status kurir (status_tracking). Paket RTS di data masih berstatus 'dikirim', jadi tracking ikut dibaca.
// UNDELIVERED / DELIVERY PROBLEM tetap dianggap masih jalan (paket bisa dikirim ulang).
const TRACKING_SAMPAI = ['DELIVERED', 'POD', 'PAKET TELAH DITERIMA'];
const TRACKING_SELESAI = [...TRACKING_SAMPAI, 'RTS', 'RETURN TO SHIPPER', 'DELIVERY RETURN',
  'PACKAGE RETURNED TO SELLER', 'RETURNED', 'RETUR', 'CANCELLED', 'CANCELED', 'CNX', 'CSTCNC'];

const norm = s => String(s || '').toLowerCase().trim();
const trk  = o => String(o?.status_tracking || '').toUpperCase().trim();
const orderTerkirim   = o => STATUS_TERKIRIM.includes(norm(o?.status)) || o?.sampai === true || TRACKING_SAMPAI.includes(trk(o));
const orderSudahBeres = o => STATUS_BERES.includes(norm(o?.status)) || orderTerkirim(o) || TRACKING_SELESAI.includes(trk(o));

/**
 * Hitung status repeat dari daftar order (murni, tanpa DB — gampang dites).
 * @param {Array} ordersConv   order di conversation ini (urut terbaru dulu)
 * @param {Array} ordersCust   order customer ini di semua conversation (opsional)
 */
function nilaiRepeat(ordersConv = [], ordersCust = []) {
  const masihJalan = ordersConv.find(o => !orderSudahBeres(o)) || null;
  const semua = [...ordersConv, ...ordersCust.filter(o => !ordersConv.some(c => c.id === o.id))];
  const terkirim = semua.filter(orderTerkirim)
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  return {
    adaOrder:      ordersConv.length > 0,
    masihJalan,                                // order yang belum beres → kunci double closing
    boleh:         !masihJalan,                // boleh bikin order baru di chat ini
    isRepeat:      terkirim.length > 0,        // customer pernah terima barang → label Repeat Order
    orderSebelum:  terkirim[0] || null,        // order terkirim terakhir (sumber alamat & repeat_of_order_id)
  };
}

/**
 * Cek order di conversation (+ customer) → boleh order baru? repeat?
 * Gagal baca DB → anggap TIDAK boleh (aman, perilaku lama).
 */
async function cekRepeatOrder(conversationId, customerId) {
  const sel = 'select=id,status,status_tracking,sampai,alamat,qty,metode,created_at,conversation_id';
  try {
    const ordersConv = conversationId
      ? await sbGet('orders_new', `?conversation_id=eq.${conversationId}&order=created_at.desc&limit=20&${sel}`)
      : [];
    const ordersCust = customerId
      ? await sbGet('orders_new', `?customer_id=eq.${customerId}&order=created_at.desc&limit=20&${sel}`).catch(() => [])
      : [];
    return nilaiRepeat(ordersConv || [], ordersCust || []);
  } catch (e) {
    console.error('[repeat-order] cek gagal:', e.message);
    return { adaOrder: true, masihJalan: { id: null, status: 'unknown' }, boleh: false, isRepeat: false, orderSebelum: null, error: true };
  }
}

/** Tambah label Repeat Order ke payload orders_new (hanya kalau memang repeat). */
function labelRepeat(payload, cek) {
  if (!cek?.isRepeat) return payload;
  return { ...payload, is_repeat_order: true, repeat_of_order_id: cek.orderSebelum?.id || null };
}

/**
 * Chat ini sedang "closing aktif" (bot jangan proses order baru)?
 * closed_order_id tetap ada sebagai riwayat; repeat_order_boleh di-set webhook
 * kalau semua order sebelumnya sudah beres.
 */
function sudahClosingAktif(s) {
  s = s || {};
  // order_jalan_id: aturan tahan order — paket lama masih jalan tapi order baru boleh diproses
  // (database yang menahan), jadi chat ini diperlakukan seperti belum closing.
  return !!(s.order_placed || (s.closed_order_id && !s.repeat_order_boleh && !s.order_jalan_id));
}

/** Update state setelah order baru masuk: penanda lama dipertahankan. */
function stateSetelahOrder(convState, orderId) {
  return {
    closed_order_id:    convState?.closed_order_id || orderId,
    last_order_id:      orderId,
    repeat_order_boleh: false,
  };
}

/**
 * Repeat order: isi ulang wilayah dari alamat order sebelumnya (orders_new.alamat),
 * fallback ke wilayah lama yang disimpan saat chat dibuka ulang (state.prev_wilayah_data).
 * Hanya dipakai kalau wilayah lama valid persis di DB (kelurahan+kecamatan+kabupaten);
 * kalau tidak, alur tanya wilayah biasa jalan seperti dulu.
 * Mutates: customer.alamat (melengkapi field yang kosong saja).
 * @returns {Promise<object|null>} state update yang disimpan, atau null
 */
async function isiUlangWilayahRepeat({ conversation, convState, customer, orderSebelum }) {
  const { validateWilayahDB } = require('./wilayah');
  const { updateConvState } = require('./customer');
  const { sbPatch } = require('./helpers');

  const a = orderSebelum?.alamat || {};
  const pw = convState?.prev_wilayah_data || {};
  const sumber = (a.kecamatan && a.kabupaten) ? a : ((pw.kecamatan && pw.kabupaten) ? pw : null);
  if (!sumber) return null;

  const validasi = await validateWilayahDB({ kelurahan: sumber.kelurahan, kecamatan: sumber.kecamatan, kabupaten: sumber.kabupaten });
  if (!validasi.valid || !validasi.row?.kelurahan) {
    console.log(`[repeat] wilayah order lama tidak valid persis di DB (${[sumber.kelurahan, sumber.kecamatan, sumber.kabupaten].join(', ')}) — pakai alur biasa`);
    return null;
  }
  const wd = validasi.row;
  const wilayah = `${wd.kelurahan}, ${wd.kecamatan}, ${wd.kabupaten}, ${wd.provinsi}`;
  const jalan = a.jalan || convState?.prev_alamat || null;
  const upd = {
    wilayah_data: wd,
    wilayah,
    waiting_for_location: false,
    proposed_wilayah: null,
    pending_kecamatan: null,
    repeat_alamat_dari_order: orderSebelum?.id || null,
    ...(jalan && !convState?.alamat ? { alamat: jalan } : {}),
  };
  await updateConvState(conversation.id, upd);

  // Lengkapi customers.alamat (jalan, kodepos, wilayah) dari order lama — hanya field yang kosong
  if (customer?.id) {
    const lama = customer.alamat || {};
    const tambahan = {};
    for (const [k, v] of Object.entries({ jalan: a.jalan, kelurahan: wd.kelurahan, kecamatan: wd.kecamatan, kabupaten: wd.kabupaten, provinsi: wd.provinsi, kodepos: a.kodepos })) {
      if (v && !lama[k]) tambahan[k] = v;
    }
    if (Object.keys(tambahan).length) {
      const alamatBaru = { ...lama, ...tambahan };
      await sbPatch('customers', `?id=eq.${customer.id}`, { alamat: alamatBaru }).catch(() => {});
      customer.alamat = alamatBaru;
    }
  }
  console.log(`[repeat] ✅ Wilayah diisi ulang dari order ${orderSebelum?.id || '(state lama)'}: ${wilayah}`);
  return upd;
}

module.exports = {
  isiUlangWilayahRepeat,
  STATUS_BERES, orderSudahBeres, orderTerkirim, nilaiRepeat, cekRepeatOrder, labelRepeat,
  sudahClosingAktif, stateSetelahOrder,
};
