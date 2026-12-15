// ══════════════════════════════════════════════════════════
//  Follow-up Otomatis — Stage-Based Queue System
//
//  Cron tiap 5 menit via VPS crontab:
//    */5 0-14 * * * curl -s ".../api/followup?secret=..."
//
//  Flow:
//    1. Greeting real-time (pending 3 menit)
//    2. Order Confirm FU — bertahap (niat beli tinggi!)
//       - Stage 1: 30 menit  → soft reminder
//       - Stage 2: 2 jam     → push + detail order
//       - Stage 3: 6 jam     → last call hari ini
//       - Stage 4: hari ke-2 → reminder
//       - Stage 5: hari ke-3 → final, pintu terbuka
//       - COD vs Transfer pesan beda
//       - Timer reset kalau customer bales (bukan confirm)
//    3. Stage-based FU (lead belum order):
//       - Scan conversation aktif
//       - Cek stage → delay (30m / 1j / 2j)
//       - last_msg_at + delay <= sekarang → eligible
//       - Cek followup_queue: udah di-FU hari ini? → skip
//       - Max 3 per produk per run
//
//  Stage delays (Bagian 3):
//    ongkir_no_metode  : 30 menit (paling dekat closing)
//    awaiting_bukti_tf : 1 jam (kasih waktu transfer)
//    wilayah_no_ongkir : 30 menit (perlu alamat ulang)
//    waiting_location  : 1 jam (belum kasih alamat)
//    cold_lead         : 2 jam (default)
// ══════════════════════════════════════════════════════════

const SUPABASE_URL        = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY= process.env.SUPABASE_SERVICE_KEY;
const BAILEYS_URL         = process.env.BAILEYS_URL;
const WEBHOOK_SECRET      = process.env.WEBHOOK_SECRET;
const CRON_SECRET         = process.env.CRON_SECRET;
const ANTHROPIC_KEY       = process.env.ANTHROPIC_KEY;
const { isNoCOD, cariTawaranCOD, buangTawaranCOD } = require('./_lib/no-cod');
const { saranStr } = require('./_lib/wilayah-matcher');
const { susunKonteks, stageFUJatuhTempo, isiTemplateFU, isRepeatFUEnabled, ambilOrdersCustomer, ambilMasaPakai } = require('./_lib/repeat-context');

const MAX_PER_PRODUCT = 3;   // max FU per produk per 5 menit
const MAX_FU_DAYS     = 3;   // stop FU setelah 3 hari tanpa response

// ── Helpers ───────────────────────────────────────────────
async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally { clearTimeout(id); }
}

function sbH() {
  return {
    'Content-Type': 'application/json',
    'apikey': SUPABASE_SERVICE_KEY,
    'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
  };
}

async function sbGet(table, query = '') {
  const res = await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/${table}${query}`, { headers: sbH() });
  if (!res.ok) throw new Error(`sbGet ${table}: ${await res.text()}`);
  return res.json();
}

async function sbPatch(table, query, body) {
  const res = await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/${table}${query}`, {
    method: 'PATCH',
    headers: { ...sbH(), 'Prefer': 'return=minimal' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`sbPatch ${table}: ${await res.text()}`);
}

async function sbPost(table, body) {
  const res = await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/${table}`, {
    method: 'POST',
    headers: { ...sbH(), 'Prefer': 'return=minimal' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`sbPost ${table}: ${await res.text()}`);
}

async function batchFetchCustomers(ids) {
  if (!ids.length) return new Map();
  const uniq = [...new Set(ids)];
  const rows = await sbGet('customers', `?id=in.(${uniq.join(',')})`).catch(() => []);
  return new Map(rows.map(r => [r.id, r]));
}

async function batchFetchProducts(ids) {
  if (!ids.length) return new Map();
  const uniq = [...new Set(ids)].filter(Boolean);
  if (!uniq.length) return new Map();
  const rows = await sbGet('products', `?id=in.(${uniq.join(',')})&select=id,nama,persona_cs_nama,harga,harga_bundling,berat_gram,promo_ongkir,wa_session_id,ai_provider,ai_api_key`).catch(() => []);
  return new Map(rows.map(r => [r.id, r]));
}

async function getWaSession(userId, productId) {
  if (productId) {
    const rows = await sbGet('products', `?id=eq.${productId}&select=wa_session_id&limit=1`).catch(() => []);
    if (rows[0]?.wa_session_id) return rows[0].wa_session_id;
  }
  const rows = await sbGet('products', `?user_id=eq.${userId}&aktif=eq.true&order=created_at.asc&select=wa_session_id&limit=1`).catch(() => []);
  return rows[0]?.wa_session_id || userId;
}

// WA message queue — dikumpulin, flush 1x ke VPS di akhir
let _fuQueueItems = [];

function queueWA(sessionId, jid, message, imageUrl = null, caption = null, convId = null) {
  _fuQueueItems.push({
    session_id: sessionId,
    wa_number: jid,
    message: imageUrl ? undefined : (message || ''),
    image_url: imageUrl || undefined,
    caption: caption || undefined,
    conv_id: convId || undefined,
  });
}

async function flushQueueToVPS() {
  if (!_fuQueueItems.length || !BAILEYS_URL) return { queued: 0 };
  try {
    const res = await fetchWithTimeout(`${BAILEYS_URL}/followup-queue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: WEBHOOK_SECRET, items: _fuQueueItems }),
    }, 10000);
    const data = await res.json();
    console.log(`[fu-queue] Flushed ${_fuQueueItems.length} items to VPS`);
    return data;
  } catch(e) {
    console.error(`[fu-queue] Flush failed: ${e.message}`);
    return { error: e.message };
  }
}

// ── Resolve AI endpoint (mwapi vs anthropic) ────────────
const MWAPI_BASE     = 'https://api.mwapi.dev';
const ANTHROPIC_BASE = 'https://api.anthropic.com';
function resolveAI(product) {
  if (product?.ai_api_key) {
    const base = product.ai_provider === 'mwapi' ? MWAPI_BASE : ANTHROPIC_BASE;
    return { key: product.ai_api_key, base };
  }
  return { key: ANTHROPIC_KEY, base: ANTHROPIC_BASE };
}

// ── Stage Detection — tentuin delay berdasarkan state ────
function getStageDelay(state) {
  // cancelled → stop semua follow-up
  if (state.is_cancelled) return null;
  // awaiting_order_confirm di-handle order reminder terpisah
  if (state.awaiting_order_confirm || state.awaiting_order_correction) return null;
  // order sudah masuk → stop
  if (state.order_placed) return null;

  if (state.ongkir && !state.metode_bayar)
    return { stage: 'ongkir_no_metode', delayMs: 30 * 60 * 1000 };
  if (state.awaiting_bukti_tf)
    return { stage: 'awaiting_bukti_tf', delayMs: 60 * 60 * 1000 };
  if (state.wilayah && !state.ongkir)
    return { stage: 'wilayah_no_ongkir', delayMs: 30 * 60 * 1000 };
  if (state.waiting_for_location)
    return { stage: 'waiting_location', delayMs: 60 * 60 * 1000 };
  // default: cold lead / ga bales dari awal
  return { stage: 'cold_lead', delayMs: 2 * 60 * 60 * 1000 };
}

// ── Generate pesan AI dari konteks percakapan ─────────────
async function generateAIFollowup(messages, namaKak, namaProduk, csNama, isLast = false, isFormLead = false, convState = {}, product = null) {
  const ai = resolveAI(product);
  const apiKey = ai.key || ANTHROPIC_KEY;
  if (!apiKey) return null;

  const recent = messages.slice(-6);
  const transcript = recent.map(m =>
    `${m.role === 'customer' ? 'Customer' : 'CS'}: ${(m.isi || '').replace(/\[.*?\]/g, '').trim()}`
  ).filter(l => l.split(': ')[1]).join('\n');

  const toneNote = isLast
    ? 'Ini follow-up TERAKHIR. Tone penutup — beri ruang, tidak maksa, pintu tetap terbuka.'
    : isFormLead
      ? 'Customer ini sudah isi form & niat beli (warm lead). Tone antusias, bantu segera, tunjukkan kamu prioritaskan mereka.'
      : 'Tone hangat, natural, sambung konteks.';

  const ongkir = convState.ongkir || null;
  let ongkirInfo = '';
  if (ongkir) {
    const fmt = n => `Rp ${Number(n||0).toLocaleString('id-ID')}`;
    const qty = convState.qty || 1;
    let bundling = product?.harga_bundling || [];
    if (typeof bundling === 'string') try { bundling = JSON.parse(bundling); } catch { bundling = []; }
    let harga = (product?.harga || ongkir.harga || 0) * qty;
    const exact = Array.isArray(bundling) && bundling.find(b => b.qty == qty);
    if (exact) harga = exact.harga;
    const totalTF  = harga + (ongkir.ongkirPromo ?? ongkir.ongkirAsli ?? 0);
    const totalCOD = totalTF + (ongkir.feeCOD || 0);
    const codOff   = ongkir.cod_available === false; // wilayah tanpa COD → jangan sebut COD sama sekali
    ongkirInfo = `\n\nDATA ONGKIR AKTUAL (gunakan angka ini, JANGAN mengarang):
- Produk: ${namaProduk}, qty: ${qty}
- Harga: ${fmt(harga)}
- Ongkir via ${ongkir.ekspedisi || 'kurir'}: ${fmt(ongkir.ongkirPromo ?? ongkir.ongkirAsli)}
- Total Transfer: ${fmt(totalTF)}
${codOff
  ? '- Wilayah ini TIDAK BISA COD. Pembayaran hanya Transfer. DILARANG menyebut atau menawarkan COD.'
  : `- Total COD: ${fmt(totalCOD)}`}`;
  }

  const prompt = `Kamu ${csNama || 'Sari'}, CS WhatsApp toko ${namaProduk || 'produk kami'}.

Customer ${namaKak ? 'kak ' + namaKak : 'ini'} belum balas beberapa saat.

Akhir percakapan:
---
${transcript}
---

${toneNote}${ongkirInfo}

Buat SATU pesan follow-up WhatsApp:
- 1-2 kalimat SAJA
- Natural, jangan kaku
- Sambung dari konteks terakhir
- Panggil "Kak" atau nama depannya
- 1 emoji saja
- DILARANG markdown
- ⛔ DILARANG sebut harga, total, rekening, atau angka apapun kecuali ada di DATA ONGKIR AKTUAL di atas
- ⛔ DILARANG mengarang angka dari percakapan

Tulis pesannya langsung tanpa penjelasan.`;

  try {
    const res = await fetchWithTimeout(`${ai.base}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 150,
        messages: [{ role: 'user', content: prompt }],
      }),
    }, 20000);
    const data = await res.json();
    return data.content?.[0]?.text?.trim() || null;
  } catch(e) {
    console.error('generateAIFollowup error:', e.message);
    return null;
  }
}

// ── Hitung total untuk follow-up stage "ongkir ada, belum pilih metode" ──
// state.ongkir tidak selalu menyimpan totalTransfer/totalCOD (mis. ongkir dihitung
// lewat balasan CS manual). Urutan: total tersimpan (sudah dibulatkan, sama dengan
// yang dikirim bot) -> _allQtyRates sesuai qty -> hitung ulang dari harga + ongkir
// (+ fee COD), tanpa pembulatan, sama seperti hitungan cek ongkir CS di dashboard.
// Qty: state.qty, lalu ongkir._ongkirQty, lalu 1.
function hitungTotalFollowup(ongkir, state, product) {
  const num = v => Number(v) || 0;
  const ongkirQty = num(ongkir?._ongkirQty);
  const qty = num(state?.qty) || ongkirQty || 1;
  // Angka tersimpan di state.ongkir milik _ongkirQty; kalau qty sekarang beda, jangan dipakai.
  const qtySama = !ongkirQty || ongkirQty === qty;
  const codOff = ongkir?.cod_available === false;

  let totalTF  = qtySama ? num(ongkir?.totalTransfer) : 0;
  let totalCOD = qtySama && !codOff ? num(ongkir?.totalCOD) : 0;

  if (!(totalTF > 0 && (totalCOD > 0 || codOff)) && Array.isArray(ongkir?._allQtyRates)) {
    const r = ongkir._allQtyRates.find(x => num(x.qty) === qty);
    if (r) {
      if (!(totalTF > 0))  totalTF  = num(r.totalTF);
      if (!(totalCOD > 0) && !codOff) totalCOD = num(r.totalCOD);
    }
  }

  let harga = qtySama ? num(ongkir?.harga) : 0;
  if (!harga) {
    let bundling = product?.harga_bundling || [];
    if (typeof bundling === 'string') { try { bundling = JSON.parse(bundling); } catch { bundling = []; } }
    const exact = Array.isArray(bundling) && bundling.find(b => num(b.qty) === qty);
    harga = exact ? num(exact.harga) : num(product?.harga) * qty;
  }

  if (!(totalTF > 0)) {
    const ongkirVal = num(ongkir?.ongkirPromo ?? ongkir?.ongkirAsli);
    if (harga > 0 && ongkirVal > 0) totalTF = harga + ongkirVal;
  }
  if (!(totalCOD > 0) && !codOff && harga > 0) {
    const codOngkir = num(ongkir?.codOngkirPromo ?? ongkir?.ongkirPromo ?? ongkir?.ongkirAsli);
    if (codOngkir > 0) {
      const fee = num(ongkir?.feeCOD) || Math.ceil((harga + codOngkir) * 0.03);
      totalCOD = harga + codOngkir + fee;
    }
  }
  return { totalTF, totalCOD, codOff };
}

// ── Kirim follow-up ke satu conversation ─────────────────
async function kirimFollowup(conv, customer, namaProduk, csNama, schedule, now, product = null) {
  const state = conv.state || {};

  const isFormLead = conv.sumber === 'form' || state.is_form_lead === true;
  const jid = customer.reply_jid || customer.wa_number;
  const namaKak = customer.nama && customer.nama !== customer.wa_number
    ? customer.nama.split(' ')[0] : '';

  const recentMsgs = await sbGet('conv_messages',
    `?conversation_id=eq.${conv.id}&order=created_at.desc&limit=6`
  );
  recentMsgs.reverse();

  let message  = null;
  let imageUrl = null;
  let caption  = null;

  const tipe = schedule?.tipe || 'ai';
  const hariIni = schedule?.hari || 1;
  const isLastDay = schedule?.is_last || false;

  // ── Stage-based template: PRIORITAS UTAMA ──
  const panggilan = namaKak ? `Kak ${namaKak}` : 'Kak';
  const ongkir = state.ongkir;
  let isStageHandled = false;

  if (ongkir && !state.metode_bayar && !state.awaiting_order_confirm) {
    const fmt = n => `Rp ${Number(n||0).toLocaleString('id-ID')}`;
    const { totalTF, totalCOD, codOff } = hitungTotalFollowup(ongkir, state, product); // codOff = area tanpa kurir COD
    if (codOff && totalTF > 0) {
      // Area tidak support COD: sebut total transfer saja, jangan tawarkan COD.
      message = hariIni <= 1
        ? `${panggilan}, pesanannya jadi kami proses? 😊\n\nTotal transfer: 💳 ${fmt(totalTF)}\n\nUntuk area kakak pembayarannya via transfer ya kak 🙏`
        : `${panggilan}, kemarin totalnya sudah kami hitung ya 😊\n\nTotal transfer: 💳 ${fmt(totalTF)}\n\nMasih jadi order kak? Untuk area kakak pembayarannya via transfer ya 🙏`;
    } else if (codOff) {
      message = hariIni <= 1
        ? `${panggilan}, pesanannya jadi kami proses? 😊\n\nUntuk area kakak pembayarannya via transfer ya kak 🙏`
        : `${panggilan}, kemarin ongkirnya sudah kami hitung ya 😊\n\nMasih jadi order kak? Untuk area kakak pembayarannya via transfer ya 🙏`;
      console.warn(`[stage-fu] conv ${conv.id}: total tidak bisa dihitung, kirim tanpa nominal`);
    } else if (totalTF > 0 && totalCOD > 0) {
      message = hariIni <= 1
        ? `${panggilan}, pesanannya jadi kami proses? 😊\n\nTotal:\n💳 Transfer: ${fmt(totalTF)}\n📦 COD: ${fmt(totalCOD)}\n\nEnaknya COD atau Transfer kak?`
        : `${panggilan}, kemarin totalnya sudah kami hitung ya 😊\n\n💳 Transfer: ${fmt(totalTF)}\n📦 COD: ${fmt(totalCOD)}\n\nMasih jadi order kak? Enaknya COD atau Transfer? 🙏`;
    } else {
      // Total tidak bisa dihitung: jangan kirim nominal Rp 0 ke customer.
      message = hariIni <= 1
        ? `${panggilan}, pesanannya jadi kami proses? 😊\n\nEnaknya COD atau Transfer kak?`
        : `${panggilan}, kemarin ongkirnya sudah kami hitung ya 😊\n\nMasih jadi order kak? Enaknya COD atau Transfer? 🙏`;
      console.warn(`[stage-fu] conv ${conv.id}: total tidak bisa dihitung, kirim tanpa nominal`);
    }
    isStageHandled = true;
    console.log(`[stage-fu] conv ${conv.id} hari ${hariIni}: ongkir ada, tanya metode`);

  } else if (state.awaiting_bukti_tf) {
    message = hariIni <= 1
      ? `${panggilan}, sudah sempat transfer kak? Kalau sudah, kirim bukti TF-nya ya biar bisa segera kami proses 🙏`
      : `${panggilan}, kami masih nunggu bukti transfer-nya ya kak 😊 Kalau sudah transfer, langsung kirim foto buktinya biar bisa segera diproses 🙏`;
    isStageHandled = true;
    console.log(`[stage-fu] conv ${conv.id} hari ${hariIni}: awaiting bukti TF`);

  } else if (state.wilayah && !ongkir) {
    message = hariIni <= 1
      ? `${panggilan}, maaf tadi sempat ada kendala. Boleh konfirmasi lagi kak alamat pengirimannya ke mana? Biar kami cek ongkirnya 😊`
      : `${panggilan}, boleh info alamat lengkapnya kak? Biar kami cek ongkir dan totalnya ya 😊`;
    isStageHandled = true;
    console.log(`[stage-fu] conv ${conv.id} hari ${hariIni}: wilayah ada, ongkir gagal`);

  } else if (state.waiting_for_location && !ongkir) {
    // Tahap lokasi: dulu di-skip (tidak ada follow-up sama sekali) → chat nyangkut. Sekarang tanya bagian yang kurang saja.
    const saran = state.saran_wilayah;
    const pendKec = state.pending_kecamatan;
    if (saran?.kecamatan) {
      message = hariIni <= 1
        ? `${panggilan}, alamatnya masuk ${saranStr(saran)} ya? Kalau benar, kami langsung hitungkan totalnya 😊`
        : `${panggilan}, pesanannya masih kami simpan ya 😊 Alamatnya masuk ${saranStr(saran)} kan kak? Biar langsung kami hitung totalnya 🙏`;
    } else if (pendKec?.kecamatan) {
      message = hariIni <= 1
        ? `${panggilan}, boleh info nama desa/kelurahannya di Kecamatan ${pendKec.kecamatan}? Biar kami hitungkan totalnya 😊`
        : `${panggilan}, pesanannya masih kami simpan ya 😊 Tinggal nama desa/kelurahannya di Kecamatan ${pendKec.kecamatan} kak, biar langsung kami hitung totalnya 🙏`;
    } else {
      message = hariIni <= 1
        ? `${panggilan}, boleh info kecamatan dan kota/kabupatennya? Biar kami hitungkan ongkir dan totalnya 😊`
        : `${panggilan}, pesanannya masih kami simpan ya 😊 Boleh info kecamatan dan kota/kabupatennya kak? Biar langsung kami hitung totalnya 🙏`;
    }
    isStageHandled = true;
    console.log(`[stage-fu] conv ${conv.id} hari ${hariIni}: tahap lokasi (${saran?.kecamatan ? 'saran' : pendKec?.kecamatan ? 'desa' : 'kecamatan'})`);
  }

  if (!isStageHandled) {
    if (tipe === 'ai') {
      message = await generateAIFollowup(recentMsgs, namaKak, namaProduk, csNama, isLastDay, isFormLead, state, product);
      // Wilayah tanpa COD → buang kalimat yang masih menawarkan COD
      if (message && isNoCOD(state?.ongkir) && cariTawaranCOD(message).length) {
        message = buangTawaranCOD(message);
      }
      if (!message) {
        message = namaKak
          ? `Kak ${namaKak}, masih ada yang bisa aku bantu? 😊`
          : `Masih ada yang bisa aku bantu kak? 😊`;
      }

    } else if (tipe === 'testimoni') {
      imageUrl = schedule.image_url || null;
      const defaultTesti = `Ini testimoni dari customer kami kak ${namaKak} 😊 Banyak yang sudah merasakan manfaatnya!`;
      caption  = (schedule.pesan_custom || defaultTesti).replace('{nama}', namaKak || 'Kak');
      if (!imageUrl) message = caption;

    } else if (tipe === 'promo') {
      imageUrl = schedule.image_url || null;
      const defaultPromo = `Ada promo spesial hari ini kak ${namaKak}! 🎉 Jangan sampai kelewatan ya`;
      caption  = (schedule.pesan_custom || defaultPromo).replace('{nama}', namaKak || 'Kak');
      if (!imageUrl) message = caption;

    } else if (tipe === 'custom') {
      const rawPesan = schedule.pesan_custom || `Halo kak ${namaKak}! Ada yang bisa aku bantu? 😊`;
      const pesanFinal = rawPesan.replace('{nama}', namaKak || 'Kak');
      imageUrl = schedule.image_url || null;
      if (imageUrl) {
        caption = pesanFinal;
        message = null;
      } else {
        message = pesanFinal;
      }
    }
  }

  // Queue ke VPS
  const waSession = await getWaSession(conv.user_id, conv.product_id);
  if (imageUrl) {
    queueWA(waSession, jid, null, imageUrl, caption, conv.id);
  } else if (message) {
    queueWA(waSession, jid, message, null, null, conv.id);
  } else {
    return null;
  }

  // Simpan ke conv_messages
  const isiLog = imageUrl
    ? `[Follow-up Hari ${hariIni} - ${tipe}] ${caption || ''}`
    : `[Follow-up Hari ${hariIni} - ${tipe}] ${message}`;
  await sbPost('conv_messages', { conversation_id: conv.id, role: 'ai', isi: isiLog });

  // Update state
  const followedDays     = state.followed_up_days || [];
  const followedSchedIds = state.followed_up_sched_ids || [];
  if (!followedDays.includes(hariIni)) followedDays.push(hariIni);
  if (schedule?.id && !followedSchedIds.includes(schedule.id)) followedSchedIds.push(schedule.id);

  await sbPatch('conversations', `?id=eq.${conv.id}`, {
    last_msg_at: now.toISOString(),
    state: {
      ...state,
      followed_up: true,
      followed_up_days: followedDays,
      followed_up_sched_ids: followedSchedIds,
      followed_up_at: now.toISOString(),
    },
  });

  return message || caption;
}

// ══════════════════════════════════════════════════════════
//  MAIN HANDLER — Cron tiap 5 menit
// ══════════════════════════════════════════════════════════
// ══════════════════════════════════════════════════════════
//  FU Repeat Order — customer yang barangnya sudah sampai
//  MATI default. Nyala hanya kalau env REPEAT_FU_ENABLED=true.
//  Preview tanpa kirim: GET /api/followup?secret=...&repeat_preview=1
//
//  Stage (masing-masing max 1x per order, dicatat di followup_queue fu_stage repeat_*):
//    cek_pakai : hari ke-3..5 setelah sampai → tanya pemakaian, tanpa jualan
//    mau_habis : 5 hari sebelum perkiraan habis s/d 7 hari sesudahnya → ajak lanjut
//  Skip: chat eskalasi, cancel, paket bermasalah, opt_out_promo, ada order baru
//  berjalan, customer chat dalam 24 jam terakhir. Kirim hanya 09.00–19.59 WIB.
//  Hanya akun company Adsy (lihat akunRepeatFU). Env opsional: REPEAT_FU_MAX_PER_RUN (default 10),
//  REPEAT_FU_USER_IDS / REPEAT_FU_COMPANY (ganti daftar akun),
//  REPEAT_HARI_PER_BOX (perkiraan 1 box habis, default 30 hari).
// ══════════════════════════════════════════════════════════
const REPEAT_FU_MAX_PER_RUN = Number(process.env.REPEAT_FU_MAX_PER_RUN) || 10;
// Akun yang boleh dapat FU repeat. Default: hanya akun di company "Adsy" (tabel companies,
// kolom assigned_user_ids) — Idola Group dan akun lain TIDAK ikut.
// REPEAT_FU_USER_IDS (dipisah koma) menggantikan daftar company kalau diisi.
// Gagal baca / daftar kosong → tidak kirim ke siapa pun.
const REPEAT_FU_USER_IDS = String(process.env.REPEAT_FU_USER_IDS || '').split(',').map(x => x.trim()).filter(Boolean);
const REPEAT_FU_COMPANY  = process.env.REPEAT_FU_COMPANY || 'Adsy';

async function akunRepeatFU() {
  if (REPEAT_FU_USER_IDS.length) return REPEAT_FU_USER_IDS;
  const rows = await sbGet('companies',
    `?name=ilike.${encodeURIComponent(REPEAT_FU_COMPANY)}&aktif=eq.true&select=assigned_user_ids&limit=5`
  ).catch(() => []);
  return [...new Set(rows.flatMap(r => Array.isArray(r.assigned_user_ids) ? r.assigned_user_ids : []))];
}

async function jalankanRepeatFU({ now, jamWIB, todayWIB, activeProductIds, preview = false, isTimeUp = () => false }) {
  const hasil = { kandidat: 0, terkirim: 0, rencana: [] };
  if (!preview && (jamWIB < 9 || jamWIB > 19)) return { ...hasil, skip: 'di_luar_jam' };
  if (!activeProductIds.length) return hasil;
  const akunBoleh = await akunRepeatFU();
  if (!akunBoleh.length) return { ...hasil, skip: 'tidak_ada_akun' };
  hasil.akun = akunBoleh.length;

  // Masa pakai per pcs per produk (products.masa_pakai_hari); kosong → cadangan HARI_PER_BOX
  const masaPakai = await ambilMasaPakai(activeProductIds);
  hasil.masa_pakai = masaPakai;
  hasil.produk_tanpa_masa_pakai = activeProductIds.filter(id => !masaPakai[id]).length;

  // Jendela cukup panjang untuk pembelian beberapa pcs (mis. 3 × 30 hari + 7 hari toleransi)
  const dari  = new Date(now.getTime() - 120 * 24 * 60 * 60 * 1000).toISOString();
  const sampai = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000).toISOString();
  const orders = await sbGet('orders_new',
    `?sampai=eq.true&status=neq.cancelled&sampai_at=gte.${dari}&sampai_at=lte.${sampai}`
    + `&product_id=in.(${activeProductIds.join(',')})`
    + `&user_id=in.(${akunBoleh.join(',')})`
    + `&select=id,user_id,customer_id,conversation_id,product_id,product_nama,qty,metode,alamat,customer_nama,status,sampai,sampai_at,updated_at,created_at`
    + `&order=sampai_at.desc&limit=1500`
  ).catch(() => []);

  // 1 order sampai terbaru per customer
  const perCustomer = new Map();
  for (const o of orders) {
    const k = `${o.user_id}:${o.customer_id}`;
    const prev = perCustomer.get(k);
    if (!prev || new Date(o.sampai_at) > new Date(prev.sampai_at)) perCustomer.set(k, o);
  }

  for (const order of perCustomer.values()) {
    if (isTimeUp()) break;
    if (!preview && hasil.terkirim >= REPEAT_FU_MAX_PER_RUN) break;
    if (!order.conversation_id || !order.customer_id) continue;
    if (!akunBoleh.includes(order.user_id)) continue;

    // Cek cepat stage dari order ini saja (tanpa query lain)
    const ctxAwal = susunKonteks([order], { now, masaPakai });
    const convs = await sbGet('conversations',
      `?id=eq.${order.conversation_id}&select=id,user_id,customer_id,product_id,status,state&limit=1`
    ).catch(() => []);
    const conv = convs[0];
    if (!conv) continue;
    const s = conv.state || {};
    // Riwayat FU repeat untuk order ini (sejak tanggal sampai, WIB) — di followup_queue,
    // bukan di state, karena state di-reset waktu chat selesai dibuka ulang.
    const tglSampaiWIB = new Date(new Date(order.sampai_at).getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const riwayat = await sbGet('followup_queue',
      `?conversation_id=eq.${conv.id}&fu_stage=like.repeat_*&fu_day=gte.${tglSampaiWIB}&select=fu_stage,fu_day`
    ).catch(() => null);
    if (riwayat === null) continue; // gagal baca riwayat → jangan kirim (hindari dobel)
    const sudah = {};
    for (const r of riwayat) sudah[String(r.fu_stage).replace(/^repeat_/, '')] = r.fu_day;
    const stage = stageFUJatuhTempo(ctxAwal, sudah);
    if (!stage) continue;
    hasil.kandidat++;

    if (conv.status === 'eskalasi' || s.is_cancelled || s.repeat_fu_stop) continue;
    if (s.delivery_issue && !s.delivery_issue_resolved) continue;

    const custs = await sbGet('customers',
      `?id=eq.${order.customer_id}&select=id,wa_number,nama,reply_jid,opt_out_promo,alamat&limit=1`
    ).catch(() => []);
    const cust = custs[0];
    if (!cust?.wa_number || cust.opt_out_promo) continue;

    // Pastikan ini memang order sampai terakhir & tidak ada order baru berjalan
    const semua = await ambilOrdersCustomer(order.user_id, order.customer_id);
    const ctx = susunKonteks(semua, { now, convState: s, customer: cust, masaPakai });
    if (!ctx || ctx.orderId !== order.id) continue;

    // Customer baru chat dalam 24 jam → jangan diganggu
    const lastCust = await sbGet('conv_messages',
      `?conversation_id=eq.${conv.id}&role=eq.customer&order=created_at.desc&limit=1&select=created_at`
    ).catch(() => []);
    if (lastCust[0]?.created_at && now.getTime() - new Date(lastCust[0].created_at).getTime() < 24 * 60 * 60 * 1000) continue;

    const pesan = isiTemplateFU(stage, ctx);
    if (!pesan) continue;

    if (preview) {
      hasil.rencana.push({ stage, conv: conv.id, order: order.id, customer: cust.nama || cust.wa_number,
        hari_sejak_sampai: ctx.hariSejakSampai, sisa_hari: ctx.sisaHari,
        masa_pakai_per_pcs: ctx.masaPakaiPerPcs, sumber_masa_pakai: ctx.sumberMasaPakai, pesan });
      continue;
    }

    // Klaim dulu SEBELUM kirim: /api/followup kadang terpanggil 2x bersamaan.
    // Unique index followup_queue_repeat_unik (conversation_id, fu_stage, fu_day) bikin
    // insert kedua gagal → panggilan kedua tidak ikut kirim. Insert gagal apa pun → jangan kirim.
    const diklaim = await sbPost('followup_queue', {
      conversation_id: conv.id,
      product_id: order.product_id || conv.product_id || null,
      fu_stage: `repeat_${stage}`,
      fu_day: todayWIB,
      status: 'sent',
    }).then(() => true).catch(e => {
      console.log(`[fu-repeat] Lewati ${conv.id} ${stage}: klaim gagal (${String(e.message).slice(0, 120)})`);
      return false;
    });
    if (!diklaim) continue;

    const waSession = await getWaSession(conv.user_id, order.product_id || conv.product_id);
    const jid = cust.reply_jid || cust.wa_number;
    queueWA(waSession, jid, pesan, null, null, conv.id);
    await sbPost('conv_messages', { conversation_id: conv.id, role: 'ai', isi: `[FU Repeat ${stage}] ${pesan}` }).catch(() => {});
    await sbPatch('conversations', `?id=eq.${conv.id}`, { last_msg_at: now.toISOString() }).catch(() => {});
    hasil.terkirim++;
    console.log(`[fu-repeat] ${stage} → ${cust.nama || cust.wa_number} (order ${order.id}, ${ctx.hariSejakSampai} hari sejak sampai)`);
  }
  return hasil;
}

module.exports = async function handler(req, res) {
  const authHeader = req.headers['authorization'] || '';
  const isManual   = req.method === 'GET' && req.query?.secret === CRON_SECRET;
  const isCron     = authHeader === `Bearer ${CRON_SECRET}`;

  if (CRON_SECRET && !isManual && !isCron) {
    return res.status(401).json({ ok: false, reason: 'unauthorized' });
  }
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).end();

  // Clear WA queue (safety: Vercel warm instance)
  _fuQueueItems.length = 0;

  const now       = new Date();
  const jamWIB    = (now.getUTCHours() + 7) % 24;
  const menitWIB  = now.getUTCMinutes();
  const jamNow    = `${String(jamWIB).padStart(2,'0')}:${String(menitWIB).padStart(2,'0')}`;
  // Tanggal WIB untuk daily dedup
  const todayWIB  = new Date(now.getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);

  console.log(`[followup] ${now.toISOString()} (WIB ${jamNow})`);

  let totalSent = 0, totalSkipped = 0;
  const details = [];
  const startTime = Date.now();
  const MAX_RUNTIME = 50000; // 50s safety (Vercel limit 60s)
  const isTimeUp = () => Date.now() - startTime > MAX_RUNTIME;

  try {
    // ── Filter: hanya produk dengan WA session aktif ──
    const activeProducts = await sbGet('products',
      `?wa_status=eq.connected&wa_session_id=not.is.null&aktif=eq.true&select=id,wa_session_id`
    ).catch(() => []);
    const activeProductIds = activeProducts.map(p => p.id);

    if (!activeProductIds.length) {
      return res.status(200).json({ ok: true, sent: 0, reason: 'no_active_sessions' });
    }
    const activeProductFilter = `&product_id=in.(${activeProductIds.join(',')})`;
    console.log(`[followup] ${activeProductIds.length} produk aktif`);

    // Preview FU repeat order (tidak kirim apa pun, tidak jalankan FU lain)
    if (req.query?.repeat_preview) {
      const preview = await jalankanRepeatFU({ now, jamWIB, todayWIB, activeProductIds, preview: true, isTimeUp });
      return res.status(200).json({ ok: true, repeat_fu_enabled: isRepeatFUEnabled(), preview });
    }

    // ═══════════════════════════════════════════════════
    //  BAGIAN 1 (Greeting): Dipindah ke VPS worker memory (timer 3 menit)
    //  BAGIAN 2 (Order Confirm FU): Dipindah ke VPS processor/followup-confirm.js
    // ═══════════════════════════════════════════════════

    const cutoff3d = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000).toISOString();
    const cutoff30m = new Date(now.getTime() - 30 * 60 * 1000).toISOString();

    // ═══════════════════════════════════════════════════
    //  BAGIAN 3: Stage-based Follow-up (queue system)
    // ═══════════════════════════════════════════════════

    // 3a. Ambil conversation yang sudah di-FU hari ini (dedup)
    const todayQueue = await sbGet('followup_queue',
      `?fu_day=eq.${todayWIB}&status=eq.sent&select=conversation_id`
    ).catch(() => []);
    const sentTodaySet = new Set(todayQueue.map(q => q.conversation_id));
    console.log(`[fu] Already sent today: ${sentTodaySet.size}`);

    // 3b. Scan conversation aktif yang diam >= 30 menit (minimum delay)
    // cutoff30m sudah dideclare di Bagian 2
    const allConvs = await sbGet('conversations',
      `?status=in.(baru,diproses)` +
      `&last_msg_at=lte.${cutoff30m}` +
      `&last_msg_at=gte.${cutoff3d}` +
      activeProductFilter +
      `&select=id,user_id,customer_id,product_id,sumber,state,last_msg_at` +
      `&order=last_msg_at.asc` +
      `&limit=500`
    ).catch(() => []);

    console.log(`[fu] Candidates: ${allConvs.length}`);

    // 3c. Filter eligible + rate limit per produk
    const productCount = {};
    const eligible = [];

    for (const conv of allConvs) {
      // Sudah di-FU hari ini?
      if (sentTodaySet.has(conv.id)) { totalSkipped++; continue; }

      const state = conv.state || {};

      // Stage + delay
      const stageInfo = getStageDelay(state);
      if (!stageInfo) { totalSkipped++; continue; } // handled by order reminder or already ordered

      // Sudah di-FU 3 hari berturut? Stop.
      const followedDays = state.followed_up_days || [];
      if (followedDays.length >= MAX_FU_DAYS) { totalSkipped++; continue; }

      // Cek delay: last_msg_at + delay <= sekarang?
      const lastMsg = new Date(conv.last_msg_at);
      if (lastMsg.getTime() + stageInfo.delayMs > now.getTime()) { totalSkipped++; continue; }

      // Rate limit per produk (max 3 per run)
      const pid = conv.product_id || 'default';
      if ((productCount[pid] || 0) >= MAX_PER_PRODUCT) { totalSkipped++; continue; }

      eligible.push({ conv, stage: stageInfo.stage });
      productCount[pid] = (productCount[pid] || 0) + 1;
    }

    console.log(`[fu] Eligible: ${eligible.length}`);

    if (eligible.length) {
      // 3d. Batch fetch customers + products
      const custMap = await batchFetchCustomers(eligible.map(e => e.conv.customer_id));
      const prodMap = await batchFetchProducts(eligible.map(e => e.conv.product_id).filter(Boolean));

      // 3e. Kirim FU + insert ke queue
      for (const { conv, stage } of eligible) {
        if (isTimeUp()) { console.log('[timeout] fu loop'); break; }

        try {
          const customer = custMap.get(conv.customer_id);
          if (!customer || (!customer.reply_jid && !customer.wa_number)) { totalSkipped++; continue; }

          const product = conv.product_id ? prodMap.get(conv.product_id) : null;
          const namaProduk = product?.nama || '';
          const csNama = product?.persona_cs_nama || 'Sari';

          // Hitung hari FU ke berapa
          const followedDays = (conv.state || {}).followed_up_days || [];
          const hari = followedDays.length + 1;
          const schedule = { hari, tipe: 'ai', is_last: hari >= MAX_FU_DAYS };

          // Cek pesan terakhir (non-stage: harus dari AI)
          const isStageFollow = (conv.state || {}).awaiting_bukti_tf
            || ((conv.state || {}).ongkir && !(conv.state || {}).metode_bayar)
            || ((conv.state || {}).wilayah && !(conv.state || {}).ongkir);

          if (!isStageFollow) {
            const lastMsgs = await sbGet('conv_messages',
              `?conversation_id=eq.${conv.id}&order=created_at.desc&limit=1`
            ).catch(() => []);
            if (!lastMsgs.length || lastMsgs[0].role !== 'ai') {
              totalSkipped++;
              continue;
            }
          }

          const pesan = await kirimFollowup(conv, customer, namaProduk, csNama, schedule, now, product);

          if (pesan !== null) {
            // Insert ke queue — tandai sudah FU hari ini
            await sbPost('followup_queue', {
              conversation_id: conv.id,
              product_id: conv.product_id || null,
              fu_stage: stage,
              fu_day: todayWIB,
              status: 'sent',
            }).catch(e => console.error(`[fu] Queue insert error: ${e.message}`));

            totalSent++;
            details.push({ type: 'fu', stage, conv: conv.id, customer: customer.nama, hari });
            console.log(`[fu] → ${customer.nama || customer.wa_number} (${stage}, hari ${hari})`);
          } else {
            totalSkipped++;
          }
        } catch(e) {
          console.error(`[fu] Error conv ${conv.id}:`, e.message);
        }
      }
    }

    // ═══════════════════════════════════════════════════
    //  4. FU Bermasalah — paket gagal antar, FU customer 1x/hari max 3x
    // ═══════════════════════════════════════════════════
    if (!isTimeUp()) {
      try {
        // Cari conversation dengan delivery_issue (termasuk status selesai — paket bermasalah biasanya post-closing)
        const issueConvs = await sbGet('conversations',
          `?state->>delivery_issue=eq.true&select=id,user_id,customer_id,product_id,state,last_msg_at`
          + `&order=last_msg_at.asc&limit=100`
        ).catch(() => []);

        const bermasalahConvs = issueConvs.filter(c => {
          const s = c.state || {};
          return s.delivery_issue && !s.delivery_issue_resolved && !s.delivered
            && (s.delivery_issue_fu_count || 0) < 3;
        });

        console.log(`[fu-bermasalah] ${bermasalahConvs.length} conversation dengan delivery issue`);

        for (const conv of bermasalahConvs) {
          if (isTimeUp()) break;
          const s = conv.state || {};
          const fuCount = s.delivery_issue_fu_count || 0;
          // Referensi waktu: FU terakhir, atau waktu pertama kali bermasalah
          const lastFuAt = s.delivery_issue_fu_last || s.delivery_issue_at;
          if (!lastFuAt) continue;

          // Cek 24 jam sudah lewat
          const elapsed = now.getTime() - new Date(lastFuAt).getTime();
          if (elapsed < 24 * 60 * 60 * 1000) continue;

          // Cek customer sudah bales setelah last FU → skip (sudah di-handle bot)
          const lastCustMsg = await sbGet('conv_messages',
            `?conversation_id=eq.${conv.id}&role=eq.customer&order=created_at.desc&limit=1`
          ).catch(() => []);
          if (lastCustMsg[0]?.created_at && new Date(lastCustMsg[0].created_at) > new Date(lastFuAt)) {
            // Customer sudah bales → tandai resolved
            await sbPatch('conversations', `?id=eq.${conv.id}`, {
              state: { ...s, delivery_issue_resolved: true },
            }).catch(() => {});
            console.log(`[fu-bermasalah] Conv ${conv.id}: customer sudah bales, resolved`);
            continue;
          }

          // Ambil data customer
          const custs = await sbGet('customers', `?id=eq.${conv.customer_id}&select=id,wa_number,nama,reply_jid&limit=1`).catch(() => []);
          const cust = custs[0];
          if (!cust?.wa_number) continue;

          const waSession = await getWaSession(conv.user_id, conv.product_id);
          const jid = cust.reply_jid || cust.wa_number;
          const namaKak = (cust.nama || '').split(' ')[0] || 'Kak';
          const resi = s.delivery_issue_resi || '';
          const stage = fuCount + 1;

          // Template FU bermasalah per stage
          const fuTemplates = {
            1: `Halo ${namaKak ? 'Kak '+namaKak : 'Kak'} 🙏\n\nKemarin kami info soal kendala pengiriman paket kakak. Boleh dicek kak:\n\n1️⃣ Alamat sudah lengkap & benar?\n2️⃣ Nomor HP aktif bisa dihubungi kurir?\n3️⃣ Ada orang di rumah saat jam pengiriman?\n\nMohon infonya ya kak biar kami bisa bantu koordinasi 😊`,
            2: `${namaKak ? 'Kak '+namaKak : 'Kak'}, paket kakak masih belum berhasil dikirim nih 😟\n\nKalau ada kendala di alamat atau kurir belum hubungi, kabari kami ya kak. Kami bantu follow up ke pihak ekspedisi 🙏\n\nResi: ${resi}`,
            3: `${namaKak ? 'Kak '+namaKak : 'Kak'}, ini reminder terakhir dari kami soal paket yang belum sampai 🙏\n\nKalau memang ada masalah, silakan balas chat ini ya kak. Kami siap bantu.\n\nResi: ${resi}`,
          };
          const pesan = fuTemplates[stage];
          if (!pesan) continue;

          // Kirim + simpan ke conv_messages
          queueWA(waSession, jid, pesan, null, null, conv.id);
          await sbPost('conv_messages', { conversation_id: conv.id, role: 'ai', isi: `[FU Bermasalah ${stage}/3] ${pesan}` });

          // Update state
          await sbPatch('conversations', `?id=eq.${conv.id}`, {
            state: { ...s, delivery_issue_fu_count: stage, delivery_issue_fu_last: now.toISOString() },
            last_msg_at: now.toISOString(),
          }).catch(() => {});

          totalSent++;
          details.push({ type: 'fu_bermasalah', stage, conv: conv.id, customer: cust.nama });
          console.log(`[fu-bermasalah] FU ${stage}/3 → ${cust.nama || cust.wa_number} (resi: ${resi})`);
        }
      } catch (e) {
        console.error('[fu-bermasalah] Error:', e.message);
      }
    }

    // ═══════════════════════════════════════════════════
    //  5. FU Repeat Order (MATI default — REPEAT_FU_ENABLED=true untuk nyalain)
    // ═══════════════════════════════════════════════════
    if (isRepeatFUEnabled() && !isTimeUp()) {
      try {
        const r = await jalankanRepeatFU({ now, jamWIB, todayWIB, activeProductIds, isTimeUp });
        totalSent += r.terkirim;
        if (r.terkirim) details.push({ type: 'fu_repeat', sent: r.terkirim });
      } catch (e) {
        console.error('[fu-repeat] Error:', e.message);
      }
    }

    // ═══════════════════════════════════════════════════
    //  FLUSH semua WA messages ke VPS
    // ═══════════════════════════════════════════════════
    const flushResult = await flushQueueToVPS();

    console.log(`[followup] Done: ${totalSent} sent, ${totalSkipped} skipped`);
    return res.status(200).json({
      ok: true, sent: totalSent, skipped: totalSkipped,
      flush: flushResult, details,
    });

  } catch(err) {
    await flushQueueToVPS().catch(() => {});
    console.error('[followup] Error:', err.message);
    return res.status(200).json({
      ok: true, sent: totalSent, skipped: totalSkipped, error: err.message,
    });
  }
};
