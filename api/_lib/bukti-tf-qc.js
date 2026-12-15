/**
 * QC Transfer — masukkan bukti TF ke antrian transfer_qc + notif ke grup QC.
 *
 * Dipanggil dari webhook-baileys SEBELUM debounce. Alasannya: kalau customer kirim
 * bukti TF lalu langsung kirim pesan susulan (mis. "Done"), request gambar akan
 * di-skip oleh debounce. Debounce hanya boleh skip balasan AI, bukan QC-nya.
 */
const { SUPABASE_URL, SUPABASE_SERVICE_KEY, sbGet, sbPost, sbPatch } = require('./helpers');
const { updateConvState } = require('./customer');
const { resolveHargaBundling } = require('./wilayah');
const { sendWA } = require('./send');
const { sudahClosingAktif } = require('./repeat-order');

// Awalan teks pesan customer yang disimpan webhook untuk gambar bukti TF
const BUKTI_TF_MSG_PREFIX = '[Gambar terkirim — Bukti TF';

function rekeningStatusLabel(imageAnalysis) {
  return imageAnalysis?.rekening_cocok === true ? 'COCOK ✅'
    : imageAnalysis?.rekening_cocok === false ? 'TIDAK COCOK ⚠️'
    : 'tidak terbaca ❓';
}

function isTransferMetode(m) {
  const v = String(m || '').trim().toLowerCase();
  return v === 'tf' || v.startsWith('transfer');
}

// Metode bayar pesanan yang sedang berjalan: ringkasan order (order_snapshot) lebih baru dari
// metode_bayar (metode_bayar hanya diisi sekali, tidak ikut berubah kalau customer ganti metode).
function metodeBayarAktif(convState) {
  const s = convState || {};
  return s.order_snapshot?.metode || s.metode_bayar || '';
}

// Gambar gagal download / gagal dibaca → hanya masuk QC kalau memang sedang menunggu bukti TF,
// atau pesanannya bayar Transfer (bot bisa kasih rekening di obrolan biasa tanpa lewat
// konfirmasi order, jadi awaiting_bukti_tf belum terpasang).
// Pesanan COD TIDAK masuk QC: foto di chat COD biasanya foto alamat/KTP/produk, bukan bukti TF.
function needsFallbackQC(convState) {
  if (!convState) return false;
  if (convState.awaiting_bukti_tf) return true;
  if (convState.order_snapshot) return isTransferMetode(metodeBayarAktif(convState));
  return isTransferMetode(convState.metode_bayar) && !sudahClosingAktif(convState);
}

// ── Bukti TF ulang setelah pembayaran di-ACC ─────────────────────────────
// Aturan: 1 notif grup QC per pembayaran. Kalau pembayaran conversation ini sudah di-ACC
// (atau sudah ada order Transfer aktif), bukti TF berikutnya TIDAK bikin QC baru dan TIDAK
// notif grup lagi; fotonya disimpan sebagai bukti tambahan di QC yang sudah di-ACC.
// Pengecualian: chat sedang menunggu bukti TF untuk pesanan baru (awaiting_bukti_tf,
// konfirmasi order, closing manual yang ditahan) → tetap QC baru seperti biasa.
// QC ditolak tidak dihitung: bukti setelah ditolak = bukti perbaikan → QC baru + notif.
const BUKTI_ULANG_WINDOW_DAYS = 7;
const MAX_BUKTI_TAMBAHAN = 10;

function sedangTungguBuktiBaru(convState) {
  const s = convState || {};
  return !!(s.awaiting_bukti_tf || s.awaiting_order_confirm || s.awaiting_order_correction || s.manual_order_pending);
}

// Pesanan di chat ini sudah closing & tidak sedang menunggu bukti TF baru (dipakai untuk hint AI)
function pesananSudahLunas(convState) {
  const s = convState || {};
  return sudahClosingAktif(s) && !s.awaiting_qc_tf && !sedangTungguBuktiBaru(s);
}

/**
 * Cari pembayaran Transfer yang sudah di-ACC untuk conversation ini (7 hari terakhir).
 * @returns {Promise<null | {qc: object|null, orderId: string|null}>} null = belum ada → QC baru
 */
async function findPembayaranSudahAcc(conversationId, convState) {
  if (!conversationId || sedangTungguBuktiBaru(convState)) return null;
  const since = new Date(Date.now() - BUKTI_ULANG_WINDOW_DAYS * 864e5).toISOString();
  const qcRows = await sbGet('transfer_qc',
    `?conversation_id=eq.${conversationId}&qc_status=eq.approved&qc_at=gte.${since}&order=qc_at.desc&limit=1`
  ).catch(() => []);
  if (qcRows.length) return { qc: qcRows[0], orderId: convState?.last_order_id || convState?.closed_order_id || null };

  // Order Transfer yang dibuat tanpa QC (mis. diinput manual CS)
  const orders = await sbGet('orders_new',
    `?conversation_id=eq.${conversationId}&created_at=gte.${since}&order=created_at.desc&limit=5&select=id,metode,status`
  ).catch(() => []);
  const tf = orders.find(o => isTransferMetode(o.metode)
    && !['cancelled', 'canceled', 'batal', 'retur'].includes(String(o.status || '').toLowerCase()));
  return tf ? { qc: null, orderId: tf.id } : null;
}

/**
 * Simpan bukti TF ulang sebagai bukti tambahan (tanpa QC baru, tanpa notif grup).
 * QC approved → transfer_qc.order_snapshot.bukti_tambahan; kalau cuma ada order →
 * conversations.state.bukti_tf_tambahan. Gagal simpan tidak dianggap error (foto tetap ada di chat).
 */
async function simpanBuktiTambahan({ paid, conversation, entry }) {
  try {
    if (paid.qc) {
      const fresh = await sbGet('transfer_qc', `?id=eq.${paid.qc.id}&select=order_snapshot&limit=1`).catch(() => []);
      const snap = (fresh[0] || paid.qc).order_snapshot || {};
      const list = Array.isArray(snap.bukti_tambahan) ? snap.bukti_tambahan : [];
      await sbPatch('transfer_qc', `?id=eq.${paid.qc.id}`, {
        order_snapshot: { ...snap, bukti_tambahan: [...list, entry].slice(-MAX_BUKTI_TAMBAHAN) },
      });
      console.log(`[qc-tf] Bukti TF ulang → bukti tambahan di QC ${paid.qc.id} (sudah ACC), tanpa QC baru & tanpa notif grup`);
    } else {
      const fresh = await sbGet('conversations', `?id=eq.${conversation.id}&select=state&limit=1`).catch(() => []);
      const st = fresh[0]?.state || {};
      const list = Array.isArray(st.bukti_tf_tambahan) ? st.bukti_tf_tambahan : [];
      await updateConvState(conversation.id, { bukti_tf_tambahan: [...list, entry].slice(-MAX_BUKTI_TAMBAHAN) });
      console.log(`[qc-tf] Bukti TF ulang → state.bukti_tf_tambahan (order ${paid.orderId} sudah ada), tanpa QC baru & tanpa notif grup`);
    }
  } catch (e) {
    console.error('[qc-tf] Gagal simpan bukti tambahan:', e.message);
  }
}

/**
 * Simpan QC gagal → kirim peringatan ke grup QC supaya CS proses manual.
 * Tidak pernah throw.
 * @returns {Promise<boolean>} true kalau peringatan terkirim
 */
async function notifyQCFailed({ customer, product, conversation, imageAnalysis, buktiUrl, errorMsg, waSession, qcGroupJid }) {
  if (!qcGroupJid) return false;
  const hp = (customer?.wa_number || '').replace(/^62/, '0');
  const lines = [
    `🚨 *Bukti TF GAGAL masuk QC*`,
    `Nama: ${customer?.nama || '-'}`,
    `HP: ${hp || '-'}`,
    `Produk: ${product?.nama || '-'}`,
    `Nominal: ${imageAnalysis?.nominal || '?'}`,
    `Bank: ${imageAnalysis?.bank || '?'}`,
  ];
  if (buktiUrl) lines.push(`Foto bukti: ${buktiUrl}`);
  lines.push('', `Data QC tidak tersimpan otomatis${errorMsg ? ` (${String(errorMsg).slice(0, 120)})` : ''}.`);
  lines.push(`Tolong CS cek & proses manual. Bot hanya bilang ke customer bahwa bukti sedang dicek manual.`);
  if (conversation?.id) lines.push(`Conv: ${conversation.id}`);
  try {
    await sendWA(waSession, qcGroupJid, lines.join('\n'), true);
    console.log('[qc-tf] Peringatan QC gagal terkirim ke grup QC');
    return true;
  } catch (e) {
    console.error('[qc-tf] Gagal kirim peringatan QC gagal:', e.message);
    return false;
  }
}

/**
 * Bukti TF terbaca (imageAnalysis.is_bukti_tf). Upload gambar, insert/replace pending
 * transfer_qc, set state awaiting_qc_tf, notif grup QC hanya untuk QC baru.
 * Kalau gagal tersimpan: kirim peringatan ke grup QC (notifyQCFailed), return ok:false.
 * @returns {Promise<{ok: boolean, isNewQC?: boolean, sudahAcc?: boolean, orderId?: string|null, alerted?: boolean}>}
 */
async function submitBuktiTfQC({ userId, customer, conversation, product, convState, imageAnalysis, mediaUrl, waSession, qcGroupJid }) {
  const rekStatus = rekeningStatusLabel(imageAnalysis);
  let buktiUrl = null;
  try {
    // Upload bukti TF ke Supabase Storage
    if (mediaUrl && mediaUrl.startsWith('data:image')) {
      const imgMatch = mediaUrl.match(/^data:image\/([a-z0-9]+);base64,/i);
      const ext = imgMatch?.[1] || 'jpeg';
      const imgBuffer = Buffer.from(mediaUrl.replace(/^data:image\/[a-z0-9]+;base64,/i, ''), 'base64');
      const filename = `${conversation.id}_${Date.now()}.${ext}`;

      const uploadRes = await fetch(`${SUPABASE_URL}/storage/v1/object/bukti-tf/${filename}`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
          'Content-Type': `image/${ext}`,
          'x-upsert': 'true',
        },
        body: imgBuffer,
      });
      if (uploadRes.ok) {
        buktiUrl = `${SUPABASE_URL}/storage/v1/object/public/bukti-tf/${filename}`;
        console.log(`[qc-tf] Bukti TF uploaded: ${buktiUrl}`);
      } else {
        console.error(`[qc-tf] Upload gagal: ${await uploadRes.text()}`);
      }
    }

    // Pembayaran chat ini sudah di-ACC → bukti ulang cukup disimpan, tanpa QC baru & tanpa notif grup.
    // QC pending tetap diutamakan (di-update seperti biasa di bawah).
    const pendingQC = await sbGet('transfer_qc', `?conversation_id=eq.${conversation.id}&qc_status=eq.pending&limit=1`).catch(() => []);
    if (!pendingQC.length) {
      const paid = await findPembayaranSudahAcc(conversation.id, convState);
      if (paid) {
        await simpanBuktiTambahan({ paid, conversation, entry: {
          bukti_url: buktiUrl,
          nominal: imageAnalysis.nominal || null,
          bank: imageAnalysis.bank || null,
          tanggal_tf: imageAnalysis.tanggal || null,
          rekening_cocok: imageAnalysis.rekening_cocok ?? null,
          at: new Date().toISOString(),
        } });
        return { ok: true, isNewQC: false, sudahAcc: true, orderId: paid.orderId };
      }
    }

    // Build order snapshot data
    const snap       = convState.order_snapshot || {};
    const ongkirSnap = convState.ongkir || {};
    const qtySnap    = parseInt(snap.qty || convState.qty || 1) || 1;
    const hargaSnap  = snap.harga || resolveHargaBundling(product, qtySnap) || product?.harga || 0;
    // Prioritas: ongkir dari hitungOngkir (sudah include diskon) > snapshot ORDER_CONFIRMED
    const ongkirPromoSnap = ongkirSnap.ongkirPromo ?? snap.ongkirPromo ?? 0;
    const totalSnap  = hargaSnap + ongkirPromoSnap; // Transfer = no feeCOD

    const qcData = {
      user_id:          userId,
      customer_id:      customer?.id || null,
      conversation_id:  conversation.id,
      product_id:       product?.id || null,
      bukti_url:        buktiUrl,
      nominal:          imageAnalysis.nominal || null,
      bank:             imageAnalysis.bank || null,
      tanggal_tf:       imageAnalysis.tanggal || null,
      rekening_tujuan:  imageAnalysis.no_rekening_tujuan || null,
      rekening_cocok:   imageAnalysis.rekening_cocok,
      order_snapshot: {
        ...snap,
        ongkir:    ongkirSnap,
        alamat:    snap.alamat    || convState.alamat    || '',
        keluhan:   snap.keluhan   || convState.keluhan   || '',
        ekspedisi: snap.ekspedisi || ongkirSnap.ekspedisi || '',
        ongkirAsli:   snap.ongkirAsli   || ongkirSnap.ongkirAsli   || 0,
        ongkirPromo:  ongkirPromoSnap,
        harga:        hargaSnap,
        area:         ongkirSnap.area || null,
        mengantar_dest_id: ongkirSnap.mengantar_dest_id || null,
      },
      customer_nama:    customer?.nama || '',
      customer_phone:   (customer?.wa_number || '').replace(/^62/, '0'),
      product_nama:     product?.nama || '',
      qty:              qtySnap,
      total:            totalSnap,
    };

    // Cek apakah sudah ada pending QC untuk conversation ini → replace
    const existingQC = pendingQC;
    const isNewQC = !existingQC.length;

    if (existingQC.length) {
      await sbPatch('transfer_qc', `?id=eq.${existingQC[0].id}`, {
        ...qcData,
        created_at: new Date().toISOString(),
      });
      console.log(`[qc-tf] Updated existing QC ${existingQC[0].id}`);
    } else {
      await sbPost('transfer_qc', qcData);
      console.log(`[qc-tf] Insert transfer_qc OK — conv ${conversation.id}`);
    }

    // Update state: menunggu QC finance (QC sudah tersimpan, jadi gagal di sini tidak dianggap QC gagal)
    await updateConvState(conversation.id, { awaiting_qc_tf: true })
      .catch(e => console.error('[qc-tf] Gagal set awaiting_qc_tf:', e.message));

    // Kirim notif ke grup WA QC — HANYA kalau QC baru (bukan update ulang)
    if (qcGroupJid && isNewQC) {
      const qcNotif = `📋 *Bukti TF Baru*${rekStatus !== 'COCOK ✅' ? ` (rek ${rekStatus})` : ''}\nNama: ${customer?.nama || '-'}\nProduk: ${product?.nama || '-'} x${qtySnap}\nNominal: ${imageAnalysis.nominal || '?'}\nBank: ${imageAnalysis.bank || '?'}\n\nCek & ACC di:\nhttps://csadsy.vercel.app/qc-transfer`;
      await sendWA(waSession, qcGroupJid, qcNotif, true).catch(() => {});
      console.log(`[qc-tf] Notif QC terkirim ke grup QC`);
    } else if (existingQC.length) {
      console.log(`[qc-tf] QC sudah ada (${existingQC[0].id}), skip notif ulang ke grup`);
    }
    return { ok: true, isNewQC };
  } catch (e) {
    console.error('[qc-tf] Error:', e.message);
    const alerted = await notifyQCFailed({
      customer, product, conversation, imageAnalysis, buktiUrl,
      errorMsg: e.message, waSession, qcGroupJid,
    });
    return { ok: false, alerted };
  }
}

/**
 * Gambar gagal download / gagal dibaca AI tapi customer sedang menunggu bukti TF
 * (lihat needsFallbackQC) → masuk QC. Kalau fotonya sempat tersimpan (buktiUrl), foto ikut
 * masuk QC supaya tim bisa cek manual; kalau tidak, QC tanpa gambar.
 * Notif grup QC hanya untuk QC baru; matikan awaiting_order_confirm (order Transfer).
 * @returns {Promise<{ok: boolean, isNewQC?: boolean, sudahAcc?: boolean, orderId?: string|null, alerted?: boolean}>}
 */
async function submitBuktiTfFallbackQC({ userId, customer, conversation, product, convState, buktiUrl = null, waSession, qcGroupJid }) {
  console.log(`[qc-tf-fallback] Gambar tidak terbaca otomatis → insert QC ${buktiUrl ? 'dengan foto chat' : 'tanpa gambar'}`
    + ` (awaiting_bukti_tf=${!!convState.awaiting_bukti_tf}, snapshot=${!!convState.order_snapshot}, metode=${convState.metode_bayar || '-'})`);
  try {
    const pendingQC = await sbGet('transfer_qc', `?conversation_id=eq.${conversation.id}&qc_status=eq.pending&limit=1`).catch(() => []);
    if (!pendingQC.length) {
      const paid = await findPembayaranSudahAcc(conversation.id, convState);
      if (paid) {
        await simpanBuktiTambahan({ paid, conversation, entry: {
          bukti_url: buktiUrl || null,
          tidak_terbaca: true,
          at: new Date().toISOString(),
        } });
        return { ok: true, isNewQC: false, sudahAcc: true, orderId: paid.orderId };
      }
    }

    const snap       = convState.order_snapshot || {};
    const ongkirSnap = convState.ongkir || {};
    const qtySnap    = parseInt(snap.qty || convState.qty || 1) || 1;
    const hargaSnap  = snap.harga || resolveHargaBundling(product, qtySnap) || product?.harga || 0;
    const ongkirPromoSnap = ongkirSnap.ongkirPromo ?? snap.ongkirPromo ?? 0;
    const totalSnap  = hargaSnap + ongkirPromoSnap;

    const qcData = {
      user_id:          userId,
      customer_id:      customer?.id || null,
      conversation_id:  conversation.id,
      product_id:       product?.id || null,
      bukti_url:        buktiUrl || null,
      nominal:          null,
      bank:             null,
      tanggal_tf:       null,
      rekening_tujuan:  null,
      order_snapshot: { ...snap, metode: snap.metode || convState.metode_bayar || 'Transfer', ongkir: ongkirSnap, alamat: snap.alamat || convState.alamat || '', keluhan: snap.keluhan || convState.keluhan || '', ekspedisi: snap.ekspedisi || ongkirSnap.ekspedisi || '', ongkirAsli: snap.ongkirAsli || ongkirSnap.ongkirAsli || 0, ongkirPromo: ongkirPromoSnap, harga: hargaSnap, area: ongkirSnap.area || null, mengantar_dest_id: snap.mengantar_dest_id || ongkirSnap.mengantar_dest_id || null },
      customer_nama:    customer?.nama || '',
      customer_phone:   (customer?.wa_number || '').replace(/^62/, '0'),
      product_nama:     product?.nama || '',
      qty:              qtySnap,
      total:            totalSnap,
      qc_status:        'pending',
      qc_note:          buktiUrl
        ? 'Bukti TF tidak terbaca otomatis — cek foto & nominal manual'
        : 'Bukti TF gagal download — minta customer kirim ulang',
    };

    const existingQC = pendingQC;
    const isNewQC = !existingQC.length;
    if (existingQC.length) {
      // Jangan timpa data bukti TF yang sudah ada (foto, nominal, bank, dst.) dengan null.
      // Kalau QC lama sudah punya foto, catatan "gagal download" juga tidak dipasang.
      const old = existingQC[0];
      const patch = { ...qcData, created_at: new Date().toISOString() };
      for (const k of ['bukti_url', 'nominal', 'bank', 'tanggal_tf', 'rekening_tujuan']) {
        if (old[k] != null && old[k] !== '') delete patch[k];
      }
      if (old.bukti_url) delete patch.qc_note;
      await sbPatch('transfer_qc', `?id=eq.${old.id}`, patch);
      console.log(`[qc-tf-fallback] Updated existing QC ${old.id}${old.bukti_url ? ' (foto lama dipertahankan)' : ''}`);
    } else {
      await sbPost('transfer_qc', qcData);
      console.log(`[qc-tf-fallback] Insert QC ${buktiUrl ? 'dengan foto chat' : 'tanpa gambar'} OK`);
    }

    // Sama seperti jalur normal (bukti TF terbaca saat awaiting_order_confirm Transfer):
    // matikan awaiting_order_confirm supaya follow-up konfirmasi order (VPS) berhenti.
    const statePatch = { awaiting_qc_tf: true };
    if ((convState.awaiting_order_confirm || convState.awaiting_order_correction)
        && isTransferMetode(snap.metode || convState.metode_bayar)) {
      statePatch.awaiting_order_confirm = false;
      statePatch.awaiting_bukti_tf = true;
      convState.awaiting_order_confirm = false;
      convState.awaiting_bukti_tf = true;
      console.log(`[qc-tf-fallback] awaiting_order_confirm → false (stop follow-up konfirmasi)`);
    }
    await updateConvState(conversation.id, statePatch)
      .catch(e => console.error('[qc-tf-fallback] Gagal update state QC:', e.message));

    // Notif ke grup QC — info gambar gagal, minta tim kirim manual.
    // HANYA kalau QC baru (sama seperti jalur normal), supaya foto gagal berkali-kali tidak spam grup.
    if (qcGroupJid && isNewQC) {
      const fotoInfo = buktiUrl
        ? `⚠️ *Bukti TF tidak terbaca otomatis*\nFoto: ${buktiUrl}\nTolong cek nominal & rekening manual ya`
        : `⚠️ *Gambar tidak berhasil disimpan*\nTolong kirim bukti TF-nya manual ke group ini ya`;
      const qcNotif = `📋 *Bukti TF Baru*\nNama: ${customer?.nama || '-'}\nHP: ${(customer?.wa_number || '').replace(/^62/, '0')}\nProduk: ${product?.nama || '-'} x${qtySnap}\nTotal: Rp ${totalSnap.toLocaleString('id-ID')}\n\n${fotoInfo}\n\nCek di:\nhttps://csadsy.vercel.app/qc-transfer`;
      await sendWA(waSession, qcGroupJid, qcNotif, true).catch(() => {});
    } else if (!isNewQC) {
      console.log(`[qc-tf-fallback] QC sudah ada (${existingQC[0].id}), skip notif ulang ke grup`);
    }
    return { ok: true, isNewQC };
  } catch (e) {
    console.error('[qc-tf-fallback] Error:', e.message);
    const alerted = await notifyQCFailed({
      customer, product, conversation, imageAnalysis: null, buktiUrl,
      errorMsg: `gambar ${buktiUrl ? 'tidak terbaca' : 'gagal download'} + ${e.message}`, waSession, qcGroupJid,
    });
    return { ok: false, alerted };
  }
}

module.exports = {
  BUKTI_TF_MSG_PREFIX,
  rekeningStatusLabel,
  isTransferMetode,
  metodeBayarAktif,
  needsFallbackQC,
  pesananSudahLunas,
  findPembayaranSudahAcc,
  submitBuktiTfQC,
  submitBuktiTfFallbackQC,
  notifyQCFailed,
};
