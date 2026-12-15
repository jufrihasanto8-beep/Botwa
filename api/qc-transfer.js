/**
 * QC Transfer API
 * Halaman QC bukti transfer — Finance ACC/Reject sebelum closing
 *
 * Routes:
 *   GET  ?action=list&status=pending|approved|rejected|all&date_from=&date_to=
 *   POST { action: 'approve', qc_id }
 *   POST { action: 'reject',  qc_id, note }
 *   POST + header x-cron-secret → reminder cron (tiap 15 menit)
 */

const SUPABASE_URL         = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const BAILEYS_URL          = process.env.BAILEYS_URL;
const WEBHOOK_SECRET       = process.env.WEBHOOK_SECRET;
const CRON_SECRET          = process.env.CRON_SECRET;
const { cekRepeatOrder, labelRepeat, stateSetelahOrder } = require('./_lib/repeat-order');
const { sedangDitahan, setelahOrderMasuk, skemaTahanAda, buangKolomTahan, PESAN_CLOSING_DITAHAN } = require('./_lib/tahan-order');

const { logGroupSendFail } = require('./_lib/group-fail-log');

const sbH = {
  'Content-Type': 'application/json',
  'apikey': SUPABASE_SERVICE_KEY,
  'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
};

async function sbGet(path) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { headers: sbH });
  if (!res.ok) throw new Error(`sbGet: ${await res.text()}`);
  return res.json();
}

async function sbPost(table, body) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}`, {
    method: 'POST',
    headers: { ...sbH, 'Prefer': 'return=representation' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`sbPost ${table}: ${await res.text()}`);
  return res.json();
}

async function sbPatch(table, query, body) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}${query}`, {
    method: 'PATCH',
    headers: { ...sbH, 'Prefer': 'return=representation' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`sbPatch ${table}: ${await res.text()}`);
  return res.json();
}

// Return Response Baileys. Kalau kirim ke GRUP gagal, dicatat ke wa_gagal_kirim.
// Error jaringan (aborted/unreachable) tetap di-throw seperti sebelumnya.
async function sendWA(sessionId, waNumber, message) {
  let res;
  try {
    res = await fetch(`${BAILEYS_URL}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        secret: WEBHOOK_SECRET,
        session_id: sessionId,
        wa_number: waNumber,
        message,
        is_outbound: true,
      }),
    });
  } catch (e) {
    await logGroupSendFail({ sessionId, groupJid: waNumber, route: 'qc-transfer', alasan: e.message, message });
    throw e;
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    console.error(`[qc-transfer] sendWA error ${res.status}: ${errText}`);
    res.errText = errText;
    await logGroupSendFail({ sessionId, groupJid: waNumber, route: 'qc-transfer', status: res.status, alasan: errText, message });
  }
  return res;
}

function resolveHargaBundling(product, qty) {
  const bundling = Array.isArray(product?.harga_bundling) ? product.harga_bundling : [];
  const match = bundling.find(b => b.qty === qty);
  return match ? match.harga : (product?.harga || 0) * qty;
}

/* ── GET ORDER NUMBER (sama logic dengan webhook-baileys.js) ── */
async function getOrderNumber(userId) {
  const today = new Date().toISOString().slice(0, 10);
  const rows = await sbGet(
    `conversations?user_id=eq.${userId}&status=eq.selesai&last_msg_at=gte.${today}T00:00:00Z&select=id`
  ).catch(() => []);
  return rows.length + 1;
}

/* ── BUILD CLOSING MESSAGE (duplikat dari webhook-baileys.js) ── */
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

KELUHAN: ${keluhan || 'tidak disebutkan'}${repeatOrder ? '\n\n🔁 REPEAT ORDER' : ''}${ditahan ? `\n\n⏸️ DITAHAN, JANGAN INPUT RESI: ${ditahan.ditahan_alasan || ''}` : ''}`.trim();
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    // ── GET: List QC entries ──
    if (req.method === 'GET') {
      const { action, status, date_from, date_to } = req.query || {};
      if (action !== 'list') return res.status(400).json({ error: 'action=list required' });

      let query = 'transfer_qc?order=created_at.desc';
      if (status && status !== 'all') {
        query += `&qc_status=eq.${status}`;
      }
      if (date_from) query += `&created_at=gte.${date_from}T00:00:00Z`;
      if (date_to)   query += `&created_at=lte.${date_to}T23:59:59Z`;
      query += '&limit=200';

      const rows = await sbGet(query);
      return res.status(200).json({ ok: true, data: rows });
    }

    // ── POST: Cron reminder / Approve / Reject ──
    if (req.method === 'POST') {
      // Route: cron reminder (header x-cron-secret, tanpa body action)
      const cronSecret = req.headers['x-cron-secret'];
      if (cronSecret) {
        if (CRON_SECRET && cronSecret !== CRON_SECRET) {
          return res.status(401).json({ error: 'unauthorized' });
        }
        return handleReminder(res);
      }

      const { action, qc_id, note } = req.body || {};

      // ── Route: analyze-bukti — Vision AI extract info dari foto bukti TF ──
      if (action === 'analyze-bukti') {
        const { image_base64, user_id } = req.body;
        if (!image_base64) return res.status(400).json({ error: 'image_base64 wajib' });

        // Ambil API key user
        const userR = await sbGet(`users?id=eq.${user_id}&select=anthropic_key,rekening&limit=1`).catch(() => []);
        const apiKey = userR[0]?.anthropic_key || process.env.ANTHROPIC_KEY;
        const rekening = userR[0]?.rekening || '';
        if (!apiKey) return res.status(200).json({ ok: true, result: {} });

        try {
          const mediaTypeMatch = image_base64.match(/^data:image\/([a-z0-9]+);base64,/i);
          const mediaType = `image/${(mediaTypeMatch?.[1] || 'jpeg').toLowerCase()}`;
          const base64Data = image_base64.replace(/^data:image\/[a-z0-9]+;base64,/i, '');

          const vRes = await fetch('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
            body: JSON.stringify({
              model: 'claude-haiku-4-5-20251001',
              max_tokens: 300,
              messages: [{ role: 'user', content: [
                { type: 'image', source: { type: 'base64', media_type: mediaType, data: base64Data } },
                { type: 'text', text: `Analisa bukti transfer ini. Jawab JSON saja:\n{"nominal":"angka tanpa Rp","bank":"nama bank pengirim","tanggal":"tanggal transfer","no_rekening_tujuan":"nomor rekening tujuan"}\nIsi null kalau tidak terbaca.` },
              ]}],
            }),
          });
          const vData = await vRes.json();
          const raw = vData.content?.[0]?.text || '';
          const jsonMatch = raw.match(/\{[\s\S]*\}/);
          if (jsonMatch) {
            const parsed = JSON.parse(jsonMatch[0]);
            return res.status(200).json({ ok: true, result: {
              nominal: parsed.nominal || null,
              bank: parsed.bank || null,
              tanggal_tf: parsed.tanggal || null,
              rekening_tujuan: parsed.no_rekening_tujuan || null,
            }});
          }
        } catch (e) {
          console.error('[analyze-bukti] Vision error:', e.message);
        }
        return res.status(200).json({ ok: true, result: {} });
      }

      // ── Route: send-group-notif — kirim pesan ke group JID tertentu ──
      if (action === 'send-group-notif') {
        const { user_id, group_jid, message, product_id } = req.body;
        if (!group_jid || !message) return res.status(400).json({ error: 'group_jid dan message wajib' });
        if (!product_id) return res.status(400).json({ error: 'product_id wajib' });
        const pRow = await sbGet(`products?id=eq.${product_id}&select=wa_session_id&limit=1`).catch(() => []);
        const waSession = pRow[0]?.wa_session_id;
        if (!waSession) return res.status(400).json({ error: 'Produk belum punya wa_session_id' });
        const sres = await sendWA(waSession, group_jid, message).catch(e => ({ ok: false, status: 0, errText: e.message }));
        if (!sres.ok) return res.status(200).json({ ok: false, sent: false, status: sres.status, reason: (sres.errText || '').slice(0, 200) });
        return res.status(200).json({ ok: true, sent: true });
      }

      // ── Route: notify-qc-group — kirim notif bukti TF baru ke grup QC ──
      if (action === 'notify-qc-group') {
        const { user_id, customer_nama, customer_phone, product_nama, qty, total, metode, bukti_url, product_id } = req.body;
        // Resolve group JID: user.qc_group_jid → user.group_jid → env QC_GROUP_JID → env WA_GROUP_JID
        const userR = await sbGet(`users?id=eq.${user_id}&select=group_jid,qc_group_jid&limit=1`).catch(() => []);
        const groupJid = userR[0]?.qc_group_jid || userR[0]?.group_jid || process.env.QC_GROUP_JID || process.env.WA_GROUP_JID || null;
        if (!groupJid) return res.status(200).json({ ok: true, skipped: 'no_group_jid' });

        // Resolve wa_session_id — HARUS dari product_id terkait
        if (!product_id) return res.status(400).json({ error: 'product_id wajib' });
        const pRow = await sbGet(`products?id=eq.${product_id}&select=wa_session_id&limit=1`).catch(() => []);
        const waSession = pRow[0]?.wa_session_id;
        if (!waSession) return res.status(200).json({ ok: true, skipped: 'no_wa_session' });

        const totalRp = (total || 0).toLocaleString('id-ID');
        const notifMsg = `📎 *Bukti TF Baru*\n\n👤 ${customer_nama || '-'} (${customer_phone || '-'})\n🛒 ${product_nama || '-'} x${qty || 1}\n💰 Rp ${totalRp} (${(metode || 'TRANSFER').toUpperCase()})\n📋 Status: Menunggu QC\n\n${bukti_url || ''}`;
        const sres = await sendWA(waSession, groupJid, notifMsg).catch(e => ({ ok: false, status: 0, errText: e.message }));
        if (!sres.ok) return res.status(200).json({ ok: false, sent: false, status: sres.status, reason: (sres.errText || '').slice(0, 200) });
        return res.status(200).json({ ok: true, sent: true });
      }

      if (!qc_id) return res.status(400).json({ error: 'qc_id wajib' });

      // Fetch QC entry
      const qcRows = await sbGet(`transfer_qc?id=eq.${qc_id}&limit=1`);
      if (!qcRows.length) return res.status(404).json({ error: 'QC entry tidak ditemukan' });
      const qc = qcRows[0];

      if (qc.qc_status !== 'pending') {
        return res.status(400).json({ error: `QC sudah ${qc.qc_status}` });
      }

      // ── APPROVE ──
      if (action === 'approve') {
        // 1. Update QC status
        await sbPatch('transfer_qc', `?id=eq.${qc_id}`, {
          qc_status: 'approved',
          qc_at: new Date().toISOString(),
          qc_note: note || null,
        });

        // 2. Fetch user, customer, product, conversation
        const [userRows, custRows, prodRows, convRows] = await Promise.all([
          sbGet(`users?id=eq.${qc.user_id}&select=id,rekening,group_jid,qc_group_jid&limit=1`).catch(() => []),
          sbGet(`customers?id=eq.${qc.customer_id}&select=*&limit=1`).catch(() => []),
          sbGet(`products?id=eq.${qc.product_id}&select=*&limit=1`).catch(() => []),
          sbGet(`conversations?id=eq.${qc.conversation_id}&select=id,state&limit=1`).catch(() => []),
        ]);

        const user    = userRows[0] || {};
        const customer = custRows[0] || {};
        const product  = prodRows[0] || {};
        const conv     = convRows[0] || {};
        const snap     = qc.order_snapshot || {};

        // 3. Get order number
        const nomorUrut = await getOrderNumber(qc.user_id);

        // 4. Close conversation
        await sbPatch('conversations', `?id=eq.${qc.conversation_id}`, { status: 'selesai' });

        // 5. Update conversation state
        // Closing manual Transfer yang ditahan sampai ACC (lihat api/save-settings.js)
        const manualOrder = conv.state?.manual_order_pending || null;
        const newState = {
          ...(conv.state || {}),
          awaiting_order_confirm: false,
          awaiting_bukti_tf: false,
          awaiting_qc_tf: false,
          order_placed: true,
        };
        delete newState.manual_order_pending;
        delete newState.manual_order_pending_at;
        await sbPatch('conversations', `?id=eq.${qc.conversation_id}`, { state: newState });

        // 6. Cek anti-double — kunci hanya kalau order sebelumnya di chat ini masih jalan.
        // Order lama sudah beres (selesai/cancel/retur) → boleh order baru, label Repeat Order.
        const cekRepeat = await cekRepeatOrder(qc.conversation_id, qc.customer_id);

        // Aturan tahan order: order baru tetap masuk, database yang menahan kalau paket
        // lama (nomor + SKU sama) masih jalan. Sebelum migration jalan, pakai aturan lama (skip).
        const pakaiTahan = await skemaTahanAda();
        let insertedOrderId = null;
        let insertedOrder = null;
        if (!cekRepeat.masihJalan || pakaiTahan) {
          // 7. Build alamat
          const area = snap.area || {};
          const alamatSnap = {
            jalan:      snap.alamat || '',
            kelurahan:  area.kelurahan || customer?.alamat?.kelurahan || '',
            kecamatan:  area.kecamatan || customer?.alamat?.kecamatan || '',
            kabupaten:  area.kota      || customer?.alamat?.kabupaten || '',
            provinsi:   area.provinsi  || customer?.alamat?.provinsi  || '',
            kodepos:    area.kodePos   || customer?.alamat?.kodepos   || '',
            ...(snap.mengantar_dest_id ? { mengantar_dest_id: snap.mengantar_dest_id } : {}),
          };

          // 8. Insert orders_new — pakai data closing manual kalau CS sudah isi, kalau tidak pakai snapshot QC
          const orderPayload = manualOrder ? {
            ...manualOrder,
            user_id:         manualOrder.user_id || qc.user_id,
            customer_id:     manualOrder.customer_id || qc.customer_id,
            conversation_id: qc.conversation_id,
            metode:          'transfer',
            fee_cod:         0,
            status:          'pending',
          } : null;
          const insertedRows = await sbPost('orders_new', buangKolomTahan(labelRepeat(orderPayload || {
            user_id:            qc.user_id,
            customer_id:        qc.customer_id,
            conversation_id:    qc.conversation_id,
            product_id:         qc.product_id,
            metode:             'transfer',
            qty:                qc.qty || 1,
            harga:              snap.harga || qc.total || 0,
            ongkir:             snap.ongkirAsli || 0,
            ongkir_after_promo: snap.ongkirPromo || 0,
            fee_cod:            0,
            total:              qc.total || 0,
            ekspedisi:          snap.ekspedisi || '',
            alamat:             alamatSnap,
            keluhan:            snap.keluhan || '',
            status:             'pending',
            customer_nama:      qc.customer_nama || '',
            customer_phone:     qc.customer_phone || '',
            product_nama:       qc.product_nama || '',
            berat_gram:         product?.berat_gram || 0,
          }, cekRepeat)));
          insertedOrder   = insertedRows?.[0] || null;
          insertedOrderId = insertedOrder?.id || null;
          console.log(`[qc-approve] Insert orders_new OK — qc_id ${qc_id}, order_id: ${insertedOrderId}`);

          // 9. Set closed_order_id
          if (insertedOrderId) {
            // Penanda closing lama dipertahankan (riwayat); order terbaru di last_order_id
            const updState = { ...newState, ...stateSetelahOrder(newState, insertedOrderId) };
            await sbPatch('conversations', `?id=eq.${qc.conversation_id}`, { state: updState }).catch(() => {});
          }

          // 10. Update customer stats
          if (qc.customer_id) {
            await sbPatch('customers', `?id=eq.${qc.customer_id}`, {
              total_order:   (customer.total_order || 0) + 1,
              last_order_at: new Date().toISOString(),
            }).catch(() => {});
          }

          // 11. Recap ke grup WA
          const userGroupJid = user.group_jid || process.env.WA_GROUP_JID;
          if (userGroupJid) {
            const mAl = orderPayload?.alamat || {};
            const recapOngkir = orderPayload ? {
              harga:       orderPayload.harga || 0,
              ongkirAsli:  orderPayload.ongkir || 0,
              ongkirPromo: orderPayload.ongkir_after_promo ?? orderPayload.ongkir ?? 0,
              feeCOD:      0,
              ekspedisi:   orderPayload.ekspedisi || snap.ekspedisi || '',
              area: { kelurahan: mAl.kelurahan, kecamatan: mAl.kecamatan, kota: mAl.kabupaten, provinsi: mAl.provinsi, kodePos: mAl.kodepos },
            } : snap;
            const closingMsg = buildClosingMessage({
              nomorUrut, customer,
              alamat:  (orderPayload ? mAl.jalan : snap.alamat) || '-',
              ongkir:  recapOngkir,
              product,
              keluhan: (orderPayload ? orderPayload.keluhan : snap.keluhan) || '-',
              metode:  'Transfer',
              qty:     orderPayload?.qty || qc.qty || 1,
              csNama:  product?.persona_cs_nama || 'CS',
              repeatOrder: !!cekRepeat.isRepeat,
              ditahan: sedangDitahan(insertedOrder) ? insertedOrder : null,
            });
            const waSession = product?.wa_session_id || qc.user_id;
            await sendWA(waSession, userGroupJid, closingMsg).catch(() => {});
            console.log(`[qc-approve] Recap #${nomorUrut} terkirim ke grup`);
          }

          // 11b. Order ditahan → kabari grup CS (sekali) + tanya pembeli kalau paket lama sudah sampai
          if (sedangDitahan(insertedOrder)) {
            await setelahOrderMasuk(insertedOrder, {
              waSession: product?.wa_session_id || qc.user_id,
              convId: qc.conversation_id,
              sudahDiGrup: user.group_jid || process.env.WA_GROUP_JID || null,
            }).catch(e => console.error(`[qc-approve] tahan: ${e.message}`));
          }
        } else {
          console.log(`[qc-approve] Order sudah ada — skip insert`);
        }

        // 12. Kirim notif ke customer: pesanan diproses
        if (customer?.wa_number) {
          const waSession = product?.wa_session_id || qc.user_id;
          const jid       = customer.reply_jid || customer.wa_number;
          const namaKak   = customer.nama ? customer.nama.split(' ')[0] : 'Kak';
          const msgOk     = sedangDitahan(insertedOrder)
            ? `Halo kak ${namaKak} 😊\n\nTransfernya sudah kami terima dan dikonfirmasi oleh tim finance ✅\n\n` + PESAN_CLOSING_DITAHAN.replace(/^Pesanan kakak sudah kami catat ya kak 🙏\n\n/, '')
            : `Halo kak ${namaKak} 😊\n\nTransfernya sudah kami terima dan dikonfirmasi oleh tim finance ✅\nPesanan kakak akan segera kami proses dan kirimkan ya. Terima kasih! 🙏`;
          await sendWA(waSession, jid, msgOk).catch(() => {});

          // Simpan ke conv_messages
          if (qc.conversation_id) {
            await sbPost('conv_messages', {
              conversation_id: qc.conversation_id,
              role: 'ai',
              isi: msgOk,
            }).catch(() => {});
          }
        }

        return res.status(200).json({ ok: true, action: 'approved', order_id: insertedOrderId });
      }

      // ── REJECT ──
      if (action === 'reject') {
        // 1. Update QC status
        await sbPatch('transfer_qc', `?id=eq.${qc_id}`, {
          qc_status: 'rejected',
          qc_at: new Date().toISOString(),
          qc_note: note || 'Bukti transfer tidak valid',
        });

        // 2. Update conversation state — balik ke awaiting_bukti_tf
        const convRows = await sbGet(`conversations?id=eq.${qc.conversation_id}&select=id,state&limit=1`).catch(() => []);
        const conv = convRows[0] || {};
        const updState = {
          ...(conv.state || {}),
          awaiting_qc_tf: false,
          awaiting_bukti_tf: true, // biar customer bisa kirim ulang
        };
        await sbPatch('conversations', `?id=eq.${qc.conversation_id}`, { state: updState });

        // 3. Kirim WA ke customer
        if (qc.customer_id) {
          const custRows = await sbGet(`customers?id=eq.${qc.customer_id}&select=wa_number,reply_jid,nama&limit=1`).catch(() => []);
          const cu = custRows[0];
          if (cu?.wa_number) {
            const prodRows = await sbGet(`products?id=eq.${qc.product_id}&select=wa_session_id&limit=1`).catch(() => []);
            const waSession = prodRows[0]?.wa_session_id || qc.user_id;
            const jid       = cu.reply_jid || cu.wa_number;
            const namaKak   = cu.nama ? cu.nama.split(' ')[0] : 'Kak';
            const rejectMsg = `Halo kak ${namaKak}, mohon maaf setelah kami cek, bukti transfer uangnya belum masuk nih kak 🙏\n\nBoleh kirim ulang bukti transfernya ya kak, pastikan sudah transfer ke rekening yang benar. Terima kasih!`;
            await sendWA(waSession, jid, rejectMsg).catch(() => {});

            // Simpan ke conv_messages
            if (qc.conversation_id) {
              await sbPost('conv_messages', {
                conversation_id: qc.conversation_id,
                role: 'ai',
                isi: rejectMsg,
              }).catch(() => {});
            }
          }
        }

        return res.status(200).json({ ok: true, action: 'rejected' });
      }

      // ── DELETE ──
      if (action === 'delete') {
        // 1. Reset conversation state
        if (qc.conversation_id) {
          const convRows = await sbGet(`conversations?id=eq.${qc.conversation_id}&select=id,state&limit=1`).catch(() => []);
          const conv = convRows[0] || {};
          const updState = {
            ...(conv.state || {}),
            awaiting_qc_tf: null,
            awaiting_bukti_tf: true,
          };
          await sbPatch('conversations', `?id=eq.${qc.conversation_id}`, { state: updState });
        }

        // 2. Delete QC entry
        await fetch(`${SUPABASE_URL}/rest/v1/transfer_qc?id=eq.${qc_id}`, {
          method: 'DELETE',
          headers: sbH,
        });

        return res.status(200).json({ ok: true, action: 'deleted' });
      }

      return res.status(400).json({ error: 'action harus approve, reject, atau delete' });
    }

    return res.status(405).end();

  } catch(e) {
    console.error('[qc-transfer] Error:', e.message);
    return res.status(500).json({ error: e.message });
  }
};

/* ── REMINDER HANDLER (cron tiap 15 menit) ────────────────── */
async function handleReminder(res) {
  try {
    // ── Cek jam kerja WIB (08:30 - 16:00) ──
    const nowR = new Date();
    const jamWIB  = (nowR.getUTCHours() + 7) % 24;
    const menitWIB = nowR.getUTCMinutes();
    const wibMinutes = jamWIB * 60 + menitWIB; // total menit dari 00:00
    if (wibMinutes < 510 || wibMinutes >= 960) { // 08:30=510, 16:00=960
      console.log(`[qc-reminder] Di luar jam kerja WIB (${jamWIB}:${String(menitWIB).padStart(2,'0')}), skip`);
      return res.status(200).json({ ok: true, skipped: 'outside_business_hours' });
    }

    // Hanya ambil pending yang sudah > 10 menit (hindari spam untuk TF yang baru masuk)
    const minAgo10 = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const pending = await sbGet(
      `transfer_qc?qc_status=eq.pending&created_at=lte.${minAgo10}&order=created_at.asc&limit=100`
    );
    if (!pending.length) {
      console.log('[qc-reminder] Tidak ada pending QC > 10 menit');
      return res.status(200).json({ ok: true, pending: 0 });
    }

    // Group by user_id
    const byUser = {};
    for (const qc of pending) {
      if (!byUser[qc.user_id]) byUser[qc.user_id] = [];
      byUser[qc.user_id].push(qc);
    }

    // Ambil semua session aktif dari VPS sekali saja
    let activeSessions = [];
    try {
      const vsRes = await fetch(`${BAILEYS_URL}/active-sessions`, {
        headers: { 'Authorization': `Bearer ${WEBHOOK_SECRET}` }
      });
      if (vsRes.ok) activeSessions = (await vsRes.json())?.sessions || [];
    } catch(e) { /* fallback */ }
    console.log(`[qc-reminder] Active sessions: ${JSON.stringify(activeSessions)}`);

    let sent = 0;
    for (const [userId, items] of Object.entries(byUser)) {
      // Ambil session dari product_id QC entry pertama
      const firstProductId = items[0]?.product_id;
      if (!firstProductId) continue;
      const [userRows, specificProd] = await Promise.all([
        sbGet(`users?id=eq.${userId}&select=group_jid,qc_group_jid&limit=1`).catch(() => []),
        sbGet(`products?id=eq.${firstProductId}&select=wa_session_id&limit=1`).catch(() => []),
      ]);

      // Prioritas: user.qc_group_jid → user.group_jid → env QC_GROUP_JID → env WA_GROUP_JID
      const groupJid = userRows[0]?.qc_group_jid || userRows[0]?.group_jid || process.env.QC_GROUP_JID || process.env.WA_GROUP_JID || null;

      // Pakai wa_session_id dari produk terkait — HARUS sesuai product
      let waSession = specificProd[0]?.wa_session_id || null;
      if (waSession && activeSessions.length && !activeSessions.includes(waSession)) {
        console.warn(`[qc-reminder] session ${waSession} tidak aktif, fallback ke ${activeSessions[0]}`);
        waSession = activeSessions[0];
      }
      if (!waSession && activeSessions.length) waSession = activeSessions[0];
      if (!waSession) waSession = userId;

      if (!groupJid) {
        console.warn(`[qc-reminder] group_jid tidak ditemukan untuk user ${userId} — skip`);
        continue;
      }

      const oldest = new Date(items[0].created_at);
      const diffMin = Math.round((Date.now() - oldest.getTime()) / 60000);
      const durasi = diffMin >= 60
        ? `${Math.floor(diffMin / 60)} jam ${diffMin % 60} menit`
        : `${diffMin} menit`;

      const fmtNominal = n => n ? `Rp ${Number(n).toLocaleString('id-ID')}` : '?';
      const daftar = items.slice(0, 5).map((q, i) =>
        `${i + 1}. ${q.customer_nama || '-'} — ${q.product_nama || '-'} x${q.qty || 1} (${fmtNominal(q.nominal)})`
      ).join('\n');
      const more = items.length > 5 ? `\n... dan ${items.length - 5} lainnya` : '';

      const reminderMsg = `⏰ *Reminder QC Transfer*\n\nAda *${items.length}* bukti TF menunggu verifikasi finance (terlama: ${durasi} lalu)\n\n${daftar}${more}\n\nSegera cek & ACC di:\nhttps://csadsy.vercel.app/qc-transfer`;

      await sendWA(waSession, groupJid, reminderMsg).catch(e => console.error('[qc-reminder] sendWA error:', e.message));
      console.log(`[qc-reminder] Reminder terkirim ke grup ${groupJid} (user ${userId}): ${items.length} pending`);
      sent++;
    }

    return res.status(200).json({ ok: true, pending: pending.length, users_notified: sent });
  } catch(e) {
    console.error('[qc-reminder] Error:', e.message);
    return res.status(200).json({ ok: true, error: e.message });
  }
}
