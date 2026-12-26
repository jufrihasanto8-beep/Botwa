// ══════════════════════════════════════════════════════════
//  Retry Unanswered — Cron yang bales customer yang belum dibales bot
//
//  Trigger dari VPS crontab:
//    */3 7-21 * * * curl -s ".../api/retry-unanswered?secret=..."
//
//  Flow:
//    1. Scan conversation aktif (baru/diproses)
//    2. Cek pesan terakhir = customer + > 2 menit lalu + < 15 menit
//    3. Filter: bukan stiker/emoji doang, belum pernah di-retry untuk pesan ini
//    4. Replay pipeline: history → wilayah → Claude → markers → kirim
//    5. Max 5 per run, max 1 retry per pesan
// ══════════════════════════════════════════════════════════

const { sbGet, sbPatch } = require('./_lib/helpers');
const { resolveAI, callClaude } = require('./_lib/ai');
const { isNoCOD, buildNoCODRule, cariTawaranCOD, bersihkanTawaranCOD } = require('./_lib/no-cod');
const { getContextMessages, saveMessage, updateConvState } = require('./_lib/customer');
const { sendWA } = require('./_lib/send');
const { buildTemplatePrompt, buildOngkirInjeksi } = require('./_lib/prompt-builder');
const { processMarkers } = require('./_lib/process-markers');
const { customerMintaFoto } = require('./_lib/penanda-foto');
const { kirimFotoProduk } = require('./_lib/foto-produk');
const { getChatModel } = require('./_lib/source-config');
const { resolveWilayahPreClaude } = require('./_lib/auto-wilayah');

const CRON_SECRET    = process.env.CRON_SECRET;
const MENGANTAR_ORIGIN_ID = process.env.MENGANTAR_ORIGIN_ID;
const MAX_PER_RUN    = 2;  // Reduced from 5 — Vercel Hobby 60s timeout, each conv ~20-30s
const MIN_DELAY_MS   = 2 * 60 * 1000;   // 2 menit — bukan lag biasa
const MAX_DELAY_MS   = 30 * 60 * 1000;  // 30 menit — customer nunggu, harus tetap dijawab kontekstual

// Pesan singkat yang ga perlu dibales (stiker, emoji, thumbs up, dll)
const SKIP_PATTERNS = /^[\s\p{Emoji_Presentation}\p{Emoji}\u200d\ufe0f👍👎🙏😊😂❤️🔥✅💪🤣😭😅🥰😍🙄😁😎🤝✌️💯☺️😀😃😄😆😉😋😌😏😐😑😒😓😔😕😖😗😘😙😚😜😝😞😟😠😡😢😣😤😥😦😧😨😩😪😫😬😮😯😰😱😲😳😴😵😶😷🤐🤑🤒🤓🤔🤕🤗🤘🤙🤚🤛🤜🤞🤟🤠🤡🤢🤣🤤🤥🤦🤧🤨🤩🤪🤫🤬🤭🤮🤯🧐]+$/u;

module.exports = async function handler(req, res) {
  // Auth (sama pattern dengan followup.js)
  const authHeader = req.headers['authorization'] || '';
  const isManual   = req.method === 'GET' && req.query?.secret === CRON_SECRET;
  const isCron     = authHeader === `Bearer ${CRON_SECRET}`;
  if (CRON_SECRET && !isManual && !isCron) {
    return res.status(401).json({ ok: false, reason: 'unauthorized' });
  }
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).end();

  const now = Date.now();
  const cutoffMin = new Date(now - MAX_DELAY_MS).toISOString();
  const cutoffMax = new Date(now - MIN_DELAY_MS).toISOString();

  console.log(`[retry] Start — window ${MIN_DELAY_MS/1000}s - ${MAX_DELAY_MS/1000}s`);

  // 1. Ambil conversation aktif yang last_msg_at dalam window 2-15 menit lalu
  const convs = await sbGet('conversations',
    `?status=in.(baru,diproses)` +
    `&last_msg_at=gte.${cutoffMin}` +
    `&last_msg_at=lte.${cutoffMax}` +
    `&select=id,user_id,customer_id,product_id,sumber,state,last_msg_at` +
    `&order=last_msg_at.asc` +
    `&limit=50`
  ).catch(() => []);

  console.log(`[retry] ${convs.length} conversation dalam window`);

  let retried = 0, skipped = 0;
  const details = [];

  for (const conv of convs) {
    if (retried >= MAX_PER_RUN) break;

    const convState = conv.state || {};

    // Skip: no product (orphan session), eskalasi, sudah di-retry, awaiting confirm
    if (!conv.product_id) { skipped++; continue; }
    if (convState.eskalasi) { skipped++; continue; }
    if (convState.awaiting_order_confirm) { skipped++; continue; }
    if (convState.awaiting_qc_tf) { skipped++; continue; }

    // 2. Cek pesan terakhir = customer
    const lastMsgs = await sbGet('conv_messages',
      `?conversation_id=eq.${conv.id}&select=id,role,isi,created_at&order=created_at.desc&limit=2`
    ).catch(() => []);

    if (!lastMsgs.length || lastMsgs[0].role !== 'customer') { skipped++; continue; }

    const lastCustomerMsg = lastMsgs[0];
    const msgAge = now - new Date(lastCustomerMsg.created_at).getTime();

    // Belum 2 menit — skip
    if (msgAge < MIN_DELAY_MS) { skipped++; continue; }

    // 3. Filter: skip stiker/emoji doang
    const isi = (lastCustomerMsg.isi || '').trim();
    if (!isi || isi.length < 2 || SKIP_PATTERNS.test(isi)) {
      console.log(`[retry] Skip "${isi.slice(0, 30)}" — terlalu singkat/emoji`);
      skipped++;
      continue;
    }

    // Cek sudah pernah di-retry untuk pesan ini (by message id)
    if (convState.last_retry_msg_id === lastCustomerMsg.id) {
      skipped++;
      continue;
    }

    // 4. Ambil data yang dibutuhkan
    try {
      const customer = await sbGet('customers', `?id=eq.${conv.customer_id}&limit=1`).then(r => r[0]).catch(() => null);
      if (!customer) { skipped++; continue; }

      const product = conv.product_id
        ? await sbGet('products', `?id=eq.${conv.product_id}&limit=1`).then(r => r[0]).catch(() => null)
        : null;

      const userRows = await sbGet('users',
        `?id=eq.${conv.user_id}&select=rekening,anthropic_key,mengantar_area_id,default_sumber&limit=1`
      ).catch(() => []);
      const user = userRows[0] || {};

      const ai = resolveAI(product, user.anthropic_key);
      const chatModel = getChatModel(conv.sumber, user.default_sumber);
      const userMngAreaId = user.mengantar_area_id || MENGANTAR_ORIGIN_ID;

      // Resolve WA session
      const waSession = await getWaSession(conv.user_id, conv.product_id);
      const reply_jid = customer.reply_jid || customer.wa_number;

      // 5. Replay pipeline
      console.log(`[retry] Processing: ${customer.nama} (${customer.wa_number}) — "${isi.slice(0, 60)}"`);

      // Build history
      const history = await getContextMessages(conv.id, null, 30);

      // Build system prompt
      let systemPrompt = buildTemplatePrompt(product, customer, conv, conv.sumber, user.rekening);

      // Inject data customer tersimpan (same as webhook-baileys.js)
      {
        let ctx = '\n\nDATA CUSTOMER TERSIMPAN (jangan tanya ulang):';
        ctx += `\n- No HP/WA: ${customer.wa_number}`;
        if (customer.nama && customer.nama !== customer.wa_number) ctx += `\n- Nama: ${customer.nama}`;
        if (convState.keluhan) ctx += `\n- Keluhan: ${convState.keluhan}`;
        if (convState.alamat) ctx += `\n- Alamat: ${convState.alamat}`;
        if (convState.wilayah_data) {
          const wd = convState.wilayah_data;
          ctx += `\n- Wilayah pengiriman: ${wd.kelurahan}, ${wd.kecamatan}, ${wd.kabupaten}, ${wd.provinsi} (SUDAH VALID)`;
        }
        if (convState.ongkir) {
          ctx += `\n- Ongkir sudah dihitung: ${convState.ongkir.ekspedisi} Rp ${convState.ongkir.ongkirPromo}`;
        }
        systemPrompt += ctx;
      }

      // Wilayah tanpa COD → aturan keras sama seperti webhook-baileys.js
      if (isNoCOD(convState.ongkir) && !convState.order_placed) {
        systemPrompt += buildNoCODRule(convState.ongkir);
      }

      // Retry hint — biar Claude tahu ini retry, ga perlu sapa ulang
      systemPrompt += `\n\n[SISTEM] Ini adalah retry otomatis — customer sudah kirim pesan tapi belum mendapat balasan. JANGAN sapa ulang atau bilang "maaf terlambat". Langsung jawab sesuai konteks percakapan terakhir seolah-olah kamu membalas real-time.`;

      // Auto-resolve wilayah
      const { pendingKecResolvedWilayah, precomputedOngkir, precomputedFirst, autoOngkirResult } = await resolveWilayahPreClaude({
        message: isi, convState, conversation: conv, customer, product,
        history, aiKey: ai.key, aiBase: ai.base, aiFallback: ai.fallback, userMngAreaId, userRekening: user.rekening, wa_number: customer.wa_number,
      });

      // Safety: pastikan history tidak berakhir dengan assistant
      if (!history.length || history[history.length - 1].role === 'assistant') {
        history.push({ role: 'user', content: isi });
      }

      // Call Claude
      let rawReply;
      if (autoOngkirResult) {
        const { wilayah, hasil, fromAddress } = autoOngkirResult;
        const prefix = fromAddress
          ? `Sistem berhasil detect wilayah dari alamat customer: ${wilayah}. Langsung tampilkan total harga. `
          : `Customer konfirmasi wilayah: ${wilayah}. `;
        const injeksi = buildOngkirInjeksi(hasil, product, prefix);
        rawReply = await callClaude(systemPrompt, [...history, { role: 'user', content: injeksi }], chatModel, ai.key, ai.base, ai.fallback);
      } else {
        rawReply = await callClaude(systemPrompt, history, chatModel, ai.key, ai.base, ai.fallback);
      }

      if (!rawReply) {
        console.log(`[retry] ${customer.wa_number} — Claude reply kosong, coba lagi nanti`);
        skipped++;
        continue;
      }

      // Process markers
      const markerResult = await processMarkers({
        rawReply, conversation: conv, convState, customer, product,
        history, systemPrompt, chatModel, aiKey: ai.key, aiBase: ai.base, aiFallback: ai.fallback,
        waSession, reply_jid, wa_number: customer.wa_number, message: isi,
        userMngAreaId, userRekening: user.rekening,
        precomputedOngkir, precomputedFirst, autoOngkirResult, pendingKecResolvedWilayah,
      });

      // earlyReturn = markers sudah handle sendWA+saveMessage internal (order confirm dll)
      if (markerResult.earlyReturn) {
        console.log(`[retry] ${customer.wa_number} — markers handled internally (earlyReturn)`);
        if (markerResult.kirimFoto) await kirimFotoProduk({ waSession, reply_jid, conversation: conv, product, alasan: 'penanda' });
        await updateConvState(conv.id, { last_retry_msg_id: lastCustomerMsg.id }).catch(() => {});
        retried++;
        details.push({ nama: customer.nama, wa: customer.wa_number, pesan: isi.slice(0, 60), earlyReturn: true });
        continue;
      }

      let reply = markerResult.reply;
      if (!reply && markerResult.kirimFoto) {
        // AI cuma tulis penanda tanpa teks → foto tetap dikirim
        await kirimFotoProduk({ waSession, reply_jid, conversation: conv, product, alasan: 'penanda' });
        await updateConvState(conv.id, { last_retry_msg_id: lastCustomerMsg.id }).catch(() => {});
        retried++;
        continue;
      }
      if (!reply) {
        console.log(`[retry] ${customer.wa_number} — reply kosong setelah markers, coba lagi nanti`);
        skipped++;
        continue;
      }

      // Pengaman terakhir: wilayah tanpa COD → balasan tidak boleh menawarkan COD
      if (isNoCOD(convState.ongkir) && !convState.order_placed && cariTawaranCOD(reply).length) {
        reply = await bersihkanTawaranCOD(reply, convState.ongkir, { aiKey: ai.key, aiBase: ai.base, aiFallback: ai.fallback, chatModel });
      }

      // Kirim
      const { wamid } = await sendWA(waSession, reply_jid, reply).catch(() => ({}));
      await saveMessage(conv.id, 'ai', reply, wamid);

      // Foto produk: AI tulis [KIRIM_FOTO] atau pesan customer jelas minta foto
      if (markerResult.kirimFoto || customerMintaFoto(isi)) {
        await kirimFotoProduk({ waSession, reply_jid, conversation: conv, product, alasan: markerResult.kirimFoto ? 'penanda' : 'kata-kunci' });
      }

      // Set flag waiting_for_location kalau AI nanya alamat
      if (!convState.ongkir && !convState.waiting_for_location) {
        const aiNanyaLokasi = /\b(kota|kecamatan|kelurahan|alamat|wilayah|daerah|kirim ke|lokasi)\b/i.test(reply) && /\?/.test(reply);
        if (aiNanyaLokasi) {
          await updateConvState(conv.id, { waiting_for_location: true });
        }
      }

      // Tandai sudah di-retry
      await updateConvState(conv.id, { last_retry_msg_id: lastCustomerMsg.id });

      retried++;
      details.push({ nama: customer.nama, wa: customer.wa_number, pesan: isi.slice(0, 60) });
      console.log(`[retry] ✅ ${customer.nama} (${customer.wa_number}) — reply sent: "${reply.slice(0, 80)}"`);

    } catch (e) {
      console.error(`[retry] Error conv ${conv.id}:`, e.message);
      // JANGAN set last_retry_msg_id — biar retry lagi di run berikutnya
      skipped++;
    }
  }

  console.log(`[retry] Done — retried: ${retried}, skipped: ${skipped}`);
  return res.status(200).json({ ok: true, retried, skipped, details });
};

/* ── Helper: resolve WA session dari produk ──────────────── */
async function getWaSession(userId, productId) {
  if (productId) {
    const rows = await sbGet('products', `?id=eq.${productId}&select=wa_session_id&limit=1`).catch(() => []);
    if (rows[0]?.wa_session_id) return rows[0].wa_session_id;
  }
  const rows = await sbGet('products', `?user_id=eq.${userId}&aktif=eq.true&order=created_at.asc&select=wa_session_id&limit=1`).catch(() => []);
  return rows[0]?.wa_session_id || userId;
}

module.exports.config = {
  api: { bodyParser: false },
};
