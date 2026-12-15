/**
 * Order processing — handleCODClosing, getOrderNumber, buildClosingMessage, buildCustomerConfirmMsg
 */

const { sbGet, sbPost, sbPatch } = require('./helpers');
const { callClaude } = require('./ai');
const { sendWA } = require('./send');
const { updateConvState, saveMessage } = require('./customer');
const { redeemVoucher } = require('./voucher');
const { cekRepeatOrder, labelRepeat, stateSetelahOrder } = require('./repeat-order');
const { sedangDitahan, pesanClosingUntuk, orderBaruSamaChat, skemaTahanAda, PESAN_CLOSING_DITAHAN } = require('./tahan-order');

/* ── GET ORDER NUMBER ────────────────────────────────────── */
async function getOrderNumber(userId) {
  const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  const rows = await sbGet('conversations',
    `?user_id=eq.${userId}&status=eq.selesai&last_msg_at=gte.${today}T00:00:00Z&select=id`
  ).catch(() => []);
  return rows.length + 1; // +1 karena yang sekarang baru mau di-close
}

/* ── BUILD CLOSING RECAP MESSAGE ─────────────────────────── */
function buildClosingMessage({ nomorUrut, customer, alamat, ongkir, product, keluhan, metode, qty, csNama, repeatOrder, ditahan = null }) {
  const h          = ongkir?.harga      || 0;
  const ongkirAsli = ongkir?.ongkirAsli || 0;
  const ongkirPromo= ongkir?.ongkirPromo|| 0;
  const potongan   = ongkirAsli - ongkirPromo;
  const feeCOD     = ongkir?.feeCOD    || 0;
  const diskon     = 0;
  const ekspLabel  = (ongkir?.ekspedisi || 'KURIR').toUpperCase();
  const area       = ongkir?.area || {};
  const isCOD      = (metode || '').toLowerCase() !== 'transfer';
  const total      = isCOD ? (h + ongkirPromo + feeCOD) : (h + ongkirPromo);
  const no         = String(nomorUrut).padStart(2, '0');
  const cs         = (csNama || 'CS').toUpperCase();

  const formula = isCOD
    ? `${h}+${ongkirPromo}+${feeCOD}=${total}`
    : `${h}+${ongkirPromo}=${total}`;

  return `No. ${no}. ${ekspLabel}-MENG

Nama   : ${(customer?.nama || '').toUpperCase()}
No. Hp : ${customer?.wa_number || ''}
Alamat : ${(alamat || '-').toUpperCase()}|Pengirim CS ${cs}|${ongkirAsli}|${potongan}|${feeCOD}|${diskon}|${h}

${(area.kelurahan || '').toUpperCase()}
${(area.kecamatan || '').toUpperCase()}
${(area.kota      || '').toUpperCase()}
${(area.provinsi  || '').toUpperCase()}
${area.kodePos    || ''}

Jumlah pesanan: ${qty} ${(product?.nama || 'PRODUK').toUpperCase()}
Pembayaran: ${isCOD ? `COD ${ekspLabel}-MENG` : 'TRANSFER'}
Total pembayaran: ${formula}

${(product?.nama || 'PRODUK').toUpperCase()} ${qty} CS ${cs}

KELUHAN: ${keluhan || 'tidak disebutkan'}${repeatOrder ? '\n\n🔁 REPEAT ORDER' : ''}${ditahan ? `\n\n⏸️ DITAHAN, JANGAN INPUT RESI: ${ditahan.ditahan_alasan || 'order dobel'}` : ''}`.trim();
}

/* ── BUILD CUSTOMER CONFIRM MESSAGE ──────────────────────── */
function buildCustomerConfirmMsg({ customer, alamat, area, qty, productNama, satuan, isCOD, ekspLabel, harga, ongkirAsli, ongkirPromo, feeCOD, rekening }) {
  const satuanLabel = satuan || 'pcs';
  const h  = harga       || 0;
  const op = ongkirPromo || 0;
  const oa = ongkirAsli  || op;
  const fc = isCOD ? (feeCOD || 0) : 0;
  const total = h + op + fc;
  // Untuk COD: gabungkan ongkir + fee COD jadi 1 angka "ongkir"
  const ongkirTampil = isCOD ? (op + fc) : op;
  const ongkirAsliTampil = isCOD ? (oa + fc) : oa;
  const adaDiskonOngkir = ongkirAsliTampil > 0 && ongkirAsliTampil > ongkirTampil;

  const ongkirStr = adaDiskonOngkir
    ? `~Rp ${ongkirAsliTampil.toLocaleString('id-ID')}~ Rp ${ongkirTampil.toLocaleString('id-ID')}`
    : `Rp ${ongkirTampil.toLocaleString('id-ID')}`;

  const fmt = (n) => `Rp ${n.toLocaleString('id-ID')}`;

  // Kalau Transfer, langsung tampilin rekening di konfirmasi
  const rekeningBlock = (!isCOD && rekening)
    ? `\n\nSilakan transfer ke:\n${rekening}\n\nKalau sudah transfer, kirim bukti TF-nya ya kak 🙏`
    : '';

  return `✅ *Konfirmasi Order ${productNama || 'Produk'}*

*Nama:* ${customer?.nama || '-'}
*No. HP:* ${customer?.wa_number || '-'}
*Alamat:* ${alamat || '-'}

*Kelurahan/Desa:* ${area?.kelurahan || '-'}
*Kecamatan:* ${area?.kecamatan || '-'}
*Kabupaten:* ${area?.kota || '-'}
*Provinsi:* ${area?.provinsi || '-'}
*Kode Pos:* ${area?.kodePos || '-'}

*Jumlah Pesanan:* ${qty} ${satuanLabel} ${productNama || '-'}
*Harga Produk:* ${fmt(h)}
*Ongkir:* ${ongkirStr}${adaDiskonOngkir ? ` 🎉` : ''}
*Pembayaran:* ${isCOD ? 'COD' : 'Transfer'} ${ekspLabel}
*Total Pembayaran:* ${fmt(total)}${rekeningBlock}

Sudah bener kak? 😊`;
}

/* ── HANDLE COD CLOSING ──────────────────────────────────── */
async function handleCODClosing({ conversation, convState, customer, product, userId, waSession, reply_jid, wa_number, userGroupJid, aiKey, aiBase, aiFallback, req, res, pesanCustomer = '' }) {
  const nomorUrutClosing = await getOrderNumber(userId);
  await sbPatch('conversations', `?id=eq.${conversation.id}`, { status: 'selesai' });
  await updateConvState(conversation.id, { awaiting_order_confirm: false, order_placed: true });

  // Pengaman marker/klik dobel: order di chat ini yang baru masuk beberapa menit lalu.
  // Order kedua yang memang baru (paket lama masih jalan) TIDAK ditolak lagi: tetap masuk,
  // lalu database menahannya (sql/2026-12-16-tahan-order-blacklist-cod.sql, Alam: "Pakai aturan baru").
  const dobel = await orderBaruSamaChat(conversation.id);
  if (dobel) {
    console.warn(`[closing] Order conv ${conversation.id} baru saja masuk (${dobel.id}) — skip insert & recap (dobel)`);
    return { action: 'order_already_exists', orderId: dobel.id };
  }
  const cekRepeat = await cekRepeatOrder(conversation.id, customer?.id);
  if (cekRepeat.masihJalan && !(await skemaTahanAda())) {
    // Migration tahan order belum jalan → perilaku lama: tolak order kedua di chat ini
    console.warn(`[closing] Order untuk conv ${conversation.id} masih jalan (${cekRepeat.masihJalan.id}) & kolom ditahan belum ada — skip insert`);
    return { action: 'order_already_exists', orderId: cekRepeat.masihJalan.id };
  }
  if (cekRepeat.isRepeat) console.log(`[closing] Repeat order — conv ${conversation.id}, order sebelumnya ${cekRepeat.orderSebelum?.id}`);

  // Insert orders_new
  let insertedOrderId = null, insertedOrder = null;
  try {
    const snap       = convState.order_snapshot || {};
    const ongkirSnap = convState.ongkir || {};
    const alamatSnap = {
      jalan:      snap.alamat       || convState.alamat              || '',
      kelurahan:  ongkirSnap.area?.kelurahan || customer.alamat?.kelurahan || '',
      kecamatan:  ongkirSnap.area?.kecamatan || customer.alamat?.kecamatan || '',
      kabupaten:  ongkirSnap.area?.kota      || customer.alamat?.kabupaten || '',
      provinsi:   ongkirSnap.area?.provinsi  || customer.alamat?.provinsi  || '',
      kodepos:    ongkirSnap.area?.kodePos   || customer.alamat?.kodepos   || '',
      ...(ongkirSnap.mengantar_dest_id ? { mengantar_dest_id: ongkirSnap.mengantar_dest_id } : {}),
    };
    const insertedRows = await sbPost('orders_new', labelRepeat({
      user_id:           userId,
      customer_id:       customer.id,
      conversation_id:   conversation.id,
      product_id:        product?.id || null,
      metode:            (snap.metode || convState.metode_bayar || 'cod').toLowerCase(),
      qty:               parseInt(snap.qty || convState.qty || 1),
      harga:             snap.harga        || product?.harga || 0,
      ongkir:            snap.ongkirAsli   || ongkirSnap.ongkirAsli   || 0,
      ongkir_after_promo: snap.ongkirPromo ?? ongkirSnap.ongkirPromo ?? 0,
      fee_cod:           snap.feeCOD       || ongkirSnap.feeCOD       || 0,
      total:             snap.total        || (() => {
        const h = snap.harga || product?.harga || 0;
        const op = snap.ongkirPromo ?? ongkirSnap.ongkirPromo ?? 0;
        const fc = snap.feeCOD || ongkirSnap.feeCOD || 0;
        const cod = (snap.metode || '').toLowerCase() !== 'transfer';
        return cod ? h + op + fc : h + op;
      })(),
      ekspedisi:         snap.ekspedisi    || ongkirSnap.ekspedisi    || '',
      alamat:            alamatSnap,
      keluhan:           snap.keluhan      || convState.keluhan        || '',
      status:            'pending',
      customer_nama:     customer.nama     || '',
      customer_phone:    (customer.wa_number || '').replace(/^62/, '0'),
      product_nama:      product?.nama     || '',
      berat_gram:        product?.berat_gram || 0,
    }, cekRepeat));
    insertedOrder   = insertedRows?.[0] || null;
    insertedOrderId = insertedOrder?.id || null;
    console.log(`[closing] Insert orders_new OK — conv ${conversation.id}, order_id: ${insertedOrderId}${sedangDitahan(insertedOrder) ? ` (DITAHAN: ${insertedOrder.ditahan_tahap})` : ''}`);
  } catch(e) {
    console.error('[closing] Gagal insert orders_new:', e.message);
  }
  const ditahan = sedangDitahan(insertedOrder);

  // Pesan closing ke customer — order ditahan: "sudah kami catat, admin konfirmasi dulu"
  let closingCustomer = null, sudahDitanya = false;
  if (ditahan) {
    const c = await pesanClosingUntuk(insertedOrder).catch(() => ({ pesan: PESAN_CLOSING_DITAHAN, sudahDitanya: false }));
    closingCustomer = c.pesan; sudahDitanya = c.sudahDitanya;
  } else {
    const keluhanSnap = convState.order_snapshot?.keluhan || convState.keluhan || '';
    const namaSnap    = customer?.nama || 'kak';
    // Pesan terakhir customer bisa berisi pertanyaan / permintaan ("berapa hari sampai", "jangan sampai
    // kotaknya peot") → dijawab di pesan penutup, jangan cuma ucapan terima kasih.
    const potong = (t, n) => Array.from(String(t || '')).slice(0, n).join('');
    const pesanTerakhir = potong(pesanCustomer, 300).trim();
    const keluhanDiketahui = keluhanSnap && !/belum disebutkan|tidak diketahui|^-$/i.test(keluhanSnap);
    const snapAreaClosing = convState.order_snapshot?.area || convState.ongkir?.area || {};
    const infoKirim = [
      snapAreaClosing.kota || snapAreaClosing.kabupaten ? `Tujuan: ${[snapAreaClosing.kecamatan, snapAreaClosing.kota || snapAreaClosing.kabupaten, snapAreaClosing.provinsi].filter(Boolean).join(', ')}` : '',
      product?.asal_pengiriman ? `Dikirim dari: ${product.asal_pengiriman}` : '',
      (convState.order_snapshot?.ekspedisi || convState.ongkir?.ekspedisi) ? `Kurir: ${convState.order_snapshot?.ekspedisi || convState.ongkir?.ekspedisi}` : '',
    ].filter(Boolean).join('\n');
    const closingPrompt = `Buat pesan penutup WhatsApp yang hangat dan personal untuk customer yang baru saja order.
Nama customer: ${namaSnap}
Keluhan/kondisi customer: ${keluhanDiketahui ? keluhanSnap : 'tidak diketahui'}
${pesanTerakhir ? `Pesan terakhir customer: "${pesanTerakhir}"\n` : ''}${infoKirim ? `${infoKirim}\n` : ''}Info produk (pakai hanya kalau perlu untuk menjawab pertanyaan customer):
${potong(product?.product_knowledge, 1500) || '(tidak ada)'}

Isi pesan:
1. Kalau pesan terakhir customer berisi pertanyaan atau permintaan (misal lama pengiriman, minta packing aman), JAWAB DULU dengan singkat dan jujur pakai info di atas. Kalau infonya tidak ada, bilang akan kami sampaikan ke tim pengiriman. Jangan mengarang angka.
2. Konfirmasi pesanan sedang diproses
3. ${keluhanDiketahui ? 'Doakan kesembuhan customer sesuai keluhannya (natural, tidak lebay)' : 'Keluhan tidak diketahui: jangan doakan kesembuhan atau sebut sakit'}
4. Bilang akan dikabari kalau sudah dikirim
5. Ucapan terima kasih

Gaya: hangat, santai, WhatsApp, 3-5 kalimat. Gunakan "kak". Jangan pakai bullet point.`;
    try {
      closingCustomer = await callClaude(
        'Kamu CS herbal yang hangat dan peduli. Balas singkat, natural, gaya WA.',
        [{ role: 'user', content: closingPrompt }],
        'claude-haiku-5-5',
        aiKey, aiBase, aiFallback
      );
    } catch(e) { closingCustomer = null; }
  }
  if (!closingCustomer) {
    closingCustomer = `Siap kak! Pesanan sedang kami proses 🚀\n\nNanti kami kabarin kalau barang udah dikirim ya kak.\nTerima kasih sudah belanja! 🙏`;
  }
  const { wamid: wamid_cl } = await sendWA(waSession, reply_jid, closingCustomer).catch(()=>({}));
  await saveMessage(conversation.id, 'ai', closingCustomer, wamid_cl);

  if (ditahan) {
    // Kabari grup CS (QC → grup utama) + catat pertanyaan ke pembeli kalau sudah ditanya di closing
    const { setelahOrderMasuk } = require('./tahan-order');
    // Recap grup utama sudah bawa label DITAHAN → notif terpisah hanya kalau grup QC beda
    await setelahOrderMasuk(insertedOrder, { waSession, convId: conversation.id, sudahDitanya, sudahDiGrup: userGroupJid })
      .catch(e => console.error('[closing] notif tahan gagal:', e.message));
  }

  if (insertedOrderId) {
    // Penanda closing lama dipertahankan (riwayat); order terbaru di last_order_id
    await updateConvState(conversation.id, stateSetelahOrder(convState, insertedOrderId)).catch(() => {});
    // Redeem voucher kalau ada
    const activeVoucher = convState.active_voucher;
    if (activeVoucher?.code) {
      await redeemVoucher(activeVoucher.code, insertedOrderId);
      await updateConvState(conversation.id, { active_voucher: null }).catch(() => {});
      console.log(`[closing] Voucher ${activeVoucher.code} redeemed for order ${insertedOrderId}`);
    }
  }

  // Update total_order
  await sbPatch('customers', `?id=eq.${customer.id}`, {
    total_order:   (customer.total_order || 0) + 1,
    last_order_at: new Date().toISOString(),
  }).catch(e => console.error('[closing] Gagal update total_order:', e.message));

  // ── Fire-and-forget: catatan, recap grup, validate — tidak perlu di-await ──
  // Generate catatan (background — tidak block response)
  (async () => {
    try {
      const snap        = convState.order_snapshot || {};
      const keluhan     = snap.keluhan  || convState.keluhan  || '-';
      const metode      = snap.metode   || convState.metode_bayar || '-';
      const wilayah     = convState.wilayah || '-';
      const kurir       = snap.ekspedisi || convState.ongkir?.ekspedisi || '-';
      const catatanLama = customer.catatan || '';
      const orderKe     = (customer.total_order || 0) + 1;
      const catatanPrompt = `Buat catatan singkat (1-2 kalimat, max 150 karakter) untuk database CRM customer herbal.
Data order:
- Keluhan: ${keluhan}
- Metode bayar: ${metode}
- Kurir: ${kurir}
- Wilayah: ${wilayah}
- Order ke: ${orderKe}
${catatanLama ? `- Catatan sebelumnya: ${catatanLama}` : ''}

Format: langsung isinya saja, tanpa label/prefix. Fokus pada keluhan, preferensi kurir/bayar, dan info unik yang berguna untuk order berikutnya.`;
      const catatanBaru = await callClaude('Kamu asisten CRM. Buat catatan singkat dan padat.', [{ role: 'user', content: catatanPrompt }], 'claude-haiku-5-5', aiKey, aiBase, aiFallback);
      if (catatanBaru) {
        const catatanFinal = catatanLama ? `[Order ${orderKe}] ${catatanBaru.trim()}\n---\n${catatanLama}` : `[Order ${orderKe}] ${catatanBaru.trim()}`;
        await sbPatch('customers', `?id=eq.${customer.id}`, { catatan: catatanFinal }).catch(e => console.error('[closing] Gagal save catatan:', e.message));
      }
    } catch(e) { console.error('[closing] Generate catatan error:', e.message); }
  })();

  // Recap ke grup (background)
  if (userGroupJid) {
    (async () => {
      try {
        const snap      = convState.order_snapshot || {};
        const ongkirSnap = convState.ongkir || {};
        const csNama    = product?.persona_cs_nama || 'CS';
        const closingMsg = buildClosingMessage({
          nomorUrut: nomorUrutClosing, customer,
          alamat:  snap.alamat  || convState.alamat || '-',
          ongkir:  ongkirSnap, product,
          keluhan: snap.keluhan || convState.keluhan || '-',
          metode:  snap.metode  || convState.metode_bayar || 'COD',
          qty:     parseInt(snap.qty || convState.qty || 1), csNama,
          repeatOrder: !!cekRepeat.isRepeat,
          ditahan: ditahan ? insertedOrder : null,
        });
        await sendWA(waSession, userGroupJid, closingMsg, true);
        console.log(`Recap order #${nomorUrutClosing} terkirim ke grup`);
      } catch(e) { console.error('Send recap ke grup error:', e.message); }
    })();
  }

  // Trigger validation (already fire-and-forget)
  if (insertedOrderId) {
    const validateUrl = `https://${req.headers.host}/api/validate-order`;
    fetch(validateUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-cron-secret': process.env.CRON_SECRET || '' },
      body: JSON.stringify({ order_id: insertedOrderId }),
    }).catch(e => console.error('[validate-trigger] Fire-and-forget error:', e.message));
  }

  console.log(`Order confirmed oleh customer ${wa_number} — percakapan ditutup`);
  return { action: 'order_closed', orderId: insertedOrderId };
}

module.exports = {
  getOrderNumber,
  buildClosingMessage,
  buildCustomerConfirmMsg,
  handleCODClosing,
};
