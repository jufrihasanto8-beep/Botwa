/**
 * Vercel Serverless — Webhook dari Baileys
 * Terima pesan → routing CTWA/form/inbound → Claude template prompt → balas via Baileys
 * Blueprint §2 (routing), §3 (template prompt), §4 (pricing engine akan ditambah)
 */

// ── Modules ──
const { SUPABASE_URL, SUPABASE_SERVICE_KEY, fetchWithTimeout, sbGet, sbPost, sbPatch, normalizeWA } = require('./_lib/helpers');
const { resolveAI, callClaude, panggilAI, teksPertama, extractLokasiHaiku, updateRingkasan } = require('./_lib/ai');
const { findOrCreateCustomer, findOrCreateConversation, resolveProduct, getContextMessages, saveMessage, updateConvState } = require('./_lib/customer');
const { validateWilayahDB, isAlamatLengkapConv, hitungOngkir, resolveGoogleMapsUrl, reverseGeocode, resolveHargaBundling, MENGANTAR_ORIGIN_ID } = require('./_lib/wilayah');
const { transcribeAudio } = require('./_lib/media');
const { sendWA } = require('./_lib/send');
const { buildTemplatePrompt, buildOngkirInjeksi } = require('./_lib/prompt-builder');
const { buildCustomerConfirmMsg, handleCODClosing } = require('./_lib/order');
const { isSetujuSingkat, isPesanMintaKonfirmasi, isTanyaTanpaSetuju } = require('./_lib/confirm-fastpath');
const { processMarkers } = require('./_lib/process-markers');
const { customerMintaFoto } = require('./_lib/penanda-foto');
const { kirimFotoProduk } = require('./_lib/foto-produk');
const { cekRepeatOrder, isiUlangWilayahRepeat, sudahClosingAktif } = require('./_lib/repeat-order');
const { getChatModel } = require('./_lib/source-config');
const { resolveWilayahPreClaude, bacaAlamatDetail } = require('./_lib/auto-wilayah');
const { siapkanWilayah, saranStr, cocokkanAlamat } = require('./_lib/wilayah-matcher');
const { isNoCOD, buildNoCODRule, cariTawaranCOD, bersihkanTawaranCOD, barisKurirTF, awalanTanpaCOD } = require('./_lib/no-cod');
const { BUKTI_TF_MSG_PREFIX, rekeningStatusLabel, isTransferMetode, metodeBayarAktif, needsFallbackQC, pesananSudahLunas, submitBuktiTfQC, submitBuktiTfFallbackQC } = require('./_lib/bukti-tf-qc');
const { teksUntukDeteksiBatal, adaKataBatal, konfirmasiBatalAktif, kunciOrderBatal, orderBisaDibatalkan, cekNiatBatal, klasifikasiJawabanBatal, pesanTanyaBatal, notifBatal } = require('./_lib/batal');
const { skemaTahanAda, bolehOrderLagiDitahan, prosesJawabanPembeli } = require('./_lib/tahan-order');
const { detectVoucher, validateVoucher, parseVoucherDiscount, getActiveVoucher, redeemVoucher, applyVoucherToOngkir, applyVoucherToHarga, isManualVoucher } = require('./_lib/voucher');

// Ambil objek JSON dari jawaban vision (boleh dibungkus ```json atau ada teks lain).
// Return null kalau tidak ada JSON utuh (mis. jawaban kepotong max_tokens).
function parseVisionJSON(raw) {
  if (!raw) return null;
  const teks = raw.replace(/```(?:json)?/gi, '');
  const awal = teks.indexOf('{');
  const akhir = teks.lastIndexOf('}');
  if (awal < 0 || akhir <= awal) return null;
  try {
    const obj = JSON.parse(teks.slice(awal, akhir + 1));
    return (obj && typeof obj === 'object' && obj.tipe) ? obj : null;
  } catch (_) {
    return null;
  }
}

const WEBHOOK_SECRET     = process.env.WEBHOOK_SECRET;
const WA_GROUP_JID       = process.env.WA_GROUP_JID;

/* ── MAIN HANDLER ─────────────────────────────────────────── */
module.exports = async function handler(req, res) {
  // Vercel body size config
  if (req.method === 'POST' && !req.body) {
    return res.status(400).json({ ok: false, reason: 'no_body' });
  }
  if (req.method === 'GET') return res.status(200).send('Webhook Baileys aktif ✅');
  if (req.method !== 'POST') return res.status(405).end();

  try {
    const body = req.body || {};

    // Verifikasi secret
    console.log(`Secret check: body="${body.secret}" env="${WEBHOOK_SECRET}"`);
    if (body.secret !== WEBHOOK_SECRET) {
      console.warn('Secret tidak valid — tidak cocok');
      return res.status(200).json({ ok: false, reason: 'invalid_secret' });
    }

    const reply_jid   = body.reply_jid || normalizeWA(body.wa_number || ''); // untuk kirim WA (LID atau normal)
    const wa_number   = normalizeWA(body.wa_number || '');                  // nomor asli untuk disimpan ke customer
    const pushName    = body.push_name || wa_number;
    const msgId       = body.msg_id || null;  // WA message ID dari Baileys
    let message       = String(body.message || '').trim();
    const messageType = body.message_type || 'text';
    const mediaUrl    = body.media_url || null;
    const referral    = body.referral || null; // dari CTWA
    let vnTranskripsi = null; // isi voice note yang bersih (dipakai deteksi batal, bukan bungkus [SISTEM ...])
    if (referral) console.log(`[ctwa] referral:`, JSON.stringify(referral));

    // ── Idempotency check: skip kalau msg_id sudah pernah diproses ──
    if (msgId) {
      const alreadyProcessed = await sbGet('conv_messages', `?wamid=eq.${encodeURIComponent(msgId)}&limit=1`);
      if (alreadyProcessed.length) {
        console.log(`[dedup] msg_id ${msgId} sudah diproses, skip`);
        return res.status(200).json({ ok: true, skipped: 'duplicate_msgid' });
      }
    }

    console.log(`wa_number="${wa_number}" reply_jid="${reply_jid}" message="${message}" type="${messageType}"`);

    // Skip message types yang bukan chat (protocol, reaction, dll)
    const SKIP_TYPES = ['protocolMessage', 'reactionMessage', 'senderKeyDistributionMessage', 'ephemeralMessage'];
    if (SKIP_TYPES.includes(messageType) || (message && message.startsWith('[protocolMessage'))) {
      console.log(`[skip] ${messageType} — bukan chat, ga perlu diproses`);
      return res.status(200).json({ ok: true, skipped: 'non_chat_message' });
    }

    if (!reply_jid || (!message && messageType === 'text')) {
      console.warn('wa_number atau message kosong');
      return res.status(200).json({ ok: false, reason: 'empty_message' });
    }

    console.log(`Pesan dari ${pushName} (${wa_number}): ${message.slice(0, 80)}`);

    // ── Resolve userId + product dari session_id ──────────────
    // Multi-WA: coba cari produk langsung via wa_session_id (1 WA = 1 produk)
    // Fallback: session_id = user_id (backward compat, produk pertama)
    const sessionId = body.session_id;
    if (!sessionId) {
      console.warn('session_id kosong');
      return res.status(200).json({ ok: false, reason: 'no_session_id' });
    }
    let userId, product, sumber;
    const prodBySession = await sbGet('products',
      `?wa_session_id=eq.${encodeURIComponent(sessionId)}&aktif=eq.true&limit=1`
    ).catch(() => []);
    if (prodBySession.length) {
      product = prodBySession[0];
      userId  = product.user_id;
      sumber  = 'inbound';
      // Deteksi CTWA — kalau ada referral dari iklan, pasti CTWA
      if (referral?.ad_id || referral?.headline) {
        sumber = 'ctwa';
      }
      console.log(`[multi-wa] produk "${product.nama}" via wa_session_id`);
    } else {
      // Fallback lama: session_id = user_id
      userId = sessionId;
      const resolved = await resolveProduct(userId, referral, message);
      product = resolved.product;
      sumber  = resolved.sumber;
    }

    // session WA yang dipakai untuk kirim balas — selalu pakai session yang nerima pesan
    // bukan lookup dari produk, karena 1 session = 1 WA = balas lewat sini
    const waSession = sessionId;

    // ── Pending Greeting: cek & kirim greeting form yang sudah lewat 3 menit ──
    // Skip kalau produk dalam Mode Pasif (warm up — bot hanya reply)
    const waMode = product?.wa_mode || 'active';
    if (waMode === 'passive') {
      console.log(`[greeting] Skip — produk "${product?.nama}" dalam Mode Pasif`);
    }
    // Dijalankan setiap ada webhook masuk (piggyback), non-blocking
    const GREETING_DELAY_MS = 3 * 60 * 1000;
    if (waMode !== 'passive') (async () => {
      try {
        const pendingConvs = await sbGet('conversations',
          // Filter pending_greeting di query (->> supaya JSON null ikut kebuang): conv baru/diproses per user bisa > 1000 (batas baris Supabase)
          `?user_id=eq.${userId}&status=in.(baru,diproses)&state->>pending_greeting=not.is.null&select=id,state`
        );
        for (const pc of pendingConvs) {
          const pg = pc.state?.pending_greeting;
          if (!pg?.created_at) continue;
          const elapsed = Date.now() - new Date(pg.created_at).getTime();
          if (elapsed < GREETING_DELAY_MS) continue;

          // Cek ada pesan customer belum (kalau ada = sudah redirect, skip)
          const custMsgs = await sbGet('conv_messages',
            `?conversation_id=eq.${pc.id}&role=eq.customer&limit=1`
          ).catch(() => []);
          if (custMsgs.length) {
            await updateConvState(pc.id, { pending_greeting: null }).catch(() => {});
            console.log(`[greeting] conv ${pc.id}: customer sudah chat duluan, skip`);
            continue;
          }

          // Claim dulu (atomic) — hapus pending_greeting SEBELUM kirim, cegah race condition
          await updateConvState(pc.id, { pending_greeting: null }).catch(() => {});

          // Kirim greeting
          console.log(`[greeting] Kirim ke ${pg.wa_number} (delay ${Math.round(elapsed/1000)}s)`);
          try {
            await sendWA(pg.wa_session, pg.wa_number, pg.message, true); // isOutbound = true
            await saveMessage(pc.id, 'ai', pg.message).catch(() => {});
          } catch(sendErr) {
            await saveMessage(pc.id, 'cs', `⚠️ Gagal kirim greeting ke ${pg.wa_number}: ${sendErr.message}`).catch(() => {});
          }
        }
      } catch(e) {
        console.error('[greeting] Error:', e.message);
      }
    })(); // fire-and-forget, tidak blocking response

    // ── Ambil rekening dari users table ───────────────────────
    const userRows = await sbGet('users', `?id=eq.${userId}&select=rekening,anthropic_key,group_jid,qc_group_jid,ops_group_jid,pengiriman_group_jid,mengantar_origin_id,mengantar_area_id,default_sumber&limit=1`).catch(() => []);
    const userRekening      = userRows[0]?.rekening            || null;
    const userAnthropicKey  = userRows[0]?.anthropic_key       || null;
    const ai = resolveAI(product, userAnthropicKey);
    const aiKey = ai.key;
    const aiBase = ai.base;
    const aiFallback = ai.fallback;
    const userGroupJid      = userRows[0]?.group_jid            || WA_GROUP_JID;
    const QC_GROUP_JID      = userRows[0]?.qc_group_jid || process.env.QC_GROUP_JID || userGroupJid;
    const OPS_GROUP_JID_USER = userRows[0]?.ops_group_jid || process.env.OPS_GROUP_JID || userGroupJid;
    const PENGIRIMAN_GROUP_JID = userRows[0]?.pengiriman_group_jid || null;
    const userMngOriginId   = userRows[0]?.mengantar_origin_id  || MENGANTAR_ORIGIN_ID; // warehouse ID (buat order)
    const userMngAreaId     = userRows[0]?.mengantar_area_id    || MENGANTAR_ORIGIN_ID; // address _id (cek ongkir)
    const userDefaultSumber = userRows[0]?.default_sumber       || null;
    console.log(`[user] warehouseId=${userMngOriginId} areaId=${userMngAreaId}`);
    console.log(`Produk: ${product?.nama || 'tidak diketahui'} (${sumber})`);

    // Model AI: jika user set default_sumber di settings → pakai model sesuai itu
    const chatModel = getChatModel(sumber, userDefaultSumber);

    // ── Deteksi leads dari form web (pesan mengandung "isi form" + nama) ───
    let sumberFinal = sumber;
    const isFormLead = /isi form|sudah isi|formulir|form pemesanan|form order/i.test(message);
    let namaFromForm = null;
    if (isFormLead) {
      sumberFinal = 'form';
      // Extract nama: "atas nama X", "nama saya X", "nama: X"
      const namaMatch = message.match(/atas nama\s+([A-Za-z\s]+?)(?:[,.\n]|$)/i)
        || message.match(/nama saya\s+([A-Za-z\s]+?)(?:[,.\n]|$)/i)
        || message.match(/nama\s*[:=]\s*([A-Za-z\s]+?)(?:[,.\n]|$)/i);
      if (namaMatch) namaFromForm = namaMatch[1].trim();
      console.log(`[form lead] detected — nama: ${namaFromForm || '(tidak terdeteksi)'}`);
    }

    // ── Sumber lead per produk (setting di tab Info produk) ───
    // Produk diset "Form" → chat baru yang bukan dari klik iklan (tanpa referral CTWA)
    // dihitung lead form, walau token order ADSY tidak datang. Hanya label & state
    // (is_form_lead), prompt AI tidak berubah. Produk "CTWA"/kosong = perilaku lama.
    if (sumberFinal === 'inbound' && product?.sumber_lead === 'form') {
      sumberFinal = 'form';
      console.log(`[sumber-lead] produk "${product.nama}" diset Form → chat dilabel form`);
    }

    // ── Find/create customer & conversation ───────────────────
    const customer = await findOrCreateCustomer(userId, wa_number, namaFromForm || pushName, reply_jid);

    // Update nama dari form kalau lebih lengkap dari push_name
    if (namaFromForm && namaFromForm !== customer.nama) {
      await sbPatch('customers', `?id=eq.${customer.id}`, { nama: namaFromForm }).catch(() => {});
      customer.nama = namaFromForm;
      console.log(`[form lead] Update nama customer: ${namaFromForm}`);
    }

    // Simpan reply_jid (bisa berupa LID format seperti 224029940129807@lid)
    // supaya CS dari dashboard bisa kirim ke JID yang benar
    if (reply_jid && reply_jid !== customer.reply_jid) {
      await sbPatch('customers', `?id=eq.${customer.id}`, { reply_jid }).catch(() => {});
      customer.reply_jid = reply_jid;
    }

    const conversation = await findOrCreateConversation(userId, customer.id, sumberFinal, product?.id);

    // Update produk ke conversation jika baru ketemu
    if (product?.id && !conversation.product_id) {
      await sbPatch('conversations', `?id=eq.${conversation.id}`, { product_id: product.id });
    }

    // ── Customer chat duluan → hapus pending_greeting (redirect berhasil) ──
    const convStatePre = conversation.state || {};
    if (convStatePre.pending_greeting) {
      console.log(`[greeting] Customer ${wa_number} chat duluan — pending_greeting dihapus (redirect berhasil)`);
      await updateConvState(conversation.id, { pending_greeting: null });
      convStatePre.pending_greeting = null;
    }

    // ── Transcribe voice note jika ada (Groq Whisper) ─────────
    if (messageType === 'audio' && mediaUrl) {
      const transkripsi = await transcribeAudio(mediaUrl);
      // Cek apakah hasil transkripsi bermakna (bukan noise)
      // Noise = tidak ada huruf/angka sama sekali, ATAU terlalu banyak huruf berulang (5+ kali, >5 kemunculan)
      const isNoise = !transkripsi || transkripsi.trim().length < 3
        || /^[^a-zA-Z0-9\u00C0-\u024F\u4E00-\u9FFF\u0600-\u06FF]*$/.test(transkripsi)
        || (transkripsi.match(/([a-zA-Z])\1{4,}/g) || []).length > 5; // huruf berulang 5+ kali, >5 kemunculan

      if (transkripsi && !isNoise) {
        console.log(`VN transcribed: ${transkripsi.slice(0, 80)}`);
        vnTranskripsi = transkripsi;
        message = `[SISTEM: Customer kirim voice note, isi: "${transkripsi}". Balas sesuai isi voice note tersebut, jangan bilang tidak bisa dengar VN.]`;
      } else {
        console.log(`VN noise/gagal: ${transkripsi}`);
        message = `[SISTEM: Customer kirim voice note tapi isinya tidak jelas/noise. Minta customer kirim ulang VN-nya atau ketik pesannya.]`;
      }
    }

    // ── Handle sticker, video, dokumen, dan media lain ─────────
    if (messageType === 'sticker') {
      message = `[SISTEM: Customer kirim sticker. Balas dengan ramah dan lanjutkan percakapan, jangan bilang tidak bisa lihat sticker.]`;
    } else if (messageType === 'video') {
      message = `[SISTEM: Customer kirim video. Tanya dengan ramah apa isi videonya atau minta jelaskan dalam bentuk teks/foto.]`;
    } else if (messageType === 'document') {
      message = `[SISTEM: Customer kirim dokumen/file. Tanya dengan ramah isi dokumennya apa, karena sistem tidak bisa baca dokumen.]`;
    } else if (messageType === 'location') {
      // Location biasanya sudah di-handle via Google Maps URL, tapi kalau native location:
      if (!message || message === '[location]') {
        message = `[SISTEM: Customer kirim lokasi. Konfirmasi nama kota/kecamatannya untuk cek ongkir.]`;
      }
    }

    // ── Analisa gambar jika ada (Claude Vision) ────────────────
    let imageAnalysis = null;
    if (messageType === 'image' && mediaUrl && mediaUrl.startsWith('data:image')) {
      try {
        // Deteksi media type dari data URL (jpeg, png, webp, gif) — case-insensitive
        const mediaTypeMatch = mediaUrl.match(/^data:image\/([a-z0-9]+);base64,/i);
        const imageFormat = (mediaTypeMatch?.[1] || 'jpeg').toLowerCase();
        const mediaType = `image/${imageFormat}`;
        const base64Data = mediaUrl.replace(/^data:image\/[a-z0-9]+;base64,/i, '');

        const visionBody = JSON.stringify({
            model: 'claude-haiku-5-5',
            // 300 terlalu kecil: jawaban JSON (13 field + objek ktp/alamat_img) sering kepotong
            // di tengah → tidak ada kurung tutup → dianggap "vision tidak balikin JSON".
            max_tokens: 1024,
            messages: [{
              role: 'user',
              content: [
                {
                  type: 'image',
                  source: { type: 'base64', media_type: mediaType, data: base64Data },
                },
                {
                  type: 'text',
                  text: `Analisa gambar ini. Tentukan tipenya:

1. "bukti_tf" — Bukti transfer/pembayaran bank. HARUS ada ciri-ciri JELAS seperti:
   - Struk/receipt transfer bank (BCA, BRI, Mandiri, BNI, dll)
   - Screenshot m-banking/e-banking yang menunjukkan transaksi berhasil
   - Ada info: nominal transfer, nama bank, nomor rekening tujuan, status "berhasil/sukses"
   - BUKAN: screenshot dashboard, laporan, tabel data, chat, website umum, atau gambar random yang kebetulan ada angka

2. "ktp" — KTP (Kartu Tanda Penduduk) Indonesia

3. "alamat" — Screenshot/foto yang mengandung alamat pengiriman (dari app e-commerce, chat, kertas, dll)

4. "lainnya" — Gambar lain yang BUKAN bukti transfer, bukan KTP, bukan alamat. Contoh: screenshot dashboard, laporan, produk, chat biasa, meme, dll.

PENTING: Kalau ragu apakah bukti transfer atau bukan → pilih "lainnya". Hanya pilih "bukti_tf" kalau JELAS terlihat struk/receipt transaksi bank.

Rekening tujuan yang valid di sistem: ${userRekening || '(tidak ada)'}

Jawab HANYA dengan satu objek JSON (tanpa teks lain, tanpa \`\`\`). "keterangan" cukup 1 kalimat pendek (maks 25 kata).
{
  "tipe": "bukti_tf" atau "ktp" atau "alamat" atau "lainnya",
  "is_bukti_tf": true/false,
  "keterangan": "penjelasan singkat isi gambar",
  "bank": "nama bank pengirim jika ada",
  "nominal": "nominal transfer jika terbaca",
  "tanggal": "tanggal jika ada",
  "no_rekening_tujuan": "nomor rekening tujuan yang tertera di struk",
  "rekening_cocok": true/false/null,
  "ktp": {
    "nama": "nama lengkap di KTP",
    "alamat": "isi kolom ALAMAT di KTP (jalan/gang/nomor/RT/RW)",
    "kelurahan": "nama kelurahan/desa",
    "kecamatan": "nama kecamatan",
    "kota": "nama kota atau kabupaten",
    "provinsi": "nama provinsi"
  },
  "alamat_img": {
    "nama": "nama penerima jika ada",
    "hp": "nomor HP jika ada",
    "alamat": "alamat lengkap (jalan, nomor, RT/RW, detail)",
    "kelurahan": "kelurahan/desa jika ada",
    "kecamatan": "kecamatan jika ada",
    "kota": "kota/kabupaten jika ada",
    "provinsi": "provinsi jika ada",
    "kodepos": "kode pos jika ada"
  }
}

Field "ktp" hanya diisi jika tipe = "ktp", selainnya null.
Field "alamat_img" hanya diisi jika tipe = "alamat", selainnya null.
rekening_cocok: true jika cocok dengan rekening sistem, false jika tidak, null jika tidak terbaca.`,
                },
              ],
            }],
        });

        // Panggil vision lewat panggilAI: primary 20 detik → kalau error/429/timeout/jawaban bukan JSON,
        // pindah ke cadangan (Anthropic direct) 15 detik. Dulu timeout primary tidak di-fallback.
        const jawabVision = await panggilAI({
          key: aiKey, base: aiBase, fallback: aiFallback, label: 'vision',
          body: visionBody, timeoutMs: 20000, fallbackTimeoutMs: 15000,
          cek: data => !!parseVisionJSON((data?.content || []).filter(b => b.type === 'text').map(b => b.text || '').join('\n')),
        });
        const hasil = jawabVision
          ? { analysis: parseVisionJSON((jawabVision.data.content || []).filter(b => b.type === 'text').map(b => b.text || '').join('\n')) }
          : {};
        if (!jawabVision) console.warn('[vision] analisis gambar gagal (primary + cadangan)');
        imageAnalysis = hasil.analysis || null;
        console.log('Image analysis:', JSON.stringify(imageAnalysis));
      } catch(e) {
        console.error('Vision error:', e.message);
      }
    }

    // ── Fallback: image tapi media gagal download → tetap handle ──
    // (nama variabel lama: dipakai juga saat foto ada tapi analisis AI gagal / tidak balikin JSON)
    let imageDownloadFailed = false;
    if (messageType === 'image' && !imageAnalysis) {
      imageDownloadFailed = true;
      if (mediaUrl) console.warn(`[webhook] Image ada tapi analisis gambar gagal (vision tidak balikin JSON)`);
      else console.warn(`[webhook] Image tanpa mediaUrl — download gagal di worker`);
    }

    // ── Upload gambar ke Storage (kalau ada) ──
    let chatImageUrl = null;
    if (messageType === 'image' && mediaUrl && mediaUrl.startsWith('data:image')) {
      try {
        const imgMatch = mediaUrl.match(/^data:image\/([a-z0-9]+);base64,/i);
        const ext = imgMatch?.[1] || 'jpeg';
        const imgBuffer = Buffer.from(mediaUrl.replace(/^data:image\/[a-z0-9]+;base64,/i, ''), 'base64');
        const filename = `${conversation.id}_${Date.now()}.${ext}`;
        const uploadRes = await fetch(`${SUPABASE_URL}/storage/v1/object/chat-images/${filename}`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`, 'Content-Type': `image/${ext}`, 'x-upsert': 'true' },
          body: imgBuffer,
        });
        if (uploadRes.ok) {
          chatImageUrl = `${SUPABASE_URL}/storage/v1/object/public/chat-images/${filename}`;
        } else {
          console.error(`[chat-img] Upload gagal: ${uploadRes.status}`);
        }
      } catch(e) { console.error('[chat-img] Upload error:', e.message); }
    }

    // ── Simpan pesan masuk ─────────────────────────────────────
    const msgText = message || (imageAnalysis
      ? imageAnalysis.tipe === 'ktp'
        ? `[KTP terkirim — ${imageAnalysis.ktp?.nama || 'nama tidak terbaca'}]`
        : imageAnalysis.tipe === 'alamat'
        ? `[Foto alamat terkirim — ${imageAnalysis.alamat_img?.nama || ''} ${imageAnalysis.alamat_img?.kota || ''}]`.trim()
        : `[Gambar terkirim — ${imageAnalysis.is_bukti_tf ? `Bukti TF ${imageAnalysis.bank || ''} ${imageAnalysis.nominal || ''}`.trim() : 'Bukan bukti transfer'}]`
      : `[${messageType}]`);
    const savedMsg = await saveMessage(conversation.id, 'customer', msgText, msgId, chatImageUrl);
    // Kalau duplicate wamid (race condition) → pesan sudah diproses webhook lain, stop
    if (msgId && (!savedMsg || !savedMsg.length)) {
      console.log(`[webhook] Duplicate wamid ${msgId} — pesan sudah diproses, skip`);
      return res.status(200).json({ ok: true, skipped: 'duplicate_wamid' });
    }
    const savedMsgId = savedMsg?.[0]?.id;

    // ── QC bukti TF SEBELUM debounce ──────────────────────────
    // Customer sering kirim bukti TF lalu langsung pesan susulan (mis. "Done"). Request gambar
    // ini lalu di-skip debounce, padahal insert transfer_qc + notif grup QC ada di request ini.
    // Jadi QC dikerjakan di sini; debounce di bawah hanya boleh skip balasan AI-nya.
    // Conversation eskalasi tetap tidak di-QC otomatis (sama seperti sebelumnya).
    let earlyQC = null; // { kind: 'tf' | 'fallback', ok: boolean }
    if (conversation.status !== 'eskalasi') {
      const qcState = conversation.state || {};
      const qcCtx = {
        userId, customer, conversation, product, convState: qcState,
        waSession, qcGroupJid: QC_GROUP_JID,
      };
      if (imageAnalysis?.is_bukti_tf) {
        // Bukti TF saat awaiting_order_confirm Transfer → treat sebagai bukti TF (lihat handler konfirmasi di bawah)
        if ((qcState.awaiting_order_confirm || qcState.awaiting_order_correction)
            && (qcState.order_snapshot?.metode || '').toLowerCase() === 'transfer') {
          console.log(`[awaiting-confirm] Customer kirim bukti TF saat awaiting_order_confirm → skip ke bukti TF handler`);
          await updateConvState(conversation.id, { awaiting_order_confirm: false, awaiting_bukti_tf: true }).catch(() => {});
          qcState.awaiting_order_confirm = false;
          qcState.awaiting_bukti_tf = true;
        }
        const r = await submitBuktiTfQC({ ...qcCtx, imageAnalysis, mediaUrl });
        earlyQC = { kind: 'tf', ok: r.ok, sudahAcc: !!r.sudahAcc, orderId: r.orderId || null };
      } else if (imageDownloadFailed && !imageAnalysis && needsFallbackQC(qcState)) {
        const r = await submitBuktiTfFallbackQC({ ...qcCtx, buktiUrl: chatImageUrl });
        earlyQC = { kind: 'fallback', ok: r.ok, sudahAcc: !!r.sudahAcc, orderId: r.orderId || null };
      }
      // Bukti ulang untuk pembayaran yang sudah di-ACC tidak masuk antrian QC → jangan set awaiting_qc_tf
      if (earlyQC?.ok && !earlyQC.sudahAcc) qcState.awaiting_qc_tf = true;
      conversation.state = qcState;
    }

    // ── Debounce: kalau customer kirim 2+ pesan cepat, proses hanya yang terakhir ──
    // 2500ms cukup untuk menangkap ketikan cepat berturut-turut
    await new Promise(r => setTimeout(r, 2500));
    if (savedMsgId) {
      const latestMsg = await sbGet('conv_messages',
        `?conversation_id=eq.${conversation.id}&role=eq.customer&order=created_at.desc&limit=1`
      );
      if (latestMsg[0]?.id && latestMsg[0].id !== savedMsgId) {
        console.log(`Debounce: ada pesan lebih baru (${latestMsg[0].id}), skip${earlyQC ? ` (QC bukti TF sudah diproses: ${earlyQC.ok ? 'OK' : 'gagal'})` : ''}`);
        return res.status(200).json({ ok: true, skipped: 'debounced' });
      }
    }

    // ── Cek apakah sudah eskalasi → AI diam, CS manusia yang balas ──
    if (conversation.status === 'eskalasi') {
      console.log(`Conversation ${conversation.id} status eskalasi — AI skip, tunggu CS manusia`);
      // Tetap update last_msg_at agar inbox sort benar
      await sbPatch('conversations', `?id=eq.${conversation.id}`, {
        last_msg_at: new Date().toISOString(),
      }).catch(() => {});
      return res.status(200).json({ ok: true, skipped: 'eskalasi' });
    }

    // ── State conversation ────────────────────────────────────
    const convState = conversation.state || {};
    // Nomor pernah RTS → COD dimatikan (state.cod_blacklist di-set database). hitungOngkir membaca flag ini.
    if (product) product._codBlacklist = !!convState.cod_blacklist;

    // ── Bukti TF baru masuk dari request lain (pesan susulan setelah gambar) ──
    // conversation.state dibaca di awal request, sebelum request gambar selesai QC.
    // Kalau di batch pesan customer yang belum dibalas ada gambar, ambil ulang flag QC
    // supaya AI bilang bukti TF sedang dicek finance, bukan minta bukti lagi / proses konfirmasi.
    let gambarBelumMasukQC = false;
    if (!imageAnalysis && !imageDownloadFailed && !convState.awaiting_qc_tf) {
      const recentMsgs = await sbGet('conv_messages',
        `?conversation_id=eq.${conversation.id}&order=created_at.desc&limit=6&select=role,isi,media`
      ).catch(() => []);
      const pendingBatch = [];
      for (const m of recentMsgs) {
        if (m.role !== 'customer') break;
        pendingBatch.push(m);
      }
      const adaGambarBaru = pendingBatch.some(m => m.media || (m.isi || '').startsWith(BUKTI_TF_MSG_PREFIX));
      if (adaGambarBaru) {
        for (let attempt = 0; attempt < 2 && !convState.awaiting_qc_tf; attempt++) {
          if (attempt > 0) await new Promise(r => setTimeout(r, 1500));
          const fresh = await sbGet('conversations', `?id=eq.${conversation.id}&select=state&limit=1`).catch(() => []);
          const freshState = fresh[0]?.state || {};
          if (freshState.awaiting_qc_tf) {
            convState.awaiting_qc_tf = true;
            if ('awaiting_order_confirm' in freshState) convState.awaiting_order_confirm = freshState.awaiting_order_confirm;
            if ('awaiting_bukti_tf' in freshState) convState.awaiting_bukti_tf = freshState.awaiting_bukti_tf;
            console.log(`[qc-tf] Bukti TF dari pesan sebelumnya sudah masuk QC → awaiting_qc_tf`);
          }
        }
        // Hanya untuk chat yang memang menunggu bukti TF / pilih Transfer.
        // Pesanan yang sudah closing & lunas: gambar ulang disimpan sebagai bukti tambahan, bukan "belum masuk QC".
        gambarBelumMasukQC = !convState.awaiting_qc_tf && needsFallbackQC(convState) && !pesananSudahLunas(convState);
      }
    }

    // ── Auto-backfill closed_order_id untuk conversation lama yang sudah closing tapi belum punya ID ──
    if (!convState.closed_order_id) {
      const existingOrders = await sbGet('orders_new', `?conversation_id=eq.${conversation.id}&order=created_at.desc&limit=1`).catch(() => []);
      if (existingOrders.length) {
        convState.closed_order_id = existingOrders[0].id;
        await updateConvState(conversation.id, { closed_order_id: existingOrders[0].id }).catch(() => {});
        console.log(`[backfill] closed_order_id set untuk conv ${conversation.id} → order ${existingOrders[0].id}`);
      }
    }

    // ── Repeat order: chat sudah pernah closing, tapi order sebelumnya sudah beres ──
    // Penanda closing (closed_order_id) TIDAK dilepas. Kalau semua order di chat ini sudah
    // selesai/cancel/retur → bot boleh layani order baru (label Repeat Order saat insert).
    // Data lama (alamat, kelurahan, kecamatan, kab, kodepos) dipakai ulang → bot cukup
    // konfirmasi "kirim ke alamat yang sama?", tidak tanya wilayah dari nol.
    if (convState.closed_order_id && !convState.order_placed) {
      const cekRepeat = await cekRepeatOrder(conversation.id, customer?.id);
      const bolehRepeat = !cekRepeat.masihJalan;
      if (!!convState.repeat_order_boleh !== bolehRepeat) {
        await updateConvState(conversation.id, { repeat_order_boleh: bolehRepeat }).catch(() => {});
        console.log(`[repeat] conv ${conversation.id} repeat_order_boleh=${bolehRepeat}${cekRepeat.masihJalan ? ` (order ${cekRepeat.masihJalan.id} masih ${cekRepeat.masihJalan.status})` : ''}`);
      }
      convState.repeat_order_boleh = bolehRepeat;

      // Aturan tahan order (setelah migration): order lama di chat ini masih jalan tidak lagi
      // mengunci chat. Kalau customer sendiri jelas minta order lagi, bot boleh proses —
      // database menahan order baru (tidak bisa diresi) sampai paket lama beres.
      const orderJalanId = (cekRepeat.masihJalan?.id && await skemaTahanAda()) ? cekRepeat.masihJalan.id : null;
      if ((convState.order_jalan_id || null) !== orderJalanId) {
        await updateConvState(conversation.id, { order_jalan_id: orderJalanId }).catch(() => {});
      }
      convState.order_jalan_id = orderJalanId;

      if (bolehRepeat && !convState.wilayah && !convState.wilayah_data && product) {
        const isi = await isiUlangWilayahRepeat({ conversation, convState, customer, orderSebelum: cekRepeat.orderSebelum })
          .catch(e => { console.error('[repeat] isi ulang wilayah gagal:', e.message); return null; });
        if (isi) Object.assign(convState, isi);
      }
    }

    // ── Order ditahan: pembeli sedang ditanya "order kedua tetap dikirim?" ──
    // Jawaban jelas (YA / TIDAK) diproses tanpa AI; jawaban lain lanjut ke AI biasa.
    if (convState.tahan_tanya_order_id && message) {
      const jt = await prosesJawabanPembeli({ conversation, convState, pesan: message })
        .catch(e => { console.error('[tahan] proses jawaban gagal:', e.message); return { handled: false }; });
      if (jt.handled) {
        const { wamid: wamid_t } = await sendWA(waSession, reply_jid, jt.balasan).catch(() => ({}));
        await saveMessage(conversation.id, 'ai', jt.balasan, wamid_t).catch(() => {});
        return res.status(200).json({ ok: true, action: `tahan_${jt.hasil}` });
      }
    }

    // ── Voucher code detection ─────────────────────────────────
    const voucherCode = detectVoucher(message);
    if (voucherCode) {
      const vResult = await validateVoucher(voucherCode, customer.wa_number);
      if (vResult.valid) {
        const disc = parseVoucherDiscount(vResult.voucher.prize_name);
        const discLabel = disc.type === 'gratis_ongkir' ? 'Gratis Ongkir'
          : disc.type === 'potongan_ongkir' ? `Potongan Ongkir Rp${disc.value.toLocaleString('id-ID')}`
          : disc.type === 'potongan_ongkir_persen' ? `Potongan Ongkir ${disc.value}%`
          : disc.type === 'diskon_produk_persen' ? `Diskon Produk ${disc.value}%`
          : disc.type === 'diskon_persen' ? `Diskon ${disc.value}%`
          : disc.type === 'voucher_manual' ? vResult.voucher.prize_name
          : disc.type === 'hadiah_produk' ? vResult.voucher.prize_name
          : vResult.voucher.prize_name;

        // Voucher manual (token listrik, pulsa, hadiah produk) → notif admin, langsung redeem
        if (isManualVoucher(vResult.voucher.prize_name)) {
          await redeemVoucher(voucherCode, null);
          const replyManual = `✅ Voucher *${voucherCode}* berhasil diklaim kak! 🎉\n\nHadiah: *${discLabel}*\nTim kami akan segera memproses hadiah kakak ya, mohon ditunggu 🙏`;
          const { wamid: wamid_vm } = await sendWA(waSession, reply_jid, replyManual).catch(() => ({}));
          await saveMessage(conversation.id, 'ai', replyManual, wamid_vm);
          // Notif admin via group WA
          if (WA_GROUP_JID) {
            const namaCustomer = customer?.nama || customer?.wa_number || '-';
            const notifAdmin = `🎁 *KLAIM HADIAH SPIN WHEEL*\n\nCustomer: ${namaCustomer}\nHP: ${customer?.wa_number || '-'}\nKode: ${voucherCode}\nHadiah: *${discLabel}*\n\nMohon segera diproses ya! 🙏`;
            await sendWA(waSession, WA_GROUP_JID, notifAdmin).catch(() => {});
          }
          return res.status(200).json({ ok: true, action: 'voucher_manual_claimed' });
        }

        // Voucher auto (diskon ongkir, diskon produk) → simpan di conv state
        await updateConvState(conversation.id, {
          active_voucher: { code: voucherCode, prize_name: vResult.voucher.prize_name, prize_emoji: vResult.voucher.prize_emoji, disc },
        });
        const replyVoucher = `✅ Voucher *${voucherCode}* berhasil diklaim kak! 🎉\n\nHadiah: *${discLabel}*\nVoucher akan otomatis diterapkan di pesanan kakak berikutnya ya 😊`;
        const { wamid: wamid_v } = await sendWA(waSession, reply_jid, replyVoucher).catch(() => ({}));
        await saveMessage(conversation.id, 'ai', replyVoucher, wamid_v);
        return res.status(200).json({ ok: true, action: 'voucher_claimed' });
      } else if (vResult.error !== 'Kode voucher kosong') {
        const replyInvalid = `Maaf kak, voucher *${voucherCode}* ${vResult.error === 'Kode voucher tidak ditemukan' ? 'tidak valid' : vResult.error.toLowerCase()} 😔`;
        const { wamid: wamid_vi } = await sendWA(waSession, reply_jid, replyInvalid).catch(() => ({}));
        await saveMessage(conversation.id, 'ai', replyInvalid, wamid_vi);
        return res.status(200).json({ ok: true, action: 'voucher_invalid' });
      }
    }

    // ── Riwayat chat singkat untuk deteksi batal (pesan sebelum pesan yang sedang diproses) ──
    const ambilRiwayatBatal = async () => {
      const rows = await sbGet('conv_messages',
        `?conversation_id=eq.${conversation.id}&order=created_at.desc&limit=12&select=id,role,isi`).catch(() => []);
      const idx = (rows || []).findIndex(m => m.id === savedMsgId);
      const lebihLama = idx >= 0 ? rows.slice(idx + 1) : (rows || []);
      return lebihLama.filter(m => m.isi).slice(0, 8).reverse();
    };

    // ── Jawaban customer atas pertanyaan "pesanannya mau dibatalkan?" ──
    // Order baru dibatalkan kalau customer jawab YA. TIDAK → lanjut. Jawaban lain → alur biasa, pertanyaan tetap menunggu.
    const pendingBatal = convState.cancel_confirm_pending;
    if (pendingBatal && !konfirmasiBatalAktif(pendingBatal)) {
      await updateConvState(conversation.id, { cancel_confirm_pending: null }).catch(() => {});
      convState.cancel_confirm_pending = null;
      console.log(`[CANCEL-KONFIRM] Conv ${conversation.id} pertanyaan batal kedaluwarsa, dihapus`);
    } else if (pendingBatal) {
      const teksJawab = teksUntukDeteksiBatal(message, vnTranskripsi);
      const jawab = teksJawab
        ? await klasifikasiJawabanBatal({ teks: teksJawab, riwayat: await ambilRiwayatBatal(), aiKey, aiBase, aiFallback })
        : 'LAIN';
      console.log(`[CANCEL-KONFIRM] Conv ${conversation.id} jawaban: ${jawab}`);
      const kirimBalasan = async (teks) => {
        const { wamid } = await sendWA(waSession, reply_jid, teks).catch(() => ({}));
        await saveMessage(conversation.id, 'ai', teks, wamid);
      };

      if (jawab === 'TIDAK') {
        await updateConvState(conversation.id, { cancel_confirm_pending: null });
        await kirimBalasan(`Siap kak, pesanannya tetap kami lanjutkan ya 😊🙏`);
        return res.status(200).json({ ok: true, action: 'batal_tidak_jadi' });
      }

      if (jawab === 'YA') {
        const kunci = pendingBatal.order_key || kunciOrderBatal(convState.last_order_id || convState.closed_order_id, conversation.id);
        const orderId = pendingBatal.order_id || null;
        const order = orderId
          ? (await sbGet('orders_new', `?id=eq.${orderId}&select=id,status,no_resi,sampai&limit=1`).catch(() => []))[0] || null
          : null;
        const sudahDiproses = convState.cancel_order_id === kunci;
        const statusOrder = String(order?.status || '').toLowerCase();
        const sudahBatal = ['cancelled', 'canceled', 'batal'].includes(statusOrder);
        const resi = (order?.no_resi || '').trim();
        const bolehUbahStatus = !!orderId && !!order && orderBisaDibatalkan(order) && !resi;

        // Penanda dulu (sekali per order) — dipertahankan saat chat dibuka ulang, jadi notif tidak dobel
        await updateConvState(conversation.id, {
          cancel_confirm_pending: null,
          cancel_order_id: kunci,
          is_cancelled: true,
          cancel_count: (convState.cancel_count || 0) + 1,
          cancelled_at: new Date().toISOString(),
        });
        console.log(`[CANCEL-POST] Conv ${conversation.id} customer konfirmasi batal (order ${orderId || '-'})`);

        if (bolehUbahStatus) {
          await sbPatch('orders_new', `?id=eq.${orderId}`, { status: 'cancelled' })
            .catch(e => console.error('[CANCEL-POST] Gagal update order:', e.message));
          console.log(`[CANCEL-POST] Order ${orderId} → cancelled`);
        } else if (resi) {
          console.log(`[CANCEL-POST] Order ${orderId} sudah ada resi ${resi} — status tidak diubah, CS batalkan manual di kurir`);
        }

        if (!sudahDiproses && !sudahBatal && OPS_GROUP_JID_USER) {
          try {
            const teksNotif = notifBatal({
              namaCustomer: customer?.nama,
              hpCustomer: (customer?.wa_number || '').replace(/^62/, '0'),
              namaProduk: product?.nama,
              alasan: pendingBatal.alasan || teksJawab,
              noResi: resi,
              chatLink: `https://csadsy.vercel.app/chat-share?conv=${conversation.id}`,
            });
            await sendWA(waSession, OPS_GROUP_JID_USER, teksNotif, true).catch(() => {});
            console.log(`[CANCEL-POST] Notif terkirim ke grup ${OPS_GROUP_JID_USER}`);
          } catch (e) {
            console.error('[CANCEL-POST] Notif error:', e.message);
          }
        }

        await kirimBalasan(sudahBatal
          ? `Pesanannya sudah dibatalkan ya kak 🙏 Kalau nanti mau order lagi, kabari kami aja ya kak 😊`
          : bolehUbahStatus
          ? `Baik kak, pesanannya sudah kami batalkan ya 🙏 Kalau nanti mau order lagi, kabari kami aja ya kak 😊`
          : `Baik kak, permintaan pembatalannya sudah kami terima ya 🙏 Tim kami akan proses dan kabari kakak 😊`);
        return res.status(200).json({ ok: true, action: 'batal_dikonfirmasi', orderId });
      }
      // LAIN → lanjut alur biasa
    }

    // ── Handle konfirmasi / koreksi order ─────────────────────
    // catatanKonfirmasi = 'tanya' → customer nanya/ragu/nawar saat konfirmasi (dipakai di system prompt)
    let catatanKonfirmasi = null;
    // PENTING: Kalau customer kirim bukti TF (gambar) saat awaiting_order_confirm Transfer
    // → skip block konfirmasi, langsung treat sebagai bukti TF
    if ((convState.awaiting_order_confirm || convState.awaiting_order_correction)
        && imageAnalysis?.is_bukti_tf
        && (convState.order_snapshot?.metode || '').toLowerCase() === 'transfer') {
      console.log(`[awaiting-confirm] Customer kirim bukti TF saat awaiting_order_confirm → skip ke bukti TF handler`);
      // Set awaiting_bukti_tf agar handler di bawah bisa proses
      await updateConvState(conversation.id, { awaiting_order_confirm: false, awaiting_bukti_tf: true });
      convState.awaiting_order_confirm = false;
      convState.awaiting_bukti_tf = true;
      // Fall through ke bawah — imageAnalysis handler akan proses bukti TF
    }
    else if ((convState.awaiting_order_confirm || convState.awaiting_order_correction)
             && !convState.awaiting_bukti_tf && !convState.awaiting_qc_tf) {
      const msgLower = message.toLowerCase().trim();
      const snap     = convState.order_snapshot || {};
      const area     = snap.area || {};
      const isCODSnap = () => (snap.metode || 'COD').toLowerCase() !== 'transfer';

      // ── Pakai hasil hitungOngkir ke snapshot (kurir COD kalau metode COD) ──
      const pakaiOngkir = (o) => {
        if (isCODSnap() && o.codEkspedisi) {
          snap.ekspedisi   = o.codEkspedisi;
          snap.ongkirAsli  = o.codOngkirAsli  || o.ongkirAsli;
          snap.ongkirPromo = o.codOngkirPromo ?? o.ongkirPromo;
        } else {
          snap.ekspedisi   = o.ekspedisi;
          snap.ongkirAsli  = o.ongkirAsli;
          snap.ongkirPromo = o.ongkirPromo;
        }
        snap.harga = resolveHargaBundling(product, parseInt(snap.qty) || 1) || o.harga || snap.harga || product?.harga || 0;
      };
      // Hitung ulang fee COD + total dari snapshot (Transfer: fee 0)
      const hitungTotalSnap = () => {
        snap.feeCOD = isCODSnap() ? Math.ceil(((snap.harga || 0) + (snap.ongkirPromo || 0)) * 0.03) : 0;
        snap.total  = (snap.harga || 0) + (snap.ongkirPromo || 0) + (snap.feeCOD || 0);
      };

      // ── Riwayat chat singkat untuk konteks AI (tanpa pesan yang sedang diproses) ──
      const ambilRiwayat = async (filter, limit) => {
        try {
          const rows = await sbGet('conv_messages',
            `?conversation_id=eq.${conversation.id}${filter}&order=created_at.desc&limit=${limit}&select=id,role,isi`);
          return (rows || []).filter(m => m.id !== savedMsgId && m.isi).reverse();
        } catch(_) { return []; }
      };

      // ── Helper koreksi order ──────────────────────────────────
      // Ekstrak koreksi dari pesan customer (Claude Haiku) lalu terapkan ke snap/area/customer.
      // Dipakai di cabang awaiting_order_correction DAN langsung saat pesan diklasifikasi KOREKSI,
      // supaya pembenaran yang ditulis di pesan yang sama tidak kebuang.
      // Return: 'berubah' | 'kosong' | 'cod_tidak_tersedia' | 'wilayah_kurang'
      const terapkanKoreksi = async () => {
        // Konteks: pesan customer sebelumnya sejak konfirmasi dikirim (misal "Ini alamat yg benarnya kk"),
        // supaya pesan pendek seperti "Jln cipta karya yg benar" tetap kebaca maksudnya
        let konteksKoreksi = '';
        if (convState.order_confirmed_at) {
          const prev = await ambilRiwayat(`&role=eq.customer&created_at=gte.${encodeURIComponent(convState.order_confirmed_at)}`, 4);
          if (prev.length) konteksKoreksi = `Pesan customer sebelumnya (sejak ringkasan pesanan dikirim):\n${prev.map(m => `- "${m.isi}"`).join('\n')}\n\n`;
        }

        let hasil = 'kosong';
        try {
          // Primary 12 detik → cadangan 12 detik (dulu 15 detik tanpa cadangan)
          const jawabKoreksi = await panggilAI({
            key: aiKey, base: aiBase, fallback: aiFallback, label: 'koreksi', timeoutMs: 12000,
            body: {
              model: 'claude-haiku-5-5',
              max_tokens: 300,
              messages: [{ role: 'user', content:
                `Dari pesan koreksi berikut, extract perubahan data pesanan. Jawab JSON saja, tanpa penjelasan.

${konteksKoreksi}Pesan customer terbaru: "${message}"

Data saat ini:
- Nama: ${customer?.nama || '-'}
- Alamat: ${snap.alamat || '-'}
- Kelurahan: ${area.kelurahan || '-'}
- Kecamatan: ${area.kecamatan || '-'}
- Kabupaten: ${area.kota || '-'}
- Provinsi: ${area.provinsi || '-'}
- Kode Pos: ${area.kodePos || '-'}
- Qty: ${snap.qty || 1}
- Metode bayar: ${isCODSnap() ? 'COD' : 'Transfer'}

Format JSON:
{"nama":null,"alamat":null,"kelurahan":null,"kecamatan":null,"kota":null,"provinsi":null,"kodePos":null,"qty":null,"metode":null}

Isi field yang berubah saja, sisanya null. "qty" berupa angka (misal "dua box" → 2). "metode" isi "COD" atau "Transfer".
Kalau customer cuma membetulkan sebagian alamat (misal salah ketik nama jalan), isi "alamat" dengan alamat LENGKAP versi yang sudah dibetulkan: ganti bagian yang salah saja, sisanya tetap sama seperti Data saat ini.
Kalau pesan customer tidak menyebut data pengganti (misal cuma "salah kak" atau "ada yang salah"), semua field null.
Angka di pesan yang BUKAN permintaan ganti jumlah (misal "jangan sampai 2 kotaknya peot", "berapa hari sampai", "3 hari lagi di rumah") BUKAN qty → qty null. Pertanyaan atau permintaan packing/pengiriman tanpa data pengganti → semua field null.` }],
            },
          }).catch(e => { console.error(`[koreksi] Extract AI gagal: ${e.message}`); return null; });

          // Baca hasil AI. Dulu kalau API balas error (overload/timeout) atau JSON tidak kebaca, hasilnya
          // diam-diam 'kosong' tanpa log → bot cuma bilang "Bagian mana yang perlu diperbaiki?" berulang.
          let koreksi = null;
          if (jawabKoreksi) {
            const raw = teksPertama(jawabKoreksi.data);
            const jsonMatch = raw.match(/\{[\s\S]*\}/);
            if (jsonMatch) {
              try { koreksi = JSON.parse(jsonMatch[0]); }
              catch (pe) { console.error(`[koreksi] JSON AI tidak valid: ${raw.slice(0, 200)}`); }
            } else if (raw) {
              console.log(`[koreksi] Jawaban AI tanpa JSON: ${raw.slice(0, 200)}`);
            }
          }
          console.log(`[koreksi] Hasil AI untuk "${String(message).slice(0, 80)}": ${koreksi ? JSON.stringify(koreksi) : 'kosong'}`);

          // Cadangan tanpa AI: pesan berisi kel/kec/kab yang jelas ("Kec, Mengwi Kab, badung Kel, Sading")
          // → kunci lewat matcher DB. Hanya dipakai kalau AI tidak mengisi wilayah dan hasil matcher TERKUNCI.
          const aiIsiWilayah = koreksi && (koreksi.kelurahan || koreksi.kecamatan || koreksi.kota);
          if (!aiIsiWilayah) {
            const cocok = await cocokkanAlamat(message, { pakaiAI: false }).catch(e => { console.error('[koreksi] matcher error:', e.message); return null; });
            if (cocok?.status === 'TERKUNCI' && cocok.wilayah?.kecamatan) {
              const w = cocok.wilayah;
              koreksi = {
                ...(koreksi || {}),
                kelurahan: w.kelurahan || null, kecamatan: w.kecamatan, kota: w.kabupaten, provinsi: w.provinsi || null,
                kodePos: null, _dariMatcher: true,
              };
              console.log(`[koreksi] Wilayah dari matcher: ${[w.kelurahan, w.kecamatan, w.kabupaten, w.provinsi].filter(Boolean).join(', ')}`);
            }
          }

          if (koreksi) {
            // Ada perubahan nyata? (field terisi & beda dari data saat ini)
            const beda = (baru, lama) => baru !== null && baru !== undefined && String(baru).trim() !== ''
              && String(baru).trim().toLowerCase() !== String(lama ?? '').trim().toLowerCase();
            const metodeBaru = /^cod$/i.test(String(koreksi.metode || '').trim()) ? 'COD'
                             : /^(transfer|tf)$/i.test(String(koreksi.metode || '').trim()) ? 'Transfer' : null;
            const qtyBaru    = parseInt(koreksi.qty) > 0 ? parseInt(koreksi.qty) : null;
            const qtyBerubah = qtyBaru && qtyBaru !== (parseInt(snap.qty) || 1);
            const metodeBerubah = metodeBaru && metodeBaru !== (isCODSnap() ? 'COD' : 'Transfer');
            const wilayahChanged = beda(koreksi.kelurahan, area.kelurahan) || beda(koreksi.kecamatan, area.kecamatan)
              || beda(koreksi.kota, area.kota) || beda(koreksi.provinsi, area.provinsi);
            const adaPerubahan = beda(koreksi.nama, customer?.nama) || beda(koreksi.alamat, snap.alamat)
              || wilayahChanged || beda(koreksi.kodePos, area.kodePos) || qtyBerubah || metodeBerubah;
            // Cuma bilang provinsi/kabupaten ("saya dari bali") tanpa kecamatan → tempat pastinya belum
            // diketahui. Jangan hitung ongkir pakai kecamatan lama (wilayah lain) — tanya kecamatan & desanya.
            if (wilayahChanged && !String(koreksi.kecamatan || '').trim()
                && (beda(koreksi.kota, area.kota) || beda(koreksi.provinsi, area.provinsi))) {
              console.log(`[koreksi] Wilayah ganti tapi kecamatan tidak disebut (kab=${koreksi.kota || '-'}, prov=${koreksi.provinsi || '-'}) → tanya kecamatan`);
              return 'wilayah_kurang';
            }
            if (adaPerubahan) hasil = 'berubah';

            // ── Re-calculate ongkir kalau wilayah, qty atau metode berubah ──
            // (diskon ongkir per qty & kurir COD bisa beda) — dihitung dulu sebelum snapshot diubah
            let ongkirBaru = null;
            if ((wilayahChanged || qtyBerubah || metodeBerubah) && product) {
              try {
                // Wilayah ganti kecamatan/kabupaten → jangan bawa desa & kode pos lama (punya tempat lain)
                const gantiKec = beda(koreksi.kecamatan, area.kecamatan) || beda(koreksi.kota, area.kota);
                const areaBaru = {
                  kelurahan: koreksi.kelurahan || (gantiKec ? '' : area.kelurahan), kecamatan: koreksi.kecamatan || area.kecamatan,
                  kota: koreksi.kota || area.kota, provinsi: koreksi.provinsi || area.provinsi,
                  kodePos: koreksi.kodePos || (gantiKec ? '' : area.kodePos),
                };
                areaBaru.kabupaten = areaBaru.kota; // hitungOngkir (input object) baca field kabupaten
                const wilayahInput = wilayahChanged ? areaBaru : (convState.wilayah_data || areaBaru);
                ongkirBaru = await hitungOngkir(wilayahInput, product, qtyBaru || parseInt(snap.qty) || 1, userMngAreaId);
              } catch(ongkirErr) {
                console.error('[koreksi] Re-calculate ongkir gagal:', ongkirErr.message);
              }
            }
            // Pindah ke COD tapi wilayah tidak bisa COD → jangan ubah apa-apa
            if (metodeBaru === 'COD' && metodeBerubah && ongkirBaru && ongkirBaru.cod_available === false) {
              return 'cod_tidak_tersedia';
            }

            // Update order_snapshot
            if (koreksi.alamat)    snap.alamat          = koreksi.alamat;
            if (qtyBaru)           snap.qty             = qtyBaru;
            if (metodeBaru)        snap.metode          = metodeBaru;
            if (koreksi.kelurahan) area.kelurahan       = koreksi.kelurahan;
            if (koreksi.kecamatan) area.kecamatan       = koreksi.kecamatan;
            if (koreksi.kota)      area.kota            = koreksi.kota;
            if (koreksi.provinsi)  area.provinsi        = koreksi.provinsi;
            if (koreksi.kodePos)   area.kodePos         = koreksi.kodePos;
            if (koreksi.nama)      customer.nama        = koreksi.nama;
            // Wilayah berubah & ongkir baru dapat area resmi → pakai area itu (kode pos ikut benar)
            if (wilayahChanged && ongkirBaru?.area?.kecamatan) {
              Object.assign(area, {
                kelurahan: ongkirBaru.area.kelurahan || area.kelurahan,
                kecamatan: ongkirBaru.area.kecamatan, kota: ongkirBaru.area.kota || area.kota,
                provinsi: ongkirBaru.area.provinsi || area.provinsi, kodePos: ongkirBaru.area.kodePos || '',
              });
            } else if (wilayahChanged && !koreksi.kodePos) {
              area.kodePos = ''; // kode pos lama milik wilayah lama
            }
            snap.area = area;

            if (ongkirBaru) {
              pakaiOngkir(ongkirBaru);
              const statePatch = { ongkir: ongkirBaru };
              if (wilayahChanged) {
                const wilayahStr = [area.kelurahan, area.kecamatan, area.kota, area.provinsi].filter(Boolean).join(', ');
                statePatch.wilayah = wilayahStr;
                statePatch.wilayah_data = { kelurahan: area.kelurahan, kecamatan: area.kecamatan, kabupaten: area.kota, provinsi: area.provinsi };
                convState.wilayah = wilayahStr;
              }
              if (qtyBaru) statePatch.qty = qtyBaru;
              if (metodeBaru) statePatch.metode_bayar = metodeBaru;
              await updateConvState(conversation.id, statePatch);
              convState.ongkir = ongkirBaru;
              console.log(`[koreksi] Ongkir re-calculated: qty ${snap.qty} ${snap.metode} → ${snap.ekspedisi} promo ${snap.ongkirPromo}`);
            } else if (qtyBaru && product) {
              // Ongkir gagal dihitung ulang → minimal harga bundling ikut qty baru
              snap.harga = resolveHargaBundling(product, qtyBaru) || product?.harga || 0;
            }
            hitungTotalSnap();
          }
        } catch(e) {
          console.error('Koreksi extract error:', e.message);
        }
        return hasil;
      };

      // Kirim ulang konfirmasi dengan data yang sudah dikoreksi
      const kirimUlangKonfirmasi = async (action) => {
        const isCOD = isCODSnap();
        const confirmUlang = buildCustomerConfirmMsg({
          customer, alamat: snap.alamat, area, qty: snap.qty || 1,
          productNama: product?.nama,
          satuan: product?.satuan,
          isCOD, ekspLabel: (snap.ekspedisi || 'KURIR').toUpperCase(),
          harga:       snap.harga       || product?.harga || 0,
          ongkirAsli:  snap.ongkirAsli  || snap.ongkirPromo || 0,
          ongkirPromo: snap.ongkirPromo || 0,
          feeCOD:      isCOD ? (snap.feeCOD || 0) : 0,
          rekening:    !isCOD ? userRekening : null,
        });

        await updateConvState(conversation.id, {
          awaiting_order_confirm: true,
          awaiting_order_correction: false,
          order_confirmed_at: new Date().toISOString(),
          confirm_fu_stage: 0,
          order_snapshot: snap,
        });
        const { wamid: wamid_cu } = await sendWA(waSession, reply_jid, confirmUlang).catch(()=>({}));
        await saveMessage(conversation.id, 'ai', confirmUlang, wamid_cu);
        return res.status(200).json({ ok: true, action });
      };

      const TANYA_WILAYAH_KOREKSI = `Maaf kak 🙏 Boleh tulis lengkap kecamatan, desa/kelurahan, dan kabupatennya ya kak, biar ongkirnya kami hitung ulang ke alamat yang benar 😊`;

      const kirimTeks = async (teks) => {
        const { wamid } = await sendWA(waSession, reply_jid, teks).catch(()=>({}));
        await saveMessage(conversation.id, 'ai', teks, wamid);
      };

      // Pesan KOREKSI saat awaiting_order_confirm:
      // kalau pesannya sudah berisi pembenaran → langsung terapkan + kirim konfirmasi baru.
      // Kalau belum ada data pengganti yang kebaca → baru tanya "Bagian mana...".
      // Kalau pesannya ternyata pertanyaan / permintaan (misal "jgn sampai peot kotaknya", "berapa hari sampai")
      // → return null: dijawab Claude sebagai TANYA, konfirmasi tetap menunggu.
      const tanganiKoreksi = async (actionTanya) => {
        const hasil = await terapkanKoreksi();
        if (hasil === 'berubah') {
          console.log(`[koreksi] Pembenaran ada di pesan yang sama → kirim konfirmasi baru`);
          return kirimUlangKonfirmasi(`${actionTanya}_resent`);
        }
        if (hasil === 'cod_tidak_tersedia') {
          await kirimTeks(`${awalanTanpaCOD(!!convState.cod_blacklist || !!convState.ongkir?.cod_blacklist)}\n\nPesanannya tetap bisa lanjut dengan *Transfer* ya kak. Kalau data di ringkasan tadi sudah sesuai, tinggal konfirmasi saja 😊`);
          return res.status(200).json({ ok: true, action: 'cod_not_available' });
        }
        if (hasil === 'kosong' && isTanyaTanpaSetuju(message)) {
          console.log(`[koreksi] "${String(message).slice(0, 80)}" tanpa data pengganti dan berupa pertanyaan/permintaan → jawab sebagai TANYA`);
          await lanjutTanya();
          return null;
        }
        await updateConvState(conversation.id, {
          awaiting_order_confirm: false,
          awaiting_order_correction: true,
        });
        if (hasil === 'wilayah_kurang') {
          await kirimTeks(TANYA_WILAYAH_KOREKSI);
          return res.status(200).json({ ok: true, action: `${actionTanya}_tanya_wilayah` });
        }
        await kirimTeks(`Maaf kak! 🙏 Bagian mana yang perlu diperbaiki?\nSilakan sebutkan ya kak (misal: alamatnya, nama, jumlah pesanan, dll).`);
        return res.status(200).json({ ok: true, action: actionTanya });
      };

      // Customer setuju → Transfer: tunggu bukti TF; COD: langsung closing
      const prosesSetuju = async (prefix) => {
        const snapMetode = (snap.metode || convState.metode_bayar || 'cod').toLowerCase();
        if (snapMetode === 'transfer' || snapMetode === 'tf') {
          // Transfer: simpan order_snapshot tapi JANGAN closing — tunggu bukti TF + ACC finance
          await updateConvState(conversation.id, {
            awaiting_order_confirm: false,
            awaiting_order_correction: false,
            awaiting_bukti_tf: true,
            order_snapshot: snap,
          });
          // Rekening sudah ada di pesan konfirmasi, cukup kasih pesan singkat
          await kirimTeks(`Siap kak, pesanannya sudah kami catat! 📝 Ditunggu bukti TF-nya ya kak 🙏`);
          return res.status(200).json({ ok: true, action: `${prefix}awaiting_bukti_tf` });
        }
        // Pengaman: ringkasan COD tapi wilayah tidak bisa COD → jangan closing, arahkan Transfer
        if (convState.ongkir?.cod_available === false) {
          console.log(`[confirm] ⚠️ Snapshot COD tapi wilayah tidak bisa COD — closing dibatalkan, arahkan Transfer`);
          await updateConvState(conversation.id, {
            awaiting_order_confirm: false,
            awaiting_order_correction: false,
            order_snapshot: null,
            metode_bayar: null,
            cod_not_available: true,
          });
          await kirimTeks(`${awalanTanpaCOD(!!convState.cod_blacklist || !!convState.ongkir?.cod_blacklist)}\n\nKakak bisa order dengan metode *Transfer* ya. Apakah kakak mau lanjut dengan Transfer?`);
          return res.status(200).json({ ok: true, action: `${prefix}cod_not_available` });
        }
        // ✅ COD → langsung Closing!
        if (convState.awaiting_order_correction) {
          await updateConvState(conversation.id, { awaiting_order_correction: false });
          convState.awaiting_order_correction = false;
        }
        const closingResult = await handleCODClosing({ conversation, convState, customer, product, userId, waSession, reply_jid, wa_number, userGroupJid, aiKey, aiBase, aiFallback, req, res, pesanCustomer: message });
        console.log(`[confirm] ${prefix}COD closing: ${closingResult.action}`);
        return res.status(200).json({ ok: true, action: `${prefix}${closingResult.action}`, orderId: closingResult.orderId });
      };

      // Customer batal → hapus awaiting, biarkan Claude tangani dengan natural
      const prosesBatal = async () => {
        await updateConvState(conversation.id, {
          awaiting_order_confirm: false,
          awaiting_order_correction: false,
          order_snapshot: null,
          cancel_count: (convState.cancel_count || 0) + 1,
        });
        convState.awaiting_order_confirm = false;
        convState.awaiting_order_correction = false;
        console.log(`[confirm] Customer cancel order`);
      };

      // ── Klasifikasi jawaban customer oleh AI (lihat isi pesan + beberapa pesan sebelumnya) ──
      // Kata "salah/tidak/bukan/ganti" TIDAK otomatis dianggap koreksi: "takut bukan original" = RAGU,
      // "tidak bisakah 300" = NAWAR, "tidak ada, cuma ingin dua box" = KOREKSI qty.
      const klasifikasiJawaban = async () => {
        const riwayat = await ambilRiwayat('', 8);
        const riwayatStr = riwayat.map(m => `${m.role === 'customer' ? 'Customer' : 'CS'}: ${String(m.isi).slice(0, 300)}`).join('\n');
        const hasilKlas = await callClaude(
          'Kamu classifier pesan customer toko online. Jawab HANYA satu kata: SETUJU / KOREKSI / TANYA / BATAL',
          [{ role: 'user', content:
            `Customer sedang di tahap konfirmasi pesanan. Ringkasan pesanan yang dikirim:
- Produk: ${product?.nama || '-'} x${snap.qty || 1}
- Alamat: ${snap.alamat || '-'}
- Total: Rp ${(snap.total || 0).toLocaleString('id-ID')}
- Metode bayar: ${snap.metode || 'COD'}
- Kurir: ${snap.ekspedisi || '-'}

Percakapan terakhir:
${riwayatStr || '-'}

Pesan customer terbaru: "${message}"

Klasifikasi pesan customer terbaru (pakai konteks percakapan):
- SETUJU = setuju/iya/benar/lanjut, atau menyebut metode bayar yang SAMA dengan ringkasan
- KOREKSI = minta ubah data pesanan: nama, alamat, wilayah, jumlah/qty (misal "cuma ingin dua box"), metode bayar yang BEDA, atau bilang ada data yang salah
- TANYA = bertanya, ragu/khawatir (misal takut tidak original), keberatan harga/ongkir, menawar harga, atau ngobrol — data pesanan tidak diubah
- BATAL = tidak jadi beli / batal order

PENTING: SETUJU hanya kalau customer menyetujui RINGKASAN PESANAN. Kalau pesan CS terakhir bukan ringkasan/permintaan konfirmasi pesanan tapi pertanyaan atau penjelasan lain (misal CS tanya "sudah berapa lama merasa kondisi ini?" atau "mau dijelaskan cara minumnya?"), jawaban customer atas pertanyaan itu = TANYA, walau diawali "iya", "sudah", "oke" (contoh: "Sudah lama", "iya pernah", "sudah biasa minum kopi").
Kata seperti "tidak", "bukan", "salah" belum tentu KOREKSI — lihat maksudnya.
Pertanyaan soal pengiriman/produk ("berapa hari sampai", "kurirnya apa", "kapan dikirim") atau permintaan packing ("jangan sampai kotaknya peot/penyok") TANPA kata setuju = TANYA, BUKAN SETUJU dan BUKAN KOREKSI. Angka di kalimat seperti itu (misal "jangan sampai 2 kotaknya peot") bukan permintaan ganti jumlah.
Jawab SATU KATA saja.` }],
          'claude-haiku-5-5',
          aiKey, aiBase, aiFallback
        );
        const cls = (hasilKlas || '').trim().toUpperCase();
        if (cls.includes('SETUJU') || cls.includes('KONFIRMASI')) return 'SETUJU';
        if (cls.includes('KOREKSI')) return 'KOREKSI';
        if (cls.includes('BATAL') || cls.includes('CANCEL')) return 'BATAL';
        return 'TANYA';
      };

      // Pertanyaan / ragu / nawar → dijawab Claude biasa, konfirmasi tetap pending, timer FU di-reset
      const lanjutTanya = async () => {
        catatanKonfirmasi = 'tanya';
        await updateConvState(conversation.id, {
          order_confirmed_at: new Date().toISOString(),
          confirm_fu_stage: 0,
        });
      };

      // Konfirmasi singkat yang jelas ("iya", "oke kak", "lanjut") → tanpa AI biar cepat.
      // Jalan pintas ini HANYA kalau pesan terakhir toko (ai/cs) adalah ringkasan / permintaan
      // konfirmasi. Kalau bot terakhir nanya hal lain ("Sudah berapa lama kak merasa kondisi ini?"),
      // jawaban "Sudah lama" / "iya" itu jawaban pertanyaan, bukan setuju order → dicek AI dulu.
      let isConfirmJelas = false;
      if (!imageDownloadFailed && !convState.awaiting_order_correction && isSetujuSingkat(message)) {
        const [pesanTokoTerakhir] = await ambilRiwayat('&role=neq.customer', 1);
        isConfirmJelas = isPesanMintaKonfirmasi(pesanTokoTerakhir?.isi);
        if (!isConfirmJelas) console.log(`[confirm] "${message}" bukan jawaban ringkasan konfirmasi (pesan toko terakhir: "${String(pesanTokoTerakhir?.isi || '').slice(0, 60)}") → cek AI`);
      }

      if (imageDownloadFailed) {
        // ── Gambar tidak terbaca saat konfirmasi (mis. foto alamat di pesanan COD) ──
        // Isinya tidak diketahui → jangan diklasifikasi SETUJU/KOREKSI dari caption saja
        // (bisa ke-closing pakai alamat lama). Konfirmasi tetap pending, Claude minta
        // customer ketik ulang isinya (lihat hint gambar gagal di bawah).
        console.log(`[confirm] Gambar tidak terbaca saat konfirmasi order → skip klasifikasi, konfirmasi tetap pending`);
        await lanjutTanya();
      } else if (convState.awaiting_order_correction) {
        // ── Customer sedang diminta menyebut koreksi ──
        let jenis = 'KOREKSI';
        try { jenis = await klasifikasiJawaban(); } catch(e) { console.error('[koreksi-classify] error:', e.message); }
        console.log(`[koreksi-classify] "${message}" → ${jenis}`);
        if ((jenis === 'SETUJU' || jenis === 'KOREKSI') && isTanyaTanpaSetuju(message)) {
          console.log(`[koreksi-classify] "${String(message).slice(0, 80)}" berupa pertanyaan/permintaan tanpa kata setuju → TANYA`);
          jenis = 'TANYA';
        }
        if (jenis === 'TANYA') {
          // Customer nanya / ragu / nawar → jawab via Claude, state tetap awaiting_order_correction
          await lanjutTanya();
        } else if (jenis === 'BATAL') {
          await prosesBatal();
          // Fall through ke Claude — bot respon natural
        } else {
          // KOREKSI / SETUJU → extract koreksi lalu kirim ulang konfirmasi
          const hasil = await terapkanKoreksi();
          // "Dah pas alamat itu" (SETUJU, tanpa data pengganti) → data di ringkasan sudah benar → proses order,
          // jangan kirim ulang ringkasan yang sama dan minta konfirmasi lagi
          if (jenis === 'SETUJU' && hasil === 'kosong') {
            console.log(`[koreksi] Customer bilang data sudah benar → proses order`);
            return prosesSetuju('koreksi_');
          }
          if (hasil === 'wilayah_kurang') {
            // Tetap di awaiting_order_correction, minta kecamatan/desa
            await kirimTeks(TANYA_WILAYAH_KOREKSI);
            return res.status(200).json({ ok: true, action: 'correction_tanya_wilayah' });
          }
          if (hasil === 'cod_tidak_tersedia') {
            await updateConvState(conversation.id, { awaiting_order_confirm: true, awaiting_order_correction: false, order_confirmed_at: new Date().toISOString(), confirm_fu_stage: 0 });
            await kirimTeks(`${awalanTanpaCOD(!!convState.cod_blacklist || !!convState.ongkir?.cod_blacklist)}\n\nPesanannya tetap bisa lanjut dengan *Transfer* ya kak. Kalau data di ringkasan tadi sudah sesuai, tinggal konfirmasi saja 😊`);
            return res.status(200).json({ ok: true, action: 'cod_not_available' });
          }
          return kirimUlangKonfirmasi('confirm_resent');
        }
      } else if (isConfirmJelas) {
        return prosesSetuju('');
      } else {
        // ── Awaiting confirm — AI tentukan jenis jawaban customer ──
        let jenis = 'TANYA';
        try { jenis = await klasifikasiJawaban(); } catch(e) { console.error('[confirm-classify] error:', e.message); }
        console.log(`[confirm-classify] "${message}" → ${jenis}`);
        // Pertanyaan tanpa kata setuju ("BRP hari Sampek nys") jangan langsung diproses jadi order:
        // jawab dulu, konfirmasi tetap menunggu
        if (jenis === 'SETUJU' && isTanyaTanpaSetuju(message)) {
          console.log(`[confirm-classify] "${String(message).slice(0, 80)}" berupa pertanyaan/permintaan tanpa kata setuju → TANYA`);
          jenis = 'TANYA';
        }
        if (jenis === 'SETUJU') {
          return prosesSetuju('ai_');
        } else if (jenis === 'KOREKSI') {
          const hasilKoreksi = await tanganiKoreksi('awaiting_correction');
          if (hasilKoreksi !== null) return hasilKoreksi;
          // null → pertanyaan/permintaan, lanjut dijawab Claude (catatanKonfirmasi = 'tanya')
        } else if (jenis === 'BATAL') {
          await prosesBatal();
          // Fall through ke Claude — bot respon natural ("baik kak, tidak apa-apa" dll)
        } else {
          // TANYA (nanya, ragu, nawar) → Claude jawab, konfirmasi tetap nunggu
          await lanjutTanya();
        }
      }
    }

    // ── Deteksi Google Maps URL di pesan ──────────────────────
    if (messageType === 'text' && !convState.ongkir && /goo\.gl|google\.com\/maps|maps\.app/i.test(message)) {
      const coords = await resolveGoogleMapsUrl(message);
      if (coords) {
        console.log(`Google Maps coords: ${coords.lat}, ${coords.lng}`);
        const geo = await reverseGeocode(coords.lat, coords.lng);
        if (geo?.kota || geo?.kecamatan) {
          const wilayahGeo = [geo.kecamatan, geo.kota, geo.provinsi].filter(Boolean).join(', ');
          const alamatGeo  = [geo.kelurahan, geo.kecamatan, geo.kota, geo.provinsi].filter(Boolean).join(', ');
          console.log(`Reverse geocode: ${wilayahGeo}`);
          const hasilGeo = await hitungOngkir(wilayahGeo, product, parseInt(convState.qty) || 1, userMngAreaId).catch(() => null);
          if (hasilGeo) {
            await updateConvState(conversation.id, { wilayah: wilayahGeo, ongkir: hasilGeo, alamat: alamatGeo });
            convState.ongkir  = hasilGeo;
            convState.wilayah = wilayahGeo;
            // Simpan ke customers.alamat
            if (customer?.id && hasilGeo.area?.kecamatan) {
              const alamatBaru = {
                ...(customer.alamat || {}),
                kelurahan: hasilGeo.area.kelurahan, kecamatan: hasilGeo.area.kecamatan,
                kabupaten: hasilGeo.area.kota, provinsi: hasilGeo.area.provinsi,
                kodepos: hasilGeo.area.kodePos, ekspedisi: hasilGeo.ekspedisi,
                ongkirAsli: hasilGeo.ongkirAsli, ongkirPromo: hasilGeo.ongkirPromo,
                feeCOD: hasilGeo.feeCOD, harga: hasilGeo.harga,
              };
              await sbPatch('customers', `?id=eq.${customer.id}`, { alamat: alamatBaru })
                .catch(e => console.error('[GoogleMaps] Gagal save customer.alamat:', e.message));
              customer.alamat = alamatBaru;
            }
            message = `[SISTEM] Customer kirim lokasi Google Maps.\nHasil geocoding: ${alamatGeo}\n${buildOngkirInjeksi(hasilGeo, product, `Ongkir ke ${wilayahGeo} sudah dihitung. `)}\nKonfirmasi lokasi ke customer dan tampilkan total harga.`;
          } else {
            message = `[SISTEM] Customer kirim lokasi Google Maps → ${wilayahGeo}, tapi ongkir tidak ditemukan. Konfirmasi lokasi ke customer dan minta sebutkan nama kota/kabupatennya.`;
          }
        }
      }
    }

    // ── Auto-load wilayah: extract dari form_alamat / customer.alamat → validasi DB → simpan ──
    // TIDAK hitung ongkir di sini — cuma extract & simpan wilayah_data yang valid
    // Re-open conversation: TIDAK auto-load — customer mungkin ganti alamat
    const isReopenedConv = !!(convState.reopened_at && !convState.wilayah);
    let autoLoadedOngkir = null;
    if (!convState.wilayah_data && !convState.wilayah && !isReopenedConv && product) {

      let lokasi = null;
      let sumber = '';

      // Prioritas 0: pencocok DB (+ AI aturan aman) untuk alamat form — kalau belum dicek saat lead masuk
      const hasFormAlamat = convState.is_form_lead && convState.form_alamat;
      let terkunciMatcher = false;
      if (hasFormAlamat && !convState.matcher_cek) {
        const siap = await siapkanWilayah(convState.form_alamat, {
          product, qty: parseInt(convState.qty) || 1, userMngAreaId, aiKey, aiBase, aiFallback,
        }).catch(e => { console.error('[auto-load] matcher error:', e.message); return null; });
        if (siap?.stateUpdate) {
          await updateConvState(conversation.id, siap.stateUpdate);
          Object.assign(convState, siap.stateUpdate);
          if (siap.hasil.status === 'TERKUNCI') {
            terkunciMatcher = true;
            if (siap.ongkir) autoLoadedOngkir = siap.ongkir;
            console.log(`[auto-load] ✅ Matcher ${siap.hasil.sumber}: ${convState.wilayah}${siap.ongkir ? ' + ongkir' : ''}`);
            const wd = siap.hasil.wilayah;
            if (customer?.id) {
              const alamatBaru = { ...(customer.alamat || {}), kelurahan: wd.kelurahan, kecamatan: wd.kecamatan, kabupaten: wd.kabupaten, provinsi: wd.provinsi };
              await sbPatch('customers', `?id=eq.${customer.id}`, { alamat: alamatBaru }).catch(() => {});
              customer.alamat = alamatBaru;
            }
            await bacaAlamatDetail({ message: convState.form_alamat, convState, conversation, customer, aiKey, aiBase, aiFallback, sumber: 'form' })
              .catch(e => console.error('[auto-load] bacaAlamat form error:', e.message));
          }
        }
      }

      // Prioritas 1: form_alamat dari form lead — pakai Haiku AI extract (alur lama, kalau pencocok tidak mengunci)
      if (hasFormAlamat && !terkunciMatcher) {
        lokasi = await extractLokasiHaiku(convState.form_alamat, aiKey, aiBase, aiFallback).catch(() => null);
        console.log(`[auto-load] Haiku extract form_alamat: "${convState.form_alamat}" →`, lokasi);
        sumber = 'form_alamat';
        // Simpan juga detail jalan/dusun/RT/patokan dari form (dulu terbuang, cuma wilayah admin yang disimpan)
        await bacaAlamatDetail({ message: convState.form_alamat, convState, conversation, customer, aiKey, aiBase, aiFallback, sumber: 'form' })
          .catch(e => console.error('[auto-load] bacaAlamat form error:', e.message));
      }

      // Prioritas 2: customer.alamat — hanya untuk inbound baru
      if (!lokasi && !convState.is_form_lead && customer?.alamat?.kecamatan && customer?.alamat?.kabupaten) {
        lokasi = { kelurahan: customer.alamat.kelurahan, kecamatan: customer.alamat.kecamatan, kabupaten: customer.alamat.kabupaten };
        sumber = 'customer.alamat';
      }

      if (lokasi) {
        const validasi = await validateWilayahDB(lokasi);
        console.log(`[auto-load] validateWilayahDB (${sumber}):`, JSON.stringify({ valid: validasi.valid, row: validasi.row, missing: validasi.missing }));

        if (validasi.valid) {
          // Semua field match DB → simpan wilayah_data, siap hitung ongkir nanti
          const wd = validasi.row;
          const wilayahStr = `${wd.kelurahan}, ${wd.kecamatan}, ${wd.kabupaten}, ${wd.provinsi}`;
          await updateConvState(conversation.id, {
            wilayah_data: wd,
            wilayah: wilayahStr,
            waiting_for_location: false,
            proposed_wilayah: null,
            pending_kecamatan: null,
          });
          convState.wilayah_data = wd;
          convState.wilayah = wilayahStr;
          convState.waiting_for_location = false;
          console.log(`[auto-load] ✅ Wilayah valid dari ${sumber}: ${wilayahStr}`);

          // Simpan ke customers.alamat juga
          if (customer?.id) {
            const alamatBaru = { ...(customer.alamat || {}), kelurahan: wd.kelurahan, kecamatan: wd.kecamatan, kabupaten: wd.kabupaten, provinsi: wd.provinsi };
            await sbPatch('customers', `?id=eq.${customer.id}`, { alamat: alamatBaru }).catch(() => {});
            customer.alamat = alamatBaru;
          }
        } else {
          // Partial match → simpan apa yang ada + info field yang kurang
          const stateUpdate = {
            wilayah_data_partial: validasi.row || null,
            wilayah_missing: validasi.missing || [],
            wilayah_candidates: (validasi.candidates || []).slice(0, 10),
            waiting_for_location: true,
          };
          await updateConvState(conversation.id, stateUpdate);
          Object.assign(convState, stateUpdate);
          console.log(`[auto-load] ⚠️ Wilayah partial dari ${sumber}, missing: ${validasi.missing?.join(', ')}`);
        }
      }
    }

    // ── Auto hitung ongkir jika wilayah_data valid tapi ongkir belum ada ──
    if (convState.wilayah_data && !convState.ongkir && !autoLoadedOngkir && product) {
      try {
        const wd = convState.wilayah_data;
        const hasilAuto = await hitungOngkir(wd, product, parseInt(convState.qty) || 1, userMngAreaId);
        if (hasilAuto) {
          await updateConvState(conversation.id, { ongkir: hasilAuto, waiting_for_location: false });
          convState.ongkir = hasilAuto;
          convState.waiting_for_location = false;
          autoLoadedOngkir = hasilAuto;
          console.log(`[auto-load] ✅ Ongkir dihitung dari wilayah_data: ${wd.kelurahan}, ${wd.kecamatan}`);
        }
      } catch(e) { console.error('[auto-load] Ongkir gagal:', e.message); }
    }

    // ── Refresh ongkir jika wilayah sudah diketahui (ambil promo terbaru) ──
    // Skip kalau baru di-load oleh auto-load (tidak perlu hitung 2x)
    // Prefer wilayah_data (object) over wilayah (string)
    if ((convState.wilayah_data || convState.wilayah) && product && !autoLoadedOngkir) {
      try {
        const ongkirInput = convState.wilayah_data || convState.wilayah;
        const freshOngkir = await hitungOngkir(ongkirInput, product, parseInt(convState.qty) || 1, userMngAreaId);
        if (freshOngkir) {
          await updateConvState(conversation.id, { ongkir: freshOngkir, waiting_for_location: false });
          convState.ongkir = freshOngkir;
          convState.waiting_for_location = false;
          console.log(`Ongkir di-refresh: ${convState.wilayah} → asli ${freshOngkir.ongkirAsli} promo ${freshOngkir.ongkirPromo}`);
          // Update customers.alamat juga (biar selalu sinkron)
          if (customer?.id && freshOngkir.area?.kecamatan) {
            const alamatBaru = {
              ...(customer.alamat || {}),
              kelurahan: freshOngkir.area.kelurahan, kecamatan: freshOngkir.area.kecamatan,
              kabupaten: freshOngkir.area.kota, provinsi: freshOngkir.area.provinsi,
              kodepos: freshOngkir.area.kodePos, ekspedisi: freshOngkir.ekspedisi,
              ongkirAsli: freshOngkir.ongkirAsli, ongkirPromo: freshOngkir.ongkirPromo,
              feeCOD: freshOngkir.feeCOD, harga: freshOngkir.harga,
            };
            await sbPatch('customers', `?id=eq.${customer.id}`, { alamat: alamatBaru })
              .catch(e => console.error('[Refresh] Gagal save customer.alamat:', e.message));
            customer.alamat = alamatBaru;
          }
        }
      } catch(e) {
        console.error('Refresh ongkir error:', e.message);
      }
    }

    // ── Baca alamat detail (jalan/RT/dusun/patokan) dari balasan customer → simpan sebelum prompt dibangun ──
    // Haiku 4.5 hanya dipanggil saat bot nunggu alamat detail / pesan jelas berisi alamat (hemat token)
    await bacaAlamatDetail({ message, convState, conversation, customer, aiKey, aiBase, aiFallback, sumber: 'chat' })
      .catch(e => console.error('[bacaAlamat] error:', e.message));

    // ── Build system prompt + inject ringkasan ────────────────
    let systemPrompt = buildTemplatePrompt(product, customer, conversation, sumber, userRekening);

    // Inject data customer yang sudah tersimpan di state
    const savedKeluhan = convState.keluhan;
    const savedAlamat  = convState.alamat;
    {
      let ctx = '\n\nDATA CUSTOMER TERSIMPAN (jangan tanya ulang):';
      ctx += `\n- No HP/WA: ${wa_number} (ini nomor WA mereka = nomor HP — JANGAN tanya nomor HP lagi)`;
      if (customer?.nama && customer.nama !== wa_number) ctx += `\n- Nama: ${customer.nama}`;
      if (savedKeluhan) ctx += `\n- Keluhan: ${savedKeluhan}`;
      if (savedAlamat)  ctx += `\n- Alamat: ${savedAlamat}`;
      // Cek & inject status kelengkapan alamat detail (jalan/RT/RW)
      const _alamatCukup = isAlamatLengkapConv(customer, convState);
      if (customer?.alamat?.jalan) {
        ctx += _alamatCukup
          ? `\n- Alamat detail (jalan): ${customer.alamat.jalan}`
          : `\n- Alamat yang ditulis customer: ${customer.alamat.jalan} (isinya cuma nama desa/wilayah, BELUM ada jalan/RT/RW/patokan)`;
      }
      if (!_alamatCukup && (convState.ongkir || convState.wilayah_data)) {
        ctx += `\n- ⚠️ ALAMAT DETAIL BELUM ADA — customer belum kasih jalan/RT/RW/patokan. WAJIB tanya alamat detail SEBELUM tulis [ORDER_CONFIRMED] (tanya sekali, bareng pertanyaan lain kalau ada). Contoh: "Untuk alamat lengkapnya, jalannya di mana ya kak? RT/RW atau patokan rumahnya 🙏"`;
      } else if (_alamatCukup && convState.alamat_detail_diminta && !convState.awaiting_order_confirm && !convState.order_placed) {
        ctx += `\n- ✅ Customer sudah kasih alamat detail yang tadi diminta. Kalau metode bayar & jumlah sudah dipilih, langsung tulis [ORDER_CONFIRMED] + [ORDER_DATA] dengan metode itu — JANGAN tanya ulang COD/transfer.`;
      }
      if (convState.wilayah_data) {
        const wd = convState.wilayah_data;
        ctx += `\n- Wilayah pengiriman: ${[wd.kelurahan, wd.kecamatan, wd.kabupaten, wd.provinsi].filter(Boolean).join(', ')} (SUDAH VALID & DIKETAHUI — JANGAN tanya kelurahan/kecamatan/kabupaten lagi)`;
        if (wd.kelurahan_di_luar_db && wd.kelurahan) {
          ctx += `\n  • Desa "${wd.kelurahan}" ditulis customer sendiri (tidak ada di data sistem). Ongkir sudah dihitung per kecamatan — pakai nama desa ini apa adanya, JANGAN tanya ulang desanya.`;
        } else if (wd.kelurahan_di_luar_db && !wd.kelurahan) {
          ctx += `\n  • Nama desa/kelurahan belum diketahui. Ongkir SUDAH BENAR (per kecamatan) dan tidak berubah. Tanyakan nama desanya dengan santai sekali saja sebelum closing, sekalian saat minta detail alamat. JANGAN tahan total/harga karena ini.`;
        }
      } else if (convState.wilayah_data_partial) {
        const wp = convState.wilayah_data_partial;
        const missing = convState.wilayah_missing || [];
        const candidates = convState.wilayah_candidates || [];
        ctx += `\n- Wilayah PARTIAL (belum lengkap):`;
        if (wp.kelurahan) ctx += `\n  • Kelurahan: ${wp.kelurahan} ✅`;
        if (wp.kecamatan) ctx += `\n  • Kecamatan: ${wp.kecamatan} ✅`;
        if (wp.kabupaten) ctx += `\n  • Kabupaten: ${wp.kabupaten} ✅`;
        if (wp.provinsi) ctx += `\n  • Provinsi: ${wp.provinsi} ✅`;
        ctx += `\n  • KURANG: ${missing.join(', ')} — TANYAKAN field ini SAJA ke customer, jangan tanya yang sudah ada.`;
        if (candidates.length > 0 && candidates.length <= 10) {
          ctx += `\n  • Pilihan yang tersedia: ${candidates.join(', ')}`;
          ctx += `\n  → Tawarkan pilihan ini ke customer, contoh: "Kelurahannya di ${candidates.slice(0,3).join(', ')}... yang mana ya kak?"`;
        }
      } else if (convState.wilayah) {
        ctx += `\n- Wilayah pengiriman: ${convState.wilayah} (SUDAH DIKETAHUI — jangan tanya alamat/wilayah lagi)`;
      }
      systemPrompt += ctx;
    }

    // Inject konteks form lead dari orderonline.id / Gmail
    if (convState.is_form_lead && (convState.form_produk || convState.form_alamat || convState.form_keluhan)) {
      let formCtx = '\n\n[SISTEM - FORM LEAD] Customer ini masuk lewat form order (OrderAdsy/orderonline.id). Data sudah diketahui dari form — jangan tanya ulang dari nol.';

      if (convState.form_produk) {
        formCtx += `\n- Produk: ${convState.form_produk} → SUDAH DIKETAHUI, jangan tanya mau beli apa.`;
      }

      if (convState.form_alamat) {
        formCtx += `\n- Alamat dari form: "${convState.form_alamat}"`;
        if (convState.wilayah_data) {
          const _wdf = convState.wilayah_data;
          formCtx += `\n  → Wilayah SUDAH VALID: ${[_wdf.kelurahan, _wdf.kecamatan, _wdf.kabupaten].filter(Boolean).join(', ')}`;
          if (convState.ongkir) {
            formCtx += `\n  → Ongkir SUDAH DIHITUNG. JANGAN tanya kelurahan/kecamatan/kabupaten lagi dan JANGAN minta konfirmasi alamat — langsung lanjut ke total/metode bayar.`;
          } else {
            formCtx += `\n  → JANGAN tanya kelurahan/kecamatan/kabupaten lagi. Konfirmasi alamat lalu lanjut ke ongkir/metode bayar.`;
            formCtx += `\n  → Contoh: "Siap kak! Alamat pengiriman ke 📍 ${convState.form_alamat} ya — sudah benar kak? 🙏"`;
          }
        } else if (convState.saran_wilayah?.kecamatan) {
          formCtx += `\n  → Sistem menebak alamat ini masuk ${saranStr(convState.saran_wilayah)}, tapi belum pasti. Tanyakan SATU kali dengan santai: "Alamatnya masuk ${saranStr(convState.saran_wilayah)} ya kak?" — JANGAN tanya ulang seluruh alamat. Kalau customer bilang benar, sistem langsung hitung total.`;
        } else if (convState.wilayah_missing?.length && !convState.wilayah_data) {
          const missing = convState.wilayah_missing;
          formCtx += `\n  → Alamat dari form KURANG: ${missing.join(', ')} belum valid.`;
          formCtx += `\n  → Tampilkan alamat form, lalu tanya HANYA field yang kurang: "${missing.join(' & ')}"`;
          formCtx += `\n  → JANGAN tanya ulang seluruh alamat.`;
        } else {
          formCtx += `\n  → Tampilkan alamat ini ke customer untuk dikonfirmasi.`;
          formCtx += `\n  → JANGAN tanya alamat dari awal lagi.`;
        }
      }

      if (!convState.form_alamat) {
        formCtx += `\n- Alamat: belum diisi di form → tanyakan alamat lengkap ke customer secara normal.`;
      }

      if (convState.form_keluhan) {
        formCtx += `\n- Keluhan dari form: "${convState.form_keluhan}" → SUDAH DIKETAHUI. Langsung edukasi/respon, jangan tanya ulang keluhannya apa.`;
      }

      formCtx += `\n\nALUR YANG BENAR untuk form lead:`;
      if (convState.form_alamat) {
        formCtx += `\n1. Konfirmasi alamat (tampilkan + minta koreksi/persetujuan)`;
      } else {
        formCtx += `\n1. Tanyakan alamat lengkap customer`;
      }
      formCtx += `\n2. Kalau alamat sudah oke → hitung ongkir → tanyakan metode bayar`;
      formCtx += `\n3. Proses order seperti biasa`;

      systemPrompt += formCtx;
    }

    // Inject konteks repeat order — order sebelumnya sudah beres, data lama sudah dimuat ulang
    if (convState.repeat_order_boleh && convState.closed_order_id && !convState.order_placed) {
      const al = customer?.alamat || {};
      const alamatLama = [convState.alamat || al.jalan, convState.wilayah_data?.kelurahan || al.kelurahan, convState.wilayah_data?.kecamatan || al.kecamatan,
        convState.wilayah_data?.kabupaten || al.kabupaten, convState.wilayah_data?.provinsi || al.provinsi, al.kodepos].filter(Boolean).join(', ');
      systemPrompt += `\n\n[SISTEM - REPEAT ORDER] Customer ini pelanggan lama: order sebelumnya sudah selesai. Kalau customer mau order lagi, LAYANI sebagai repeat order (boleh proses order baru seperti biasa, termasuk [ORDER_DATA] dan [ORDER_CONFIRMED]).`
        + (alamatLama ? `\nAlamat order sebelumnya (sudah tersimpan, wilayah sudah valid): "${alamatLama}"` : '')
        + `\nLangkah yang BENAR:`
        + `\n1. Tanya/konfirmasi jumlah box yang mau diorder (ikuti jumlah yang customer sebut, jangan diubah).`
        + `\n2. Konfirmasi SEKALI: "Dikirim ke alamat yang sama seperti kemarin ya kak${alamatLama ? ` (${alamatLama})` : ''}?"`
        + `\n3. Customer bilang iya/sama/"alamat kemarin" → PAKAI alamat lama itu. JANGAN tanya kelurahan/kecamatan/kode pos lagi, semuanya sudah ada.`
        + `\n4. Customer bilang alamat ganti/beda → baru tanya alamat baru dari awal.`
        + `\nJANGAN tanya ulang data yang sudah ada (nama, alamat, kelurahan, kode pos).`;
    } else if (convState.reopened_at && !convState.wilayah && convState.prev_wilayah) {
      // Inject konteks re-open dari closing — tampilkan alamat lama untuk dikonfirmasi
      const prevAlamatDisplay = customer?.alamat
        ? [customer.alamat.jalan, customer.alamat.kelurahan, customer.alamat.kecamatan, customer.alamat.kabupaten, customer.alamat.provinsi].filter(Boolean).join(', ')
        : convState.prev_wilayah;
      systemPrompt += `\n\n[SISTEM - REPEAT ORDER] Customer ini pernah order sebelumnya dan chat lagi.`
        + `\nAlamat order terakhir: "${prevAlamatDisplay}"`
        + `\nLangkah yang BENAR:`
        + `\n1. Sambut dengan hangat, tanyakan mau order lagi atau ada keperluan lain`
        + `\n2. Kalau mau order → tanyakan konfirmasi alamat: "Alamat pengirimannya masih sama ya kak di ${convState.prev_wilayah}? 😊"`
        + `\n3. Customer bilang iya/sama → langsung tulis [WILAYAH_OK:${convState.prev_wilayah}] → sistem hitung ongkir otomatis`
        + `\n4. Customer bilang ganti/beda → tanya alamat baru dari awal`
        + `\nJANGAN tanya alamat dari nol tanpa tunjukkan alamat lama dulu.`;
    }

    if (conversation.ringkasan) {
      systemPrompt += `\n\nKONTEKS PERCAKAPAN SEBELUMNYA (ringkasan otomatis)\n${conversation.ringkasan}\n\nLanjutkan percakapan dari konteks ini. Jangan ulangi salam dari awal.`;
    }

    // Inject konteks voucher aktif
    if (convState.active_voucher?.code) {
      const av = convState.active_voucher;
      const avDisc = av.disc || {};
      const voucherInfo = avDisc.type === 'diskon_produk_persen' ? `dipotong ${avDisc.value}% dari harga produk` : 'dipotong dari ongkir';
      systemPrompt += `\n\n[SISTEM - VOUCHER] Customer punya voucher aktif: ${av.code} (${av.prize_name}). Voucher ini akan otomatis diterapkan saat order (${voucherInfo}). Kalau customer tanya soal voucher, bilang voucher sudah tercatat dan akan otomatis dipotong saat order.`;
    }

    // Inject konteks awaiting bukti TF — customer sudah confirm order transfer, tinggal kirim bukti
    if (convState.awaiting_bukti_tf && !convState.awaiting_qc_tf) {
      systemPrompt += `\n\n[SISTEM - PENTING] Customer sudah KONFIRMASI pesanan dengan metode TRANSFER. Sedang menunggu bukti transfer (foto struk/screenshot). JANGAN generate [ORDER_CONFIRMED]. Kalau customer kirim pesan teks (bukan gambar), ingatkan dengan sopan untuk kirim bukti TF-nya. Kalau customer tanya rekening lagi, kasih info rekening: ${userRekening || '(belum diisi)'}. JANGAN closing sebelum bukti TF valid.`;
    }

    // Inject konteks awaiting QC — bukti TF sudah dikirim, menunggu verifikasi finance
    if (convState.awaiting_qc_tf) {
      systemPrompt += `\n\n[SISTEM - PENTING] Bukti transfer customer sudah diterima dan sedang DICEK oleh tim finance kami. JANGAN generate [ORDER_CONFIRMED]. Kalau customer tanya status, bilang "Bukti transfernya sudah kami terima kak, sedang dalam proses pengecekan oleh tim finance kami ya 🙏". Kalau customer kirim bukti TF baru/ulang, terima saja dan bilang sudah diupdate.`;
    }

    // Inject konteks order sudah placed — cegah Claude kirim konfirmasi ulang
    if (convState.order_placed && !convState.awaiting_order_confirm) {
      systemPrompt += `\n\n[SISTEM - PENTING] Order customer ini SUDAH SELESAI DIPROSES sebelumnya. JANGAN generate marker [ORDER_CONFIRMED] atau kirim ringkasan order lagi. Baca konteks percakapan dan jawab pertanyaan customer secara natural sesuai apa yang mereka tanyakan.`;
    }

    // Conversation sudah pernah closing & order sebelumnya masih jalan — bot cukup bales chat, jangan order lagi
    // (Kalau order sebelumnya sudah beres → repeat_order_boleh, bot boleh layani repeat order — lihat atas)
    if (convState.closed_order_id && !convState.repeat_order_boleh && bolehOrderLagiDitahan(convState)) {
      // Aturan tahan order: paket sebelumnya masih jalan, tapi order baru tidak dikunci lagi.
      systemPrompt += `\n\n[SISTEM - PENTING] Customer ini sudah punya pesanan yang MASIH DALAM PENGIRIMAN (Order ID: ${convState.order_jalan_id}). Fokus bantu soal pesanan itu (status, resi, cara pakai). JANGAN menawarkan atau mengajak order baru. Kalau customer SENDIRI jelas minta pesan lagi / tambah pesanan, boleh diproses seperti order biasa (termasuk [ORDER_DATA] dan [ORDER_CONFIRMED]), tapi sampaikan bahwa pesanan baru akan dikonfirmasi admin dulu sebelum dikirim. JANGAN janji pesanan baru langsung dikirim.`;
    } else if (convState.closed_order_id && !convState.repeat_order_boleh) {
      systemPrompt += `\n\n[SISTEM - PENTING] Pesanan customer ini SUDAH SELESAI dan tercatat di sistem (Order ID: ${convState.closed_order_id}). DILARANG KERAS generate marker [ORDER_CONFIRMED] atau [ORDER_DATA] dalam conversation ini. Tugasmu sekarang hanya membalas chat customer secara natural — jawab pertanyaan, ucapkan terima kasih, bantu tanya status pengiriman, dll. JANGAN proses order baru di conversation ini.`;
      // Batal pesanan dikonfirmasi sistem terpisah — AI jangan bilang sudah dibatalkan duluan
      if (!convState.is_cancelled && convState.cancel_order_id !== (convState.last_order_id || convState.closed_order_id)) {
        systemPrompt += ` Kalau customer minta batal, JANGAN bilang pesanannya sudah dibatalkan — sistem akan menanyakan konfirmasi batal ke customer secara terpisah.`;
      }
    }

    // Order ditahan: pembeli sudah ditanya apakah pesanan kedua tetap dikirim (paket pertama sudah sampai)
    if (convState.tahan_tanya_order_id) {
      systemPrompt += `\n\n[SISTEM - PENTING] Kami sudah menanyakan ke customer apakah pesanan keduanya tetap mau dikirim (pesanan pertama sudah sampai). Kalau customer belum menjawab jelas, jawab pertanyaannya lalu minta konfirmasi singkat: balas YA kalau tetap dikirim atau TIDAK kalau tidak jadi. JANGAN bilang pesanan sudah dikirim atau dibatalkan, JANGAN generate [ORDER_CONFIRMED].`;
    }

    // Customer sudah cancel — bot harus hormat keputusan, JANGAN paksa beli lagi
    if (convState.is_cancelled || (convState.closed_order_id && !convState.repeat_order_boleh && convState.cancel_order_id === (convState.last_order_id || convState.closed_order_id))) {
      systemPrompt += `\n\n[SISTEM] Customer ini SUDAH MEMBATALKAN pesanannya. Hormat keputusannya — ucapkan terima kasih, bilang pintunya selalu terbuka kalau mau order lagi. JANGAN coba persuade, rayu, atau tanya alasan berkali-kali. Cukup 1x tanya "boleh tau kenapa kak?" lalu terima jawabannya.`;
    }

    // Inject data order (resi, status, ekspedisi) supaya bot bisa jawab kalau customer tanya
    if (convState.order_placed || convState.closed_order_id) {
      const recentOrders = await sbGet('orders_new', `?conversation_id=eq.${conversation.id}&order=created_at.desc&limit=5&select=no_resi,ekspedisi,status,status_tracking,tracking_lokasi,created_at`).catch(() => []);
      if (recentOrders.length) {
        let orderCtx = '\n\nDATA ORDER CUSTOMER (gunakan untuk menjawab pertanyaan seputar pesanan/resi/pengiriman):';
        recentOrders.forEach((o, i) => {
          const tgl = o.created_at ? new Date(o.created_at).toLocaleDateString('id-ID', { day:'numeric', month:'long', year:'numeric' }) : '-';
          orderCtx += `\nOrder ${recentOrders.length > 1 ? (i+1) + ' ' : ''}(${tgl}):`;
          orderCtx += ` Resi: ${o.no_resi || 'belum ada'}`;
          orderCtx += ` | Kurir: ${o.ekspedisi || '-'}`;
          orderCtx += ` | Status: ${o.status || '-'}`;
          if (o.status_tracking) orderCtx += ` | Tracking: ${o.status_tracking}`;
          if (o.tracking_lokasi) orderCtx += ` (${o.tracking_lokasi})`;
        });
        orderCtx += '\n\nKalau customer tanya resi/nomor pengiriman, berikan langsung. Kalau resi "belum ada", sampaikan bahwa pesanan sedang diproses dan resi akan dikirimkan segera setelah barang dikirim.';
        orderCtx += '\nUntuk link lacak, gunakan format: https://csadsy.vercel.app/lacak.html?r=NOMOR_RESI (ganti NOMOR_RESI dengan resi asli). JANGAN pakai link mengantar.com atau link lain.';
        systemPrompt += orderCtx;
      }
    }

    // Inject delivery issue context jika ada masalah pengiriman
    if (convState.delivery_issue) {
      const issueType = convState.delivery_issue_type === 'retur' ? 'RETUR (dikembalikan ke pengirim)' : 'BERMASALAH (kurir gagal antar)';
      const issueStatus = convState.delivery_issue_status || '';
      const issueResi = convState.delivery_issue_resi || '';
      systemPrompt += `\n\n[SISTEM - MASALAH PENGIRIMAN] Paket customer ini sedang ${issueType}.`
        + `\nStatus terakhir: ${issueStatus}`
        + `\nResi: ${issueResi}`
        + `\n\nTugasmu:`
        + `\n1. Kalau customer bales soal masalah ini → bantu cari solusi dengan empati (cek alamat, HP aktif, ada orang di rumah, dll)`
        + `\n2. Kalau customer tanya status → jelaskan situasinya dengan jujur tapi tetap positif`
        + `\n3. Jangan bilang "kami tidak bisa bantu" — selalu tawarkan solusi (koordinasi ulang pengiriman, cek alamat, dll)`
        + `\n4. Kalau retur: sampaikan bahwa tim sedang koordinasi dan akan dihubungi untuk pengiriman ulang`;
    }

    // Inject wilayah risk agar Claude ingat sepanjang conversation
    const wr = customer?.wilayah_risk;
    if (wr && convState.ongkir && !convState.order_placed && !isNoCOD(convState.ongkir)) {
      if (wr.level === 'rawan') {
        systemPrompt += `\n\n[SISTEM - WILAYAH RAWAN] Area customer (kodepos ${wr.kodepos}) RTS ${wr.pct}% (${wr.label}). Sepanjang conversation ini: utamakan Transfer, kalau customer minta COD tanya ekspedisi yang biasa mereka pakai. Jangan sebut angka RTS ke customer secara blak-blakan, sampaikan dengan empati.`;
      } else if (wr.level === 'perhatian') {
        systemPrompt += `\n\n[SISTEM - WILAYAH PERHATIAN] Area customer RTS ${wr.pct}% — mention Transfer sebagai opsi lebih aman tapi tidak perlu dipaksakan.`;
      }
    }

    // Inject konteks awaiting_order_confirm agar Claude tidak trigger ORDER_CONFIRMED lagi
    if (convState.awaiting_order_confirm || convState.awaiting_order_correction) {
      systemPrompt += `\n\n[SISTEM - PENTING] Kamu sudah mengirim ringkasan pesanan ke customer dan sedang menunggu konfirmasi mereka. JANGAN generate marker [ORDER_CONFIRMED] lagi.
Jika customer bertanya hal lain (bukan soal order), jawab pertanyaannya dulu dengan ramah dan lengkap. Setelah menjawab, tambahkan 1 kalimat pengingat ringan di akhir seperti: "Oh iya kak, kalau data pesanannya sudah oke, langsung konfirmasi ya 😊" — tapi hanya kalau relevan dan tidak memotong konteks.
JANGAN langsung kirim ulang ringkasan pesanan kalau customer tidak minta.`;
      if (catatanKonfirmasi === 'tanya') {
        systemPrompt += `\n\n[SISTEM - CUSTOMER RAGU / NAWAR / BERTANYA SAAT KONFIRMASI] Pesanan BELUM dikonfirmasi dan data pesanan TIDAK berubah. Tugasmu meyakinkan customer sampai dia merasa manfaat produknya, lalu ajak lanjut konfirmasi:
- Jawab pertanyaan/kekhawatirannya dengan jujur dan hangat. Kalau ragu soal keaslian, yakinkan pakai fakta yang ada di data produk (misal BPOM/halal kalau memang tercantum) — jangan mengarang klaim.
- Kalau customer menawar atau bilang mahal: JANGAN janjikan harga, diskon, atau potongan ongkir di luar harga & promo yang berlaku di data produk. Jelaskan manfaat & nilai produknya, dan tawarkan opsi yang memang ada (misal paket lebih banyak yang lebih hemat atau potongan ongkir per qty kalau tersedia).
- JANGAN eskalasi ke CS dan JANGAN bilang akan diteruskan ke admin. Tangani sendiri sampai customer yakin.
- Kalau customer mau ganti jumlah/paket, sebutkan totalnya sesuai data, lalu minta customer bilang mau ganti ke paket itu supaya ringkasan baru dikirim.
- Tutup dengan ajakan ringan untuk konfirmasi pesanannya.`;
      }
    }

    // Inject ulang allRates setiap pesan agar Claude selalu bisa jawab pertanyaan kurir
    if (convState.ongkir?.allRates?.length) {
      const fmt = n => `Rp ${n.toLocaleString('id-ID')}`;
      const tanpaCOD = isNoCOD(convState.ongkir);
      const tabel = convState.ongkir.allRates.map(r => {
        if (tanpaCOD) return barisKurirTF(r, fmt);
        const potongan = r.ongkir !== r.ongkirPromo ? ` (hemat ${fmt(r.ongkir - r.ongkirPromo)})` : '';
        return `- ${r.nama}: ongkir ${fmt(r.ongkir)}${potongan} → TF ${fmt(r.totalTF)} | ${r.cod_supported === false ? 'COD tidak tersedia' : `COD ${fmt(r.totalCOD)}`}`;
      }).join('\n');
      const areaOngkir = convState.ongkir.area
        ? [convState.ongkir.area.kecamatan, convState.ongkir.area.kota, convState.ongkir.area.provinsi].filter(Boolean).join(', ')
        : convState.wilayah || '';
      systemPrompt += `\n\nDATA SEMUA KURIR TERSEDIA (selalu gunakan ini kalau customer tanya kurir lain — JANGAN bilang "ditentukan sistem"):\n${tabel}\nRekomendasi sistem: ${convState.ongkir.ekspedisi}${areaOngkir ? `\nWilayah tujuan: ${areaOngkir} (SUDAH DIKETAHUI — jangan tanya wilayah lagi)` : ''}`;
    }

    // ── Wilayah tanpa COD → aturan keras di system prompt SETIAP pesan sampai akhir percakapan ──
    if ((isNoCOD(convState.ongkir) || convState.cod_blacklist) && !convState.order_placed) {
      systemPrompt += buildNoCODRule(convState.ongkir, { blacklist: !!convState.cod_blacklist });
    }

    // ── Ambil pesan terakhir — kalau ada ringkasan, cukup 10 pesan; kalau belum, 20 ───
    const historyLimit = conversation.ringkasan ? 10 : 20;
    let history;
    try {
      history = await getContextMessages(conversation.id, null, historyLimit);
    } catch (histErr) {
      // Supabase down / timeout → jangan bales customer daripada bales aneh tanpa context
      console.error(`[HISTORY] Gagal ambil history, skip AI response:`, histErr.message);
      return res.status(200).json({ ok: true, skipped: 'history_fetch_failed' });
    }

    // ── Inject hasil analisa gambar ke history ─────────────────
    if (imageAnalysis) {
      let notif;
      if (imageAnalysis.tipe === 'ktp') {
        const ktp = imageAnalysis.ktp || {};
        const wilayahKTP = [ktp.kecamatan, ktp.kota, ktp.provinsi].filter(Boolean).join(', ');

        // Update nama customer dari KTP
        if (ktp.nama && ktp.nama !== customer.nama) {
          await sbPatch('customers', `?id=eq.${customer.id}`, { nama: ktp.nama });
        }

        // Simpan alamat lengkap ke state
        const alamatLengkap = [ktp.alamat, ktp.kelurahan, ktp.kecamatan, ktp.kota, ktp.provinsi].filter(Boolean).join(', ');
        const stateKTP = {};
        if (alamatLengkap) stateKTP.alamat = alamatLengkap;

        // Hitung ongkir otomatis dari wilayah KTP
        let hasilKTP = null;
        if (wilayahKTP && !convState.ongkir) {
          hasilKTP = await hitungOngkir(wilayahKTP, product, parseInt(convState.qty) || 1, userMngAreaId).catch(() => null);
          if (hasilKTP) {
            stateKTP.wilayah = wilayahKTP;
            stateKTP.ongkir  = hasilKTP;
            convState.ongkir  = hasilKTP;
            convState.wilayah = wilayahKTP;
            // Simpan ke customers.alamat
            if (customer?.id && hasilKTP.area?.kecamatan) {
              const alamatBaru = {
                ...(customer.alamat || {}),
                kelurahan: hasilKTP.area.kelurahan, kecamatan: hasilKTP.area.kecamatan,
                kabupaten: hasilKTP.area.kota, provinsi: hasilKTP.area.provinsi,
                kodepos: hasilKTP.area.kodePos, ekspedisi: hasilKTP.ekspedisi,
                ongkirAsli: hasilKTP.ongkirAsli, ongkirPromo: hasilKTP.ongkirPromo,
                feeCOD: hasilKTP.feeCOD, harga: hasilKTP.harga,
              };
              await sbPatch('customers', `?id=eq.${customer.id}`, { alamat: alamatBaru })
                .catch(e => console.error('[KTP] Gagal save customer.alamat:', e.message));
              customer.alamat = alamatBaru;
            }
          }
        }
        if (Object.keys(stateKTP).length) await updateConvState(conversation.id, stateKTP);

        const ongkirInfo = hasilKTP
          ? buildOngkirInjeksi(hasilKTP, product, 'Ongkir sudah dihitung dari alamat KTP. ')
          : 'Wilayah tidak ditemukan di sistem ongkir — minta customer konfirmasi kota/kabupatennya.';

        notif = `[SISTEM] Customer kirim foto KTP ✅
Nama     : ${ktp.nama || '?'}
Alamat   : ${ktp.alamat || '?'}
Kel/Desa : ${ktp.kelurahan || '?'}
Kecamatan: ${ktp.kecamatan || '?'}
Kota/Kab : ${ktp.kota || '?'}
Provinsi : ${ktp.provinsi || '?'}

${ongkirInfo}

Data sudah tersimpan. Konfirmasi ke customer bahwa data sudah tercatat, lanjutkan proses order (${isNoCOD(hasilKTP || convState.ongkir) ? 'pembayaran via Transfer — JANGAN tawarkan COD' : 'tanya metode bayar COD/Transfer jika belum'}).`;

      } else if (imageAnalysis.tipe === 'alamat' && imageAnalysis.alamat_img) {
        const aImg = imageAnalysis.alamat_img;
        const wilayahImg = [aImg.kecamatan, aImg.kota, aImg.provinsi].filter(Boolean).join(', ');

        // Update nama customer jika ada dan belum diset
        if (aImg.nama && (!customer.nama || customer.nama === customer.wa_number)) {
          await sbPatch('customers', `?id=eq.${customer.id}`, { nama: aImg.nama });
        }

        // Simpan alamat ke state
        const alamatLengkap = [aImg.alamat, aImg.kelurahan, aImg.kecamatan, aImg.kota, aImg.provinsi].filter(Boolean).join(', ');
        const stateAlamat = {};
        if (alamatLengkap) stateAlamat.alamat = alamatLengkap;
        if (aImg.alamat) stateAlamat.form_alamat = aImg.alamat;

        // Hitung ongkir otomatis dari wilayah di gambar
        let hasilAlamat = null;
        if (wilayahImg && !convState.ongkir) {
          hasilAlamat = await hitungOngkir(wilayahImg, product, parseInt(convState.qty) || 1, userMngAreaId).catch(() => null);
          if (hasilAlamat) {
            stateAlamat.wilayah = wilayahImg;
            stateAlamat.ongkir  = hasilAlamat;
            convState.ongkir  = hasilAlamat;
            convState.wilayah = wilayahImg;
            if (customer?.id && hasilAlamat.area?.kecamatan) {
              const alamatBaru = {
                ...(customer.alamat || {}),
                jalan: aImg.alamat || '', kelurahan: hasilAlamat.area.kelurahan || aImg.kelurahan,
                kecamatan: hasilAlamat.area.kecamatan, kabupaten: hasilAlamat.area.kota,
                provinsi: hasilAlamat.area.provinsi, kodepos: hasilAlamat.area.kodePos || aImg.kodepos,
                ekspedisi: hasilAlamat.ekspedisi, ongkirAsli: hasilAlamat.ongkirAsli,
                ongkirPromo: hasilAlamat.ongkirPromo, feeCOD: hasilAlamat.feeCOD, harga: hasilAlamat.harga,
              };
              await sbPatch('customers', `?id=eq.${customer.id}`, { alamat: alamatBaru })
                .catch(e => console.error('[ALAMAT_IMG] Gagal save customer.alamat:', e.message));
              customer.alamat = alamatBaru;
            }
          }
        }
        if (Object.keys(stateAlamat).length) await updateConvState(conversation.id, stateAlamat);

        const ongkirInfo = hasilAlamat
          ? buildOngkirInjeksi(hasilAlamat, product, 'Ongkir sudah dihitung dari alamat di gambar. ')
          : 'Wilayah tidak ditemukan di sistem ongkir — minta customer konfirmasi kota/kabupatennya.';

        notif = `[SISTEM] Customer kirim foto/screenshot ALAMAT pengiriman ✅
Nama     : ${aImg.nama || '?'}
HP       : ${aImg.hp || '?'}
Alamat   : ${aImg.alamat || '?'}
Kel/Desa : ${aImg.kelurahan || '?'}
Kecamatan: ${aImg.kecamatan || '?'}
Kota/Kab : ${aImg.kota || '?'}
Provinsi : ${aImg.provinsi || '?'}
Kode Pos : ${aImg.kodepos || '?'}

${ongkirInfo}

Data sudah tersimpan. Konfirmasi ke customer bahwa alamat sudah tercatat, lanjutkan proses order (${isNoCOD(hasilAlamat || convState.ongkir) ? 'pembayaran via Transfer — JANGAN tawarkan COD' : 'tanya metode bayar COD/Transfer jika belum'}).`;

      } else if (!imageAnalysis.is_bukti_tf) {
        notif = `[SISTEM] Customer kirim gambar tapi BUKAN bukti transfer. Keterangan: ${imageAnalysis.keterangan}. Minta dengan sopan kirim bukti transfer yang benar.`;
      } else {
        // Semua bukti TF (rekening cocok, tidak cocok, atau tidak terbaca) → masuk QC
        const rekStatus = rekeningStatusLabel(imageAnalysis);

        // ── QC Transfer: SEMUA bukti TF masuk antrian QC — tanpa syarat state ──
        // Normalnya sudah dikerjakan sebelum debounce (earlyQC). Ini hanya jaga-jaga.
        // Hasil simpan QC dipakai untuk menentukan instruksi ke AI di bawah.
        const qcRes = earlyQC?.kind === 'tf'
          ? earlyQC
          : await submitBuktiTfQC({
              userId, customer, conversation, product, convState,
              imageAnalysis, mediaUrl, waSession, qcGroupJid: QC_GROUP_JID,
            });
        const qcOk = qcRes.ok;

        if (qcOk && qcRes.sudahAcc) {
          // Bukti ulang: pembayaran chat ini sudah di-ACC → tidak masuk QC lagi, jangan bilang "sedang dicek"
          notif = `[SISTEM] Customer kirim bukti transfer LAGI (Bank: ${imageAnalysis.bank || '?'} | Nominal: ${imageAnalysis.nominal || '?'}). Pembayaran pesanan ini SUDAH dikonfirmasi tim finance sebelumnya${qcRes.orderId ? ` dan pesanannya sudah tercatat (Order ID: ${qcRes.orderId})` : ''}. Bukti ini sudah kami simpan.
Balas singkat dan sopan: terima kasih, transfernya sudah kami terima dan sudah terkonfirmasi, pesanan diproses sesuai jadwal pengiriman. Kalau customer bilang ini transfer untuk pesanan BARU atau tambahan, tanya detailnya dan bilang tim CS akan bantu cek.
JANGAN bilang bukti sedang dicek tim finance, JANGAN minta kirim bukti lagi, JANGAN generate [ORDER_CONFIRMED].`;
        } else if (!qcOk) {
          // Simpan QC gagal → jangan bilang "sudah diterima / sedang dicek finance".
          // Grup QC sudah dapat peringatan dari submitBuktiTfQC (notifyQCFailed).
          console.warn(`[qc-tf] Simpan QC gagal (conv ${conversation.id}) → balasan netral, CS proses manual`);
          notif = `[SISTEM] Customer kirim bukti transfer (Bank: ${imageAnalysis.bank || '?'} | Nominal: ${imageAnalysis.nominal || '?'}), tapi bukti ini BELUM berhasil masuk antrian pengecekan otomatis. Tim CS sudah diberi tahu untuk cek manual.
Balas singkat dan sopan: terima kasih, bukti transfernya sudah kami terima dan akan kami cek manual dulu, nanti dikabari lagi.
JANGAN bilang sudah dicek / sedang dicek tim finance, JANGAN bilang pesanan sedang atau akan segera diproses/dikirim, dan JANGAN minta customer kirim ulang bukti.`;
        } else if (imageAnalysis.rekening_cocok === false) {
          notif = `[SISTEM] Customer kirim bukti transfer — rekening tujuan ${rekStatus}.
Rekening di struk: ${imageAnalysis.no_rekening_tujuan || '?'}
Rekening toko: ${userRekening || '?'}
Nominal: ${imageAnalysis.nominal || '?'} | Bank: ${imageAnalysis.bank || '?'}
Bukti sudah masuk antrian QC. Beritahu customer bahwa bukti TF sudah diterima dan sedang dicek oleh tim finance.`;
        } else if (imageAnalysis.rekening_cocok === true) {
          notif = `[SISTEM] Bukti transfer VALID dan rekening ${rekStatus}
Bank: ${imageAnalysis.bank || '?'} | Nominal: ${imageAnalysis.nominal || '?'} | Tanggal: ${imageAnalysis.tanggal || '?'}
Konfirmasi ke customer bahwa bukti TF sudah diterima dan sedang dicek oleh tim finance. Pesanan akan segera diproses setelah transfer dikonfirmasi.`;
        } else {
          notif = `[SISTEM] Customer kirim bukti transfer — rekening tujuan ${rekStatus}.
Bank: ${imageAnalysis.bank || '?'} | Nominal: ${imageAnalysis.nominal || '?'}
Bukti sudah masuk antrian QC. Beritahu customer bahwa bukti TF sudah diterima dan sedang dicek oleh tim finance.`;
        }
      }
      history.push({ role: 'user', content: notif });
    }

    // ── Fallback: image gagal download tapi awaiting bukti TF → masukkan QC tanpa gambar ──
    if (imageDownloadFailed && !imageAnalysis) {
      if (earlyQC?.kind === 'fallback' || needsFallbackQC(convState)) {
        // Normalnya QC sudah dikerjakan sebelum debounce (earlyQC)
        const qcRes = earlyQC?.kind === 'fallback'
          ? earlyQC
          : await submitBuktiTfFallbackQC({
              userId, customer, conversation, product, convState, buktiUrl: chatImageUrl,
              waSession, qcGroupJid: QC_GROUP_JID,
            });
        const qcOk = qcRes.ok;
        if (qcOk && qcRes.sudahAcc) {
          // Pembayaran chat ini sudah di-ACC → gambar disimpan sebagai bukti tambahan, tidak masuk QC lagi
          history.push({ role: 'user', content: `[SISTEM] Customer kirim gambar (tidak terbaca otomatis). Pembayaran pesanan ini SUDAH dikonfirmasi tim finance sebelumnya${qcRes.orderId ? ` (Order ID: ${qcRes.orderId})` : ''}. Kalau gambar itu bukti transfer, bilang singkat sudah kami terima dan pembayarannya sudah terkonfirmasi. JANGAN bilang sedang dicek tim finance, JANGAN minta kirim ulang.` });
        } else if (qcOk) {
          // Hint ke Claude: bukti sudah diterima, jangan minta kirim ulang
          history.push({ role: 'user', content: `[SISTEM] Customer kirim bukti transfer. Bukti sudah masuk antrian QC dan sedang dicek oleh tim finance. Konfirmasi ke customer bahwa bukti TF sudah diterima dan pesanan sedang diproses.` });
        } else {
          // Simpan QC gagal → balasan netral; grup QC sudah dapat peringatan (notifyQCFailed)
          history.push({ role: 'user', content: `[SISTEM] Customer kirim bukti transfer, tapi bukti ini BELUM berhasil masuk antrian pengecekan otomatis. Tim CS sudah diberi tahu untuk cek manual.
Balas singkat dan sopan: terima kasih, bukti transfernya sudah kami terima dan akan kami cek manual dulu, nanti dikabari lagi.
JANGAN bilang sudah dicek / sedang dicek tim finance, JANGAN bilang pesanan sedang atau akan segera diproses/dikirim, dan JANGAN minta customer kirim ulang bukti.` });
        }
      } else {
        // Bukan sedang menunggu bukti TF (mis. pesanan COD) → gambar TIDAK masuk QC.
        // Jangan sampai bot bilang bukti TF diterima; minta customer jelaskan / ketik ulang isinya.
        const metodeNow = metodeBayarAktif(convState);
        const isCODNow  = !!metodeNow && !isTransferMetode(metodeNow);
        history.push({ role: 'user', content: `[SISTEM] Customer kirim gambar, tapi isi gambarnya tidak bisa dibaca sistem.${isCODNow ? ' Pesanan customer ini bayar COD, jadi gambar ini BUKAN bukti transfer.' : ''}
JANGAN bilang bukti transfer sudah diterima atau sedang dicek tim finance, dan jangan sebut error teknis.
Kalau pesan customer menjelaskan isi gambarnya (mis. "alamatnya yang ini"), minta customer dengan sopan mengetik ulang isinya (mis. alamat lengkap: nama jalan/dusun, desa, kecamatan, kota) karena gambarnya kurang jelas terbaca. Kalau maksud gambarnya tidak jelas, tanya dengan sopan gambar itu untuk apa, atau minta kirim ulang gambarnya.${convState.awaiting_order_confirm || convState.awaiting_order_correction ? ' Pesanan masih menunggu konfirmasi customer — JANGAN generate [ORDER_CONFIRMED] dan jangan anggap pesanan sudah dicatat.' : ''}` });
      }
    }

    // ── Gambar sebelumnya belum masuk QC → jangan klaim bukti TF sudah diterima ──
    if (gambarBelumMasukQC) {
      history.push({ role: 'user', content: `[SISTEM] Gambar yang dikirim customer sebelumnya TIDAK masuk antrian pengecekan bukti transfer. JANGAN bilang bukti transfer sudah diterima atau sedang dicek tim finance. Kalau customer tanya soal bukti transfernya, bilang singkat bukti transfernya kami cek dulu ya kak, tanpa bilang sudah masuk atau sedang diproses.` });
    }

    // ── Ongkir sudah dihitung saat lead form masuk, tapi total belum pernah tampil di chat
    //    (mis. customer chat duluan sebelum greeting terkirim) → tampilkan di balasan pertama ──
    let ongkirHint = autoLoadedOngkir;
    if (!ongkirHint && convState.ongkir_dari_form && !convState.total_form_tampil && convState.ongkir && !convState.order_placed) {
      const sudahTampil = history.some(h => h.role === 'assistant' && typeof h.content === 'string' && /TOTAL/i.test(h.content) && /Rp/.test(h.content));
      if (!sudahTampil) ongkirHint = convState.ongkir;
      await updateConvState(conversation.id, { total_form_tampil: true }).catch(() => {});
      convState.total_form_tampil = true;
    }

    // ── Hint ke Claude jika auto-load ongkir baru berhasil → suruh tampilkan total ──
    if (ongkirHint) {
      history.push({ role: 'user', content:
        buildOngkirInjeksi(ongkirHint, product,
          `Wilayah customer sudah diketahui dari data sebelumnya: ${convState.wilayah}. `) +
        (isNoCOD(ongkirHint)
          ? `\n\nLangsung tampilkan total Transfer ke customer sekarang (wilayah ini tidak bisa COD — JANGAN tawarkan COD). JANGAN tanya alamat lagi.`
          : `\n\nLangsung tampilkan total harga COD & Transfer ke customer sekarang, lalu tanya metode bayar. JANGAN tanya alamat lagi.`)
      });
    }

    // ── Auto-resolve wilayah & ongkir sebelum call Claude ──
    const { pendingKecResolvedWilayah, precomputedOngkir, precomputedFirst, autoOngkirResult } = await resolveWilayahPreClaude({
      message, convState, conversation, customer, product,
      history, aiKey, aiBase, aiFallback, userMngAreaId, userRekening, wa_number,
    });
    // Safety: pastikan history tidak berakhir dengan assistant sebelum call Claude
    if (!history.length || history[history.length - 1].role === 'assistant') {
      history.push({ role: 'user', content: message || '[pesan customer]' });
    }

    let rawReply;

    if (autoOngkirResult) {
      // Inject hasil ongkir langsung ke Claude — skip nunggu marker
      const { wilayah, hasil, fromAddress } = autoOngkirResult;
      const prefix = fromAddress
        ? `Sistem berhasil detect wilayah dari alamat customer: ${wilayah}. Langsung tampilkan total harga — JANGAN konfirmasi wilayah dulu, JANGAN tanya "apakah alamatnya sudah benar". `
        : `Customer konfirmasi wilayah: ${wilayah}. `;
      const injeksi = buildOngkirInjeksi(hasil, product, prefix);

      const historyWithOngkir = [
        ...history,
        { role: 'user', content: injeksi },
      ];
      rawReply = await callClaude(systemPrompt, historyWithOngkir, chatModel, aiKey, aiBase, aiFallback);
    } else {
      rawReply = await callClaude(systemPrompt, history, chatModel, aiKey, aiBase, aiFallback);
    }

    if (!rawReply) {
      console.log(`[callClaude] rawReply kosong — skip, tidak kirim reply`);
      return res.status(200).json({ ok: true, skipped: 'empty_reply_from_ai' });
    }

    // ── Process markers (WILAYAH_OK, CEK_ONGKIR, ORDER_CONFIRMED, etc.) ──
    const markerResult = await processMarkers({
      rawReply, conversation, convState, customer, product,
      history, systemPrompt, chatModel, aiKey, aiBase, aiFallback,
      waSession, reply_jid, wa_number, message,
      userMngAreaId, userRekening,
      precomputedOngkir, precomputedFirst, autoOngkirResult, pendingKecResolvedWilayah,
    });
    if (markerResult.earlyReturn) {
      // Balasan sudah dikirim di dalam processMarkers — foto tetap ikut kalau AI menulis [KIRIM_FOTO]
      if (markerResult.kirimFoto) await kirimFotoProduk({ waSession, reply_jid, conversation, product, alasan: 'penanda' });
      return res.status(200).json(markerResult.earlyReturn);
    }
    let reply = markerResult.reply;
    if (markerResult.rawReply) rawReply = markerResult.rawReply;

    if (!reply) {
      // AI cuma tulis penanda tanpa teks → foto tetap dikirim
      if (markerResult.kirimFoto) await kirimFotoProduk({ waSession, reply_jid, conversation, product, alasan: 'penanda' });
      return res.status(200).json({ ok: true, skipped: 'empty_reply' });
    }

    // ── Pengaman terakhir: wilayah tanpa COD → balasan tidak boleh menawarkan COD ──
    if ((isNoCOD(convState.ongkir) || convState.cod_blacklist) && !convState.order_placed && cariTawaranCOD(reply).length) {
      const ongkirNoCOD = convState.cod_blacklist ? { ...(convState.ongkir || {}), cod_available: false, cod_blacklist: true } : convState.ongkir;
      reply = await bersihkanTawaranCOD(reply, ongkirNoCOD, { aiKey, aiBase, aiFallback, chatModel });
    }

    console.log(`Reply untuk ${wa_number}: ${reply.slice(0, 80)}`);

    // ── Simpan & kirim balasan ─────────────────────────────────
    // ── Simpan & kirim — wamid dari Baileys untuk fitur edit/hapus ──
    // (sendWA dipanggil di bawah, setelah flag waiting_for_location)

    // ── Set flag waiting_for_location kalau AI baru nanya alamat/wilayah ──
    if (!convState.ongkir && !convState.waiting_for_location) {
      const aiNanyaLokasi = /\b(kota|kecamatan|kelurahan|alamat|wilayah|daerah|kirim ke|lokasi|tinggal di|domisili)\b/i.test(reply) && /\?/.test(reply);
      if (aiNanyaLokasi) {
        await updateConvState(conversation.id, { waiting_for_location: true });
        console.log(`[location] Flag waiting_for_location di-set`);
      }
    }

    // ── Set flag waiting_for_alamat_detail kalau AI nanya alamat detail/patokan (wilayah sudah ada) ──
    // Balasan customer berikutnya dibaca Haiku 4.5 dan disimpan ke customers.alamat.jalan
    if ((convState.ongkir || convState.wilayah_data) && !convState.waiting_for_alamat_detail && !convState.order_placed
        && !isAlamatLengkapConv(customer, convState)) {
      const aiNanyaAlamatDetail = /\b(alamat|jalan|jln|rt|rw|patokan|dusun|gang|gg|nomor rumah|no rumah|blok|detail)\b/i.test(reply) && /\?/.test(reply);
      if (aiNanyaAlamatDetail) {
        await updateConvState(conversation.id, { waiting_for_alamat_detail: true, alamat_detail_tries: 0 });
        convState.waiting_for_alamat_detail = true;
        console.log(`[alamat] Flag waiting_for_alamat_detail di-set`);
      }
    }

    // ── Kirim gambar produk: AI tulis [KIRIM_FOTO] (utama) ATAU pesan customer jelas minta foto (cadangan) ──
    const mintaFotoKataKunci = customerMintaFoto(message);
    const kirimFoto = markerResult.kirimFoto || mintaFotoKataKunci;
    if (kirimFoto) console.log(`[FOTO] penanda=${!!markerResult.kirimFoto} kataKunci=${mintaFotoKataKunci} adaGambar=${!!product?.gambar_url}`);

    // Kirim teks reply dulu — capture wamid untuk fitur edit/hapus
    const { wamid: wamid_reply } = await sendWA(waSession, reply_jid, reply).catch(()=>({}));
    await saveMessage(conversation.id, 'ai', reply, wamid_reply);

    // Selalu kirim tiap diminta (tidak peduli sudah pernah), lalu simpan ke riwayat chat
    if (kirimFoto) {
      await kirimFotoProduk({ waSession, reply_jid, conversation, product, alasan: markerResult.kirimFoto ? 'penanda' : 'kata-kunci' });
    }

    // ── Detect cancel ────
    // Kata kunci hanya saringan awal (dicek di teks customer yang bersih, bukan bungkus [SISTEM ...]).
    // AI memutuskan apakah customer memang minta batal. Setelah closing: bot tanya konfirmasi dulu,
    // order baru dibatalkan kalau customer jawab YA (lihat "Jawaban customer atas pertanyaan ..." di atas).
    const teksBatal = teksUntukDeteksiBatal(message, vnTranskripsi);
    if (teksBatal && adaKataBatal(teksBatal) && !convState.is_cancelled) {
      // Repeat order terbuka (order lama sudah beres) → "batal" = batal repeat yang belum jadi order,
      // bukan batalkan order lama yang sudah selesai. Order lama masih jalan (order_jalan_id) →
      // "batal" tetap soal order itu (alur konfirmasi batal). Order aktif = order terbaru di chat ini.
      const isPostClosing = !!(convState.order_placed || (convState.closed_order_id && !convState.repeat_order_boleh));
      const orderAktifId = convState.last_order_id || convState.closed_order_id || null;

      if (isPostClosing) {
        const kunci = kunciOrderBatal(orderAktifId, conversation.id);
        const sudahDiproses = convState.cancel_order_id === kunci;
        const masihNunggu = konfirmasiBatalAktif(convState.cancel_confirm_pending);
        if (sudahDiproses || masihNunggu) {
          console.log(`[CANCEL-POST] Conv ${conversation.id} kata batal diabaikan (${sudahDiproses ? 'order sudah diproses batal' : 'konfirmasi batal masih menunggu'})`);
        } else {
          const order = orderAktifId
            ? (await sbGet('orders_new', `?id=eq.${orderAktifId}&select=id,status,no_resi,sampai&limit=1`).catch(() => []))[0] || null
            : null;
          if (!orderBisaDibatalkan(order)) {
            console.log(`[CANCEL-POST] Conv ${conversation.id} order ${order?.id} status ${order?.status}${order?.sampai ? ' (sudah sampai)' : ''} — tidak ditanya batal`);
          } else {
            const niat = await cekNiatBatal({
              teks: teksBatal, riwayat: await ambilRiwayatBatal(), sudahClosing: true,
              namaProduk: product?.nama, aiKey, aiBase, aiFallback,
            });
            console.log(`[CANCEL-POST] Conv ${conversation.id} niat batal: ${niat}`);
            if (niat === 'BATAL') {
              await updateConvState(conversation.id, {
                cancel_confirm_pending: {
                  order_id: orderAktifId,
                  order_key: kunci,
                  alasan: teksBatal.slice(0, 300),
                  asked_at: new Date().toISOString(),
                },
              });
              await new Promise(r => setTimeout(r, 800));
              const tanya = pesanTanyaBatal(product?.nama);
              const { wamid: wamid_tb } = await sendWA(waSession, reply_jid, tanya).catch(() => ({}));
              await saveMessage(conversation.id, 'ai', tanya, wamid_tb);
              console.log(`[CANCEL-POST] Conv ${conversation.id} ditanya konfirmasi batal`);
            }
          }
        }
      } else {
        const niat = await cekNiatBatal({
          teks: teksBatal, riwayat: await ambilRiwayatBatal(), sudahClosing: false,
          namaProduk: product?.nama, aiKey, aiBase, aiFallback,
        });
        if (niat !== 'BATAL') {
          console.log(`[CANCEL] Conv ${conversation.id} ada kata batal tapi AI: bukan batal`);
        } else {
          const prevCancelCount = (convState.cancel_count || 0) + 1;
          if (prevCancelCount >= 2) {
            // Pre-closing: 2x batal baru label
            await updateConvState(conversation.id, { is_cancelled: true, cancel_count: prevCancelCount });
            console.log(`[CANCEL] Conv ${conversation.id} ditandai cancelled (customer bilang ${prevCancelCount}x)`);
          } else {
            // Pre-closing: pertama kali bilang cancel → bot masih coba retain
            await updateConvState(conversation.id, { cancel_count: prevCancelCount });
            console.log(`[CANCEL] Conv ${conversation.id} cancel_count=${prevCancelCount} (bot akan coba retain)`);
          }
        }
      }
    }

    // ── Auto-kirim foto testimoni ────
    // Trigger: customer minta ATAU bot reply menyebut testimoni/bukti
    const tanyaTestimoni = /\b(testimoni\w*|testi\w*|bukti\w*|review\w*|hasil\w*|nyata|beneran|real|ada yang sudah|yang udah pakai|yang sudah pakai|ada hasilnya|ada fotonya|foto hasilnya|foto buktinya|sebelum sesudah|before after|ada reviewnya|ada buktiny)/i.test(message);
    const botSebutTesti = /\b(testimoni\w*|testi\w*|bukti.*pakai|kirimkan.*testi|kirim.*testi|ini testimoni)/i.test(reply);
    const testiList = Array.isArray(product?.testimoni_urls) ? product.testimoni_urls.filter(Boolean) : [];
    const sudahKirimTesti = convState.testimoni_terkirim;

    if ((tanyaTestimoni || botSebutTesti) && testiList.length > 0 && !sudahKirimTesti) {
      await new Promise(r => setTimeout(r, 800));
      try {
        for (let i = 0; i < testiList.length; i++) {
          if (i > 0) await new Promise(r => setTimeout(r, 500));
          const caption = i === 0 ? `Ini testimoni dari customer kami kak 😊` : null;
          await sendWA(waSession, reply_jid, null, false, testiList[i], caption);
        }
        await updateConvState(conversation.id, { testimoni_terkirim: true });
        console.log(`[TESTI] ${testiList.length} foto testimoni terkirim`);
      } catch(e) {
        console.error(`[TESTI] Gagal kirim testimoni:`, e.message);
      }
    }

    // ── Kirim link chat ke grup Pengiriman SEKALI saat customer balas bermasalah ──
    // Flag pengiriman_link_sent dipertahankan di findOrCreateConversation → sekali kirim = selesai
    if (convState.delivery_issue && !convState.pengiriman_link_sent && PENGIRIMAN_GROUP_JID) {
      try {
        // Set flag DULU sebelum kirim — kalau pesan berikutnya masuk, flag sudah true
        await updateConvState(conversation.id, { pengiriman_link_sent: true });
        convState.pengiriman_link_sent = true; // update local state juga

        const custPhone = (customer?.wa_number || '').replace(/^62/, '0');
        const custNama = customer?.nama || 'Customer';
        const issueResi = convState.delivery_issue_resi || '';
        const issueType = convState.delivery_issue_type === 'retur' ? 'Retur' : 'Bermasalah';
        const chatLink = `https://csadsy.vercel.app/chat-share?conv=${conversation.id}`;

        const linkMsg = `⚠️ *Paket ${issueType}*\n\n👤 ${custNama} (${custPhone})\n📦 Resi: ${issueResi}\n\n💬 Customer balas:\n"${(message || '').slice(0, 150)}"\n\n🔗 Lihat percakapan:\n${chatLink}`;

        await sendWA(waSession, PENGIRIMAN_GROUP_JID, linkMsg, true).catch(() => {});
        console.log(`[PENGIRIMAN-LINK] Link terkirim ke grup pengiriman — flag sudah di-set, ga akan kirim lagi`);
      } catch (e) {
        console.error('[PENGIRIMAN-LINK] Error:', e.message);
      }
    }

    // ── Update ringkasan berjalan (setiap 8 pesan — dikurangi dari 4 untuk hemat rate limit) ──
    try {
      const allMsgs = await sbGet('conv_messages', `?conversation_id=eq.${conversation.id}&select=id`);
      if (allMsgs.length % 8 === 0) updateRingkasan(conversation.id, aiKey, aiBase, aiFallback).catch(() => {});
    } catch(e) {
      console.error('Ringkasan error:', e.message);
    }

    res.status(200).json({ ok: true });

  } catch (err) {
    console.error('Webhook error:', err.message, err.stack);
    if (!res.headersSent) res.status(200).json({ ok: true, error: err.message });
  }
};

module.exports.config = {
  api: { bodyParser: { sizeLimit: '10mb' } },
};
