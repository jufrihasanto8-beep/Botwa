/**
 * Cron: Tracking resi harian via Mengantar API
 * Schedule: 0 8 * * * (tiap pagi 08:00 WIB = 01:00 UTC)
 * Baca dari orders_new (status=dikirim, no_resi ada)
 */

const SUPABASE_URL         = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_KEY;
const MENGANTAR_KEY        = process.env.MENGANTAR_KEY;
const BAILEYS_URL          = process.env.BAILEYS_URL;
const WEBHOOK_SECRET       = process.env.WEBHOOK_SECRET;
const ANTHROPIC_KEY        = process.env.ANTHROPIC_KEY;

const sbH = () => ({
  'Content-Type': 'application/json',
  'apikey': SUPABASE_SERVICE_KEY,
  'Authorization': `Bearer ${SUPABASE_SERVICE_KEY}`,
});

async function sbGet(table, query = '') {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}${query}`, { headers: sbH() });
  if (!res.ok) throw new Error(`sbGet ${table}: ${await res.text()}`);
  return res.json();
}
async function sbPatch(table, query, body) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}${query}`, {
    method: 'PATCH',
    headers: { ...sbH(), 'Prefer': 'return=representation' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`sbPatch ${table}: ${await res.text()}`);
  return res.json();
}
async function sbPost(table, body) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}`, {
    method: 'POST',
    headers: { ...sbH(), 'Prefer': 'return=representation' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`sbPost ${table}: ${await res.text()}`);
  return res.json();
}

/* ── Batas waktu function + kerja di belakang (Vercel) ───────
 * waitUntil: function tetap jalan setelah response dikirim ke dashboard,
 * sampai batas maxDuration (vercel.json). getDeadline: kapan batas itu habis.
 * Kalau package/konteks Vercel nggak ada (mis. dijalankan lokal), fallback aman.
 */
let vercelFns = {};
try { vercelFns = require('@vercel/functions'); } catch (_) { /* opsional */ }

function adaKonteksVercel() {
  try { return typeof globalThis[Symbol.for('@vercel/request-context')]?.get?.()?.waitUntil === 'function'; }
  catch (_) { return false; }
}

// Jalankan promise setelah response terkirim (waitUntil), tanpa pernah melempar error.
function jalankanDiBelakang(promise) {
  const p = promise.catch(e => console.error('[background] error:', e.message));
  try {
    if (typeof vercelFns.waitUntil === 'function') return vercelFns.waitUntil(p);
    globalThis[Symbol.for('@vercel/request-context')]?.get?.()?.waitUntil?.(p);
  } catch (e) { console.error('[background] waitUntil error:', e.message); }
}

// Kapan function ini bakal diputus Vercel (ms epoch). Tanpa info, anggap 60 detik (paling aman).
function batasWaktu(mulai) {
  try {
    const d = vercelFns.getDeadline?.();
    if (d && !isNaN(d.getTime())) return d.getTime();
  } catch (_) {}
  return mulai + 60 * 1000;
}

/* ── Normalisasi nama kurir ke format Mengantar ─────────── */
function normalizeKurir(eks) {
  const e = (eks || '').toUpperCase();
  if (e.includes('JNE'))                              return 'JNE';
  if (e.includes('JNT') || e.includes('J&T'))         return 'JT';
  if (e.includes('SICEPAT') || e.includes('SI CEPAT')) return 'SICEPAT';
  if (e.includes('SAP'))                              return 'SAP';
  if (e.includes('LION'))                             return 'LION';
  if (e.includes('NINJA'))                            return 'NINJA';
  if (e.includes('ANTERAJA'))                         return 'ANTERAJA';
  if (e.includes('IDX') || e.includes('IDEXPRESS'))   return 'IDEXPRESS';
  if (e.includes('POS'))                              return 'POS';
  return e;
}

/* ── Cek resi via Mengantar public API (tanpa key) ───────── */
async function fetchMengantar(resi, courier) {
  const url = courier
    ? `https://app.mengantar.com/api/order/getPublic?tracking_number=${encodeURIComponent(resi)}&courier=${encodeURIComponent(courier)}`
    : `https://app.mengantar.com/api/order/getPublic?tracking_number=${encodeURIComponent(resi)}`;
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36',
      'Accept': 'application/json',
      'Referer': 'https://www.mengantar.com/',
      'Origin': 'https://www.mengantar.com',
    },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) return null;
  const json = await res.json();
  return json?.data || json || null;
}

/* ── Proses data Mengantar yang sudah di-fetch → extract event ── */
function processTrackingData(d, courier) {
  if (!d) return null;

  const history    = Array.isArray(d.history) ? d.history : (Array.isArray(d.connote_history) ? d.connote_history : []);
  const statusCat  = (d.statusCategory || d.status || d.connote_state || '').toUpperCase();
  const destCity   = (d.RECEIVER_CITY || d.destination_city || '').toUpperCase();

  if (!statusCat) return null;

  const lastHistory = [...history].reverse().find(h => h.desc || h.content || h.description);
  const deskripsi   = (lastHistory?.desc || lastHistory?.content || lastHistory?.description || '').trim();
  const lokasi      = (lastHistory?.location || lastHistory?.city || lastHistory?.city_name || '').trim();
  const lastCode    = (lastHistory?.code || '').toUpperCase();
  const lastStatusCode = lastHistory?.status_code ? Number(lastHistory.status_code) : null;
  const descUp      = deskripsi.toUpperCase();
  const lokasiFromDesc = lokasi || (deskripsi.match(/(?:DI|AT|HUB|KOTA)\s+([A-Z\s]+?)(?:\s*[-,]|$)/i)?.[1] || '').trim();

  let eventType = 'update';

  if (courier === 'JT') {
    if (lastStatusCode === 200 || statusCat === 'PAKET TELAH DITERIMA') {
      eventType = 'delivered';
    } else if (lastStatusCode === 401 || statusCat.includes('DIRETUR') || statusCat.includes('AKAN DIRETUR')) {
      eventType = 'retur';
    } else if (lastStatusCode === 152) {
      eventType = 'bermasalah';
    } else if (statusCat.includes('AKAN DIKIRIM KE ALAMAT PENERIMA')) {
      eventType = 'out_for_delivery';
    }
  } else {
    if (statusCat === 'DELIVERED' || statusCat === 'POD') {
      eventType = 'delivered';
    } else if (statusCat.includes('RETUR') || statusCat.includes('RETURN')) {
      eventType = 'retur';
    } else if (['DEX','UNDELIVERED','FAILED','UNDELL'].some(s => statusCat.includes(s))) {
      eventType = 'bermasalah';
    } else {
      const OTW_PATTERN = /WITH DELIVERY COURIER|OUT FOR DELIVERY|DIBAWA KURIR|ANTAR KE TUJUAN|ON DELIVERY|DRIVER PICKUP|SEDANG DIKIRIM|DALAM PENGIRIMAN/;
      const TIBA_PATTERN = /RECEIVED AT|ARRIVED AT|MASUK HUB|TIBA DI|INBOUND|RECEIVED AT WAREHOUSE/;

      const isOTW = OTW_PATTERN.test(descUp) || OTW_PATTERN.test(statusCat) || lastCode === 'IP3';

      const lokasiUp  = (lokasiFromDesc || lokasi).toUpperCase();
      const isDestLoc = destCity && lokasiUp && (
        destCity.split(',').some(c => lokasiUp.includes(c.trim())) ||
        lokasiUp.split(',').some(c => destCity.includes(c.trim()))
      );
      const isTibaKota = (
        (TIBA_PATTERN.test(descUp) || TIBA_PATTERN.test(statusCat)) && isDestLoc
      ) || /IP[12]/.test(lastCode);

      if (isOTW)           eventType = 'out_for_delivery';
      else if (isTibaKota) eventType = 'tiba_kota';
      else {
        // Status transit umum → dikirim (agar tracking_events terisi)
        const TRANSIT_PATTERN = /ON PROCESS|CARGO|TRANSIT|CRROTW|CRRNFD|SHPSCD|BKD|STI|PICKUP|MANIFESTED|SHIPMENT|PROCESSED|SORTING|RECEIVED/;
        if (TRANSIT_PATTERN.test(statusCat) || TRANSIT_PATTERN.test(descUp)) {
          eventType = 'dikirim';
        }
      }
    }
  }

  return { statusCat, eventType, lokasi, deskripsi, raw: d };
}

/* ── Fetch + proses resi (untuk cron & check-all) ── */
async function cekResi(resi, ekspedisi) {
  if (!resi) return null;
  const courier = normalizeKurir(ekspedisi);
  try {
    let d = await fetchMengantar(resi, courier);
    if (!d || !(d.statusCategory || d.status || d.connote_state)) {
      console.log(`[tracking] Retry auto-detect tanpa kurir: ${resi}`);
      d = await fetchMengantar(resi, null);
    }
    return processTrackingData(d, courier);
  } catch (e) {
    console.error(`[tracking] cekResi error (${resi}):`, e.message);
    return null;
  }
}

/* ── Helper: ambil wa_session_id dari produk ─────────────── */
async function getWaSession(userId, productId) {
  if (productId) {
    const rows = await sbGet(`products?id=eq.${productId}&select=wa_session_id&limit=1`).catch(() => []);
    if (rows[0]?.wa_session_id) return rows[0].wa_session_id;
  }
  const rows = await sbGet(`products?user_id=eq.${userId}&aktif=eq.true&order=created_at.asc&select=wa_session_id&limit=1`).catch(() => []);
  return rows[0]?.wa_session_id || userId;
}

/* ── Kirim notif WA via Baileys ──────────────────────────── */
async function kirimNotif(sessionId, waNumber, pesan) {
  if (!BAILEYS_URL || !waNumber) return;
  try {
    await fetch(`${BAILEYS_URL}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(25000),
      body: JSON.stringify({
        secret: WEBHOOK_SECRET,
        session_id: sessionId,
        wa_number: waNumber,
        message: pesan,
        is_outbound: true,
      }),
    });
  } catch (e) {
    console.error('[tracking] kirimNotif error:', e.message);
  }
}

function trackingUrl(kurir, resi) {
  return `https://csadsy.vercel.app/lacak.html?r=${encodeURIComponent(resi)}`;
}

/* ── Template pesan per event ────────────────────────────── */
const PESAN_TEMPLATE = {
  tiba_kota: (nama, resi, kurir, lokasi, isCOD, urlLacak) =>
    `${nama ? 'Kak ' + nama : 'Kak'}, paket udah sampai di kota tujuan nih 📦${isCOD ? '\n\nMohon siapkan uang COD-nya ya kak, sebentar lagi kurir datang!' : ''}\n\nResi: ${resi}${lokasi ? `\nLokasi: ${lokasi}` : ''}\nCek tracking: ${urlLacak}`,

  out_for_delivery: (nama, resi, kurir, lokasi, isCOD, urlLacak) =>
    `${nama ? 'Kak ' + nama : 'Kak'}, kurir lagi otw ke rumah kak hari ini! 🚚${isCOD ? '\n\n⚠️ Siapkan uang COD-nya ya kak!' : ''}\n\nResi: ${resi}`,

  delivered: (nama, resi, kurir, lokasi, isCOD, urlLacak) =>
    `${nama ? 'Kak ' + nama : 'Kak'}, paket sudah sampai dan diterima nih! 🎉\n\nSemoga produknya langsung bisa dipakai dan manfaatnya terasa ya kak 🙏 Kalau ada pertanyaan, kami siap bantu!`,

  bermasalah: (nama, resi, kurir, lokasi, isCOD, urlLacak) =>
    `${nama ? 'Kak ' + nama : 'Kak'}, ada kendala pengiriman paket kakak nih 😟\n\nKurir tidak berhasil mengantar. Mohon pastikan alamat dan nomor HP aktif ya kak.\n\nResi: ${resi}`,

  retur: (nama, resi, kurir, lokasi, isCOD, urlLacak) =>
    `${nama ? 'Kak ' + nama : 'Kak'}, kami mau kasih tau sesuatu nih 😢\n\nParaket kakak ternyata diretur (dikembalikan) ke kami. Biasanya ini terjadi karena kurir sudah beberapa kali coba antar tapi tidak ada yang terima, atau alamatnya kurang lengkap.\n\nTenang kak, kami bakal bantu cariin solusinya ya. Boleh kami hubungi kak untuk koordinasi pengiriman ulangnya? 🙏`,
};

/* ── Generate pesan via AI (dengan fallback ke template) ─── */
async function buildPesan({ namaKak, resi, ekspedisi, eventType, deskripsi, lokasi, isCOD, urlLacak, userTpl }) {
  // Pakai template custom dari user kalau ada
  const tplKeyMap = {
    tiba_kota: 'template_tiba_kota',
    out_for_delivery: 'template_out_for_delivery',
    delivered: 'template_delivered',
    bermasalah: 'template_bermasalah',
    retur: 'template_retur',
  };
  const customTpl = userTpl?.[tplKeyMap[eventType]];
  if (customTpl) {
    let pesan = customTpl
      .replace(/{nama}/g, namaKak || '')
      .replace(/{resi}/g, resi || '')
      .replace(/{kurir}/g, ekspedisi || '')
      .replace(/{link}/g, urlLacak || '');
    if (eventType === 'tiba_kota' && isCOD) {
      pesan += '\n\n⚠️ Siapkan uang COD-nya ya kak!';
    }
    return pesan;
  }

  const tmpl = PESAN_TEMPLATE[eventType];
  const fallback = tmpl ? tmpl(namaKak, resi, ekspedisi, lokasi, isCOD, urlLacak) : null;

  if (!ANTHROPIC_KEY || eventType === 'retur' || eventType === 'bermasalah') return fallback;

  const konteksMap = {
    tiba_kota:        `Paket baru SAMPAI DI KOTA TUJUAN customer.${isCOD ? ' Ini order COD, customer perlu siapkan uang.' : ''} Lokasi sekarang: ${lokasi || 'kota tujuan'}.`,
    out_for_delivery: `Paket SEDANG DIANTAR kurir hari ini ke alamat customer.${isCOD ? ' Ini order COD, ingatkan siapkan uang.' : ''}`,
    delivered:        `Paket SUDAH SAMPAI dan diterima customer. Tanyakan kondisi/manfaat produk.`,
  };

  const konteks = konteksMap[eventType] || `Status terbaru: "${deskripsi}".`;

  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_KEY, 'anthropic-version': '2023-06-01' },
      signal: AbortSignal.timeout(12000),
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 200,
        messages: [{ role: 'user', content:
          `Kamu CS toko herbal yang hangat. Kirim notif WhatsApp ke customer soal status paket.

Customer: ${namaKak ? 'kak ' + namaKak : 'kak'}
Kurir: ${ekspedisi || 'ekspedisi'}
Resi: ${resi}
Situasi: ${konteks}
${eventType !== 'delivered' ? `Link tracking: ${urlLacak}` : ''}

Ketentuan:
- 2-3 kalimat, natural, seperti teman — bukan CS formal
- ${eventType === 'tiba_kota' || eventType === 'out_for_delivery' ? 'Sertakan link tracking' : 'Tanyakan kondisi/manfaat produknya'}
- 1-2 emoji saja
- JANGAN markdown (*, _, dll)

Tulis pesannya langsung.` }],
      }),
    });
    const d = await r.json();
    return d.content?.[0]?.text?.trim() || fallback;
  } catch (e) {
    console.error('[tracking] AI msg error:', e.message);
    return fallback;
  }
}

/* ── Normalisasi kurir untuk CREATE ORDER Mengantar ─────────── */
function kurirCreate(eks) {
  const e = (eks || '').toUpperCase();
  if (e.includes('JNE'))                               return 'JNE';
  if (e.includes('JNT') || e.includes('J&T'))          return 'JT';
  if (e.includes('SICEPAT') || e.includes('SI CEPAT')) return 'SiCepat';
  if (e.includes('SAP'))                               return 'Sap';
  if (e.includes('LION'))                              return 'lion';
  if (e.includes('NINJA'))                             return 'Ninja';
  if (e.includes('ANTERAJA'))                          return 'anteraja';
  if (e.includes('IDX') || e.includes('IDEXPRESS'))    return 'iDexpress';
  return eks;
}

/* ── Helper: extract field dari Mengantar area ──────────────── */
const normStr = s => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const aSubdistrict = a => a.SUBDISTRICT_NAME || a.subdistrict || '';
const aDistrict    = a => a.DISTRICT_NAME    || a.district    || '';
const aCity        = a => a.CITY_NAME        || a.city        || a.regency || '';
const aProvince    = a => a.PROVINCE_NAME    || a.province    || '';
const aZip         = a => a.ZIP_CODE         || a.posCode     || '';

/* ── Lookup destination dari Mengantar (smart scoring) ──────── */
// Autofill Mengantar tidak kenal awalan "Kabupaten"/"Kota Administrasi", jadi dibuang dulu
const kotaPolos = s => (s || '').trim().replace(/^(kabupaten|kab\.?|kota\s+administrasi|kota\s+adm\.?|kota)\s+/i, '').trim();
const mirip = (a, b) => { const x = normStr(a), y = normStr(b); return !!x && !!y && (x === y || x.includes(y) || y.includes(x)); };

async function lookupDest(alamat) {
  const { kelurahan, kecamatan, kabupaten, provinsi } = alamat || {};
  if (!kecamatan) return null;
  const kota = kotaPolos(kabupaten);
  // Area wajib di kota yang sama + kecamatan/kelurahan cocok. Kalau tidak ada, null → CS pilih manual.
  const layak = a => (!kota || mirip(aCity(a), kota)) && (mirip(aDistrict(a), kecamatan) || (kelurahan && mirip(aSubdistrict(a), kelurahan)));
  const pasti = a => layak(a) && kelurahan && normStr(aSubdistrict(a)) === normStr(kelurahan);
  const queries = [...new Set([
    [kelurahan, kecamatan].filter(Boolean).join(', '),
    kelurahan && kota ? `${kelurahan}, ${kota}` : '',
    [kecamatan, kota].filter(Boolean).join(', '),
    kecamatan,
  ].filter(Boolean))];
  const headers = {
    'User-Agent': 'Mozilla/5.0',
    'Accept': 'application/json',
    'Referer': 'https://www.mengantar.com/',
    'Origin': 'https://www.mengantar.com',
  };

  // Kumpulkan semua hasil dari semua query (dedup by _id)
  const seenIds = new Set();
  const allAreas = [];
  for (const q of queries) {
    try {
      const r = await fetch(`https://app.mengantar.com/api/address/autofill?keyword=${encodeURIComponent(q)}`, { headers, signal: AbortSignal.timeout(8000) });
      const json = await r.json();
      const results = json.data || json;
      if (Array.isArray(results)) {
        for (const a of results) {
          const id = a._id || a.id;
          if (id && !seenIds.has(id)) { seenIds.add(id); allAreas.push(a); }
        }
      }
    } catch(e) { /* coba query berikutnya */ }
    if (allAreas.some(pasti)) break; // kelurahan + kota sudah pasti, tidak perlu query lain
  }
  const calon = allAreas.filter(layak);
  if (!calon.length) {
    console.warn(`[lookupDest] Area tidak cocok untuk "${[kelurahan, kecamatan, kabupaten].filter(Boolean).join(', ')}" (${allAreas.length} hasil beda kota/kecamatan)`);
    return null;
  }

  // Scoring — match field by field
  let best = calon[0], bestScore = -1;
  for (const a of calon) {
    let score = 0;
    if (kelurahan) {
      if (normStr(aSubdistrict(a)) === normStr(kelurahan)) score += 50;
      else if (aSubdistrict(a).toLowerCase().includes(kelurahan.toLowerCase())) score += 25;
    }
    if (kecamatan) {
      if (normStr(aDistrict(a)) === normStr(kecamatan)) score += 30;
      else if (aDistrict(a).toLowerCase().includes(kecamatan.toLowerCase())) score += 15;
    }
    if (kota) {
      if (normStr(aCity(a)) === normStr(kota)) score += 20;
      else score += 10;
    }
    if (provinsi) {
      if (normStr(aProvince(a)) === normStr(provinsi)) score += 10;
    }
    if (score > bestScore) { bestScore = score; best = a; }
  }

  return {
    id:         best._id || best.id,
    kelurahan:  aSubdistrict(best),
    kecamatan:  aDistrict(best),
    kabupaten:  aCity(best),
    provinsi:   aProvince(best),
    kodepos:    aZip(best),
    score:      bestScore,
    label:      [aProvince(best), aCity(best), aDistrict(best), aSubdistrict(best), aZip(best)].filter(Boolean).join(', '),
  };
}

// Backward-compat wrapper — returns just ID
async function lookupDestId(alamat) {
  const dest = await lookupDest(alamat);
  return dest?.id || null;
}

/* ── Fetch/create time slot untuk pickup hari ini ────────────── */
async function getTimeSlot(mngKey, originId) {
  try {
    // Hitung waktu WIB sekarang + 2 jam (aman dari batas 90 menit)
    const nowWIB = new Date(Date.now() + 7 * 3600 * 1000);
    const minPickupWIB = new Date(nowWIB.getTime() + 2 * 3600 * 1000);
    const dateStr = nowWIB.toISOString().slice(0, 10);

    // Tentukan jam pickup: minimal 2 jam dari sekarang, bulatkan ke atas ke jam penuh
    let pickupHour = minPickupWIB.getUTCHours();
    if (minPickupWIB.getUTCMinutes() > 0) pickupHour += 1; // 13:59 → 14:00 bukan 13:00
    if (pickupHour < 10) pickupHour = 10;
    if (pickupHour > 20) pickupHour = 20;
    const pickupTime = String(pickupHour).padStart(2, '0') + ':00';

    // 1. Cek time slots yang sudah ada
    const r = await fetch(`https://app.mengantar.com/api/public/${mngKey}/time`, {
      headers: { 'Accept': 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
    const json = await r.json();
    const times = json.data || json;

    if (Array.isArray(times) && times.length) {
      // Cari slot yang waktunya >= pickupTime (masih valid)
      const valid = times.filter(t => {
        const slotTime = (t.time || '').slice(0, 5);
        return slotTime >= pickupTime;
      });
      if (valid.length) {
        const picked = valid[0]; // slot paling awal yang masih valid
        console.log('[getTimeSlot] pakai slot existing:', picked.time, picked._id || picked.id);
        return picked._id || picked.id;
      }
      // Semua slot sudah lewat — buat baru
    }

    // 2. Buat slot baru
    console.log(`[getTimeSlot] bikin slot baru jam ${pickupTime}...`);

    const cr = await fetch(`https://app.mengantar.com/api/public/${mngKey}/time`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        time: pickupTime,
        date: dateStr,
        address_id: originId,
      }),
    });
    const crJson = await cr.json();

    if (crJson.success && crJson.data?._id) {
      console.log('[getTimeSlot] slot baru dibuat:', pickupTime, crJson.data._id);
      return crJson.data._id;
    }

    console.error('[getTimeSlot] Gagal bikin slot:', JSON.stringify(crJson));
    return null;
  } catch(e) {
    console.error('[getTimeSlot] Error:', e.message);
    return null;
  }
}

/* ── SKOR DUPLIKAT ───────────────────────────────────────────
 * Skor dihitung di Supabase (sql/2026-12-11-skor-duplikat.sql, diperbarui di
 * sql/2026-12-17-skor-duplikat-v2.sql dan -v3-lintas-user.sql; fungsi botwa_dup_check).
 * Pembanding: order 7 hari terakhir dari semua user CS di perusahaan yang sama.
 * Nama + kodepos + produk sama dalam 24 jam, atau nomor WA + produk sama dalam 24 jam → ≥ 80.
 * >= 80 → resi ditahan sampai CS centang manual di popup preview.
 * >= 60 → cuma label peringatan.
 * Kalau fungsi belum ada (SQL belum dijalankan) → dianggap aman, booking jalan seperti biasa.
 */
const DUP_HOLD = 80;
const DUP_FLAG = 60;
const BULAN_ID = ['Jan','Feb','Mar','Apr','Mei','Jun','Jul','Agu','Sep','Okt','Nov','Des'];

async function dupCheck(orderIds) {
  if (!orderIds?.length) return {};
  try {
    const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/botwa_dup_check`, {
      method: 'POST',
      headers: sbH(),
      body: JSON.stringify({ p_order_ids: orderIds }),
    });
    if (!r.ok) throw new Error(await r.text());
    const rows = await r.json();
    const map = {};
    for (const d of rows || []) {
      const score = d.score || 0;
      let tanggal = '';
      if (d.match_created_at) {
        const t = new Date(new Date(d.match_created_at).getTime() + 7 * 3600 * 1000); // WIB
        tanggal = `${t.getUTCDate()} ${BULAN_ID[t.getUTCMonth()]}`;
      }
      map[d.order_id] = {
        score,
        hold:        score >= DUP_HOLD && !d.override_at,
        flag:        score >= DUP_FLAG,
        note:        score >= DUP_FLAG ? (d.note || '') : '',
        matchId:     score >= DUP_FLAG ? d.match_id : null,
        matchNama:   d.match_nama || '',
        matchTanggal: tanggal,
        matchResi:   d.match_resi || '',
        matchConvId: d.match_conv_id || null,
        matchCs:     d.match_cs || '',   // diisi kalau order pembanding dari user CS lain
        convId:      d.conv_id || null,
        overrideAt:  d.override_at || null,
      };
    }
    return map;
  } catch (e) {
    console.warn('[dupCheck] skip (fungsi belum siap?):', e.message);
    return {};
  }
}

/* ── PREVIEW: lookup area Mengantar untuk verifikasi ────────── */
async function handlePreviewMengantar(req, res) {
  const { order_ids, user_id } = req.body || {};
  if (!order_ids?.length || !user_id) return res.status(400).json({ error: 'order_ids dan user_id wajib' });

  try {
    const orders = await sbGet('orders_new',
      `?id=in.(${order_ids.join(',')})&user_id=eq.${user_id}&select=id,customer_id,product_id,alamat,ekspedisi,metode,qty,harga,total`
    );
    if (!orders.length) return res.status(404).json({ error: 'Order tidak ditemukan' });

    const custIds = [...new Set(orders.map(o => o.customer_id))];
    const prodIds = [...new Set(orders.map(o => o.product_id).filter(Boolean))];
    const [customers, products] = await Promise.all([
      sbGet('customers', `?id=in.(${custIds.join(',')})&select=id,nama,wa_number`),
      prodIds.length ? sbGet('products', `?id=in.(${prodIds.join(',')})&select=id,nama,sku`) : Promise.resolve([]),
    ]);
    const custMap = Object.fromEntries(customers.map(c => [c.id, c]));
    const prodMap = Object.fromEntries(products.map(p => [p.id, p]));

    const dupMap = await dupCheck(orders.map(o => o.id));

    // Lookup area untuk setiap order
    const previews = [];
    for (const o of orders) {
      const al = o.alamat || {};
      const cu = custMap[o.customer_id] || {};
      const prod = prodMap[o.product_id] || {};

      // Cek apakah sudah ada cached dest_id
      let dest = null;
      if (al.mengantar_dest_id) {
        dest = { id: al.mengantar_dest_id, label: al.mengantar_dest_label || '(tersimpan)', score: 999 };
      } else {
        dest = await lookupDest(al);
      }

      previews.push({
        orderId:    o.id,
        nama:       cu.nama || '-',
        produk:     prod.nama || '-',
        kurir:      o.ekspedisi || '-',
        metode:     o.metode || 'cod',
        alamatOrder: {
          jalan:     al.jalan || '',
          kelurahan: al.kelurahan || '',
          kecamatan: al.kecamatan || '',
          kabupaten: al.kabupaten || '',
          provinsi:  al.provinsi || '',
          kodepos:   al.kodepos || '',
        },
        match: dest ? {
          id:        dest.id,
          label:     dest.label || '',
          kelurahan: dest.kelurahan || '',
          kecamatan: dest.kecamatan || '',
          kabupaten: dest.kabupaten || '',
          provinsi:  dest.provinsi || '',
          kodepos:   dest.kodepos || '',
          score:     dest.score ?? 0,
        } : null,
        dup: dupMap[o.id]?.flag ? dupMap[o.id] : null,
      });
    }

    // Order yang kemungkinan dobel ditaruh paling atas
    previews.sort((a, b) => (b.dup?.score || 0) - (a.dup?.score || 0));

    return res.status(200).json({ ok: true, previews });
  } catch(e) {
    console.error('[previewMengantar] Error:', e.message);
    return res.status(500).json({ error: e.message });
  }
}

/* ── CREATE ORDER ke Mengantar ───────────────────────────────── */
/* ── WA resi setelah order masuk Mengantar ──────────────────── */
// Domain buat oper sisa WA resi. Production pakai domain utama (tanpa proteksi login Vercel).
function hostDari(req) {
  if (process.env.VERCEL_ENV === 'production') return 'csadsy.vercel.app';
  return req.headers?.['x-forwarded-host'] || req.headers?.host || 'csadsy.vercel.app';
}

// items: [{ orderId, cnote_no, kurir }] → daftar pesan siap kirim
function siapkanNotifResi(items, { orders, custMap, prodMap, tmplResi, user_id }) {
  const list = [];
  for (const r of items) {
    const order = orders.find(o => o.id === r.orderId);
    if (!order) continue;
    const cu   = custMap[order.customer_id];
    const prod = prodMap[order.product_id];
    if (!cu?.wa_number) {
      console.log(`[resi-notif] Skip order ${r.orderId}: customer wa_number kosong`);
      continue;
    }

    const jid       = cu.reply_jid || cu.wa_number;
    const namaKak   = cu.nama ? cu.nama.split(' ')[0] : 'Kak';
    const prodNama  = prod?.nama || 'pesanan';
    const waSession = prod?.wa_session_id || user_id;
    const linkLacak = trackingUrl(r.kurir, r.cnote_no);

    let pesan;
    if (tmplResi) {
      pesan = tmplResi
        .replace(/\{nama\}/gi, namaKak)
        .replace(/\{produk\}/gi, prodNama)
        .replace(/\{resi\}/gi, r.cnote_no)
        .replace(/\{kurir\}/gi, r.kurir || '')
        .replace(/\{link\}/gi, linkLacak);
      // Kalau template tidak pakai {link}, tambahin link lacak otomatis di akhir
      if (!tmplResi.includes('{link}') && !tmplResi.includes('{Link}')) {
        pesan += `\n\nLacak pengiriman:\n${linkLacak}`;
      }
    } else {
      pesan = `Halo Kak ${namaKak} 👋\n\nPesanan *${prodNama}* kakak sudah kami proses dan dikirim ya kak!\n\n🚚 Ekspedisi: *${r.kurir || '-'}*\n📦 No. Resi: *${r.cnote_no}*\n\nKakak bisa lacak pengiriman di sini:\n${linkLacak}\n\nTerima kasih sudah order, semoga paketnya cepat sampai 🙏`;
    }

    // Tambahin info spin wheel kalau produk punya spin aktif
    if (prod?.spin_aktif) {
      const prizes = (prod.spin_prizes || []).map(p => p.name || p.label).filter(Boolean);
      const hadiahList = prizes.length ? prizes.join(', ') : 'hadiah menarik';
      pesan += `\n\n🎁 *GRATIS HADIAH SPESIAL!*\nKakak dapat hadiah GRATIS tanpa diundi seperti *${hadiahList}*!\n\nCaranya gampang, buka link lacak di atas setelah paket diterima ya kak 😊`;
    }

    list.push({ orderId: r.orderId, cnote_no: r.cnote_no, kurir: r.kurir, conversation_id: order.conversation_id || null,
      wa_number: cu.wa_number, jid, waSession, pesan });
  }
  return list;
}

// Kirim satu per satu (jeda manusiawi tetap dari Baileys). Kalau waktu function
// mau habis, sisanya dioper ke panggilan baru (action send-resi-notif).
const SISA_MIN_PER_WA = 30 * 1000; // timeout kirim 25 detik + simpan log
const MAX_HOP_NOTIF   = 10;
async function kirimNotifResi(list, { batas, user_id, host, hop = 0 }) {
  for (let i = 0; i < list.length; i++) {
    if (Date.now() > batas - SISA_MIN_PER_WA) {
      await operSisaNotif(list.slice(i), { user_id, host, hop });
      return;
    }
    const n = list[i];
    try {
      const waResp = await fetch(`${BAILEYS_URL}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          secret: WEBHOOK_SECRET,
          session_id: n.waSession,
          wa_number: n.jid,
          message: n.pesan,
          is_outbound: true,
        }),
        signal: AbortSignal.timeout(25000),
      });
      if (!waResp.ok) {
        const errText = await waResp.text().catch(() => '');
        console.error(`[resi-notif] Baileys error ${waResp.status} untuk ${n.wa_number}: ${errText}`);
        continue;
      }
      console.log(`[resi-notif] Resi ${n.cnote_no} dikirim ke ${n.wa_number} via session ${n.waSession}`);

      // Simpan ke conv_messages kalau ada conversation
      if (n.conversation_id) {
        await sbPost('conv_messages', {
          conversation_id: n.conversation_id,
          role: 'ai',
          isi: n.pesan,
        }).catch(() => {});
      }
    } catch (e) {
      console.error(`[resi-notif] Gagal kirim ke ${n.wa_number}:`, e.message);
    }
  }
}

async function operSisaNotif(sisa, { user_id, host, hop }) {
  const daftar = sisa.map(n => `${n.orderId} (${n.cnote_no})`).join(', ');
  if (hop >= MAX_HOP_NOTIF) {
    console.error(`[resi-notif] BELUM TERKIRIM (batas oper tercapai): ${daftar}`);
    return;
  }
  try {
    const r = await fetch(`https://${host}/api/tracking`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'send-resi-notif',
        secret: WEBHOOK_SECRET,
        user_id,
        hop: hop + 1,
        items: sisa.map(n => ({ orderId: n.orderId, cnote_no: n.cnote_no, kurir: n.kurir })),
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    console.log(`[resi-notif] ${sisa.length} WA resi dioper ke panggilan baru (hop ${hop + 1})`);
  } catch (e) {
    console.error(`[resi-notif] BELUM TERKIRIM, gagal oper (${e.message}): ${daftar}`);
  }
}

// Lanjutan kirim WA resi dari panggilan sebelumnya (internal, pakai secret)
async function handleSendResiNotif(req, res) {
  const { secret, user_id, items, hop } = req.body || {};
  if (!WEBHOOK_SECRET || secret !== WEBHOOK_SECRET) return res.status(401).json({ error: 'Unauthorized' });
  if (!user_id || !Array.isArray(items) || !items.length) return res.status(400).json({ error: 'user_id dan items wajib' });

  const mulai = Date.now();
  const batas = batasWaktu(mulai);
  try {
    const ids = [...new Set(items.map(i => i.orderId).filter(Boolean))];
    const orders = await sbGet('orders_new', `?id=in.(${ids.join(',')})&user_id=eq.${user_id}&select=id,customer_id,product_id,conversation_id`);
    const custIds = [...new Set(orders.map(o => o.customer_id).filter(Boolean))];
    const prodIds = [...new Set(orders.map(o => o.product_id).filter(Boolean))];
    const [customers, products, userRows] = await Promise.all([
      custIds.length ? sbGet('customers', `?id=in.(${custIds.join(',')})&select=id,nama,wa_number,reply_jid`) : Promise.resolve([]),
      prodIds.length ? sbGet('products', `?id=in.(${prodIds.join(',')})&select=id,nama,wa_session_id,spin_aktif,spin_prizes`) : Promise.resolve([]),
      sbGet('users', `?id=eq.${user_id}&select=id,template_resi_dikirim&limit=1`),
    ]);
    const custMap = Object.fromEntries(customers.map(c => [c.id, c]));
    const prodMap = Object.fromEntries(products.map(p => [p.id, p]));
    const list = siapkanNotifResi(items, { orders, custMap, prodMap, tmplResi: userRows[0]?.template_resi_dikirim || null, user_id });

    const task = () => kirimNotifResi(list, { batas, user_id, host: hostDari(req), hop: Number(hop) || 0 });
    if (!adaKonteksVercel()) {
      await task();
      return res.status(200).json({ ok: true, total: list.length });
    }
    res.status(202).json({ ok: true, total: list.length });
    jalankanDiBelakang(task());
  } catch (e) {
    console.error('[send-resi-notif] Error:', e.message);
    return res.status(500).json({ error: e.message });
  }
}

async function handleCreateMengantar(req, res) {
  const { order_ids, user_id, dest_overrides, dup_overrides } = req.body || {};
  // dest_overrides = { orderId: destId, ... } — dari preview jika user memilih area berbeda
  // dup_overrides  = [orderId, ...] — order skor dobel tinggi yang sudah dicek & dicentang CS
  if (!order_ids?.length || !user_id) return res.status(400).json({ error: 'order_ids dan user_id wajib' });

  const mulai = Date.now();
  const batas = batasWaktu(mulai);

  try {
    // 1. Fetch orders + customers + products + user
    const orders = await sbGet('orders_new',
      `?id=in.(${order_ids.join(',')})&user_id=eq.${user_id}&select=*`
    );
    if (!orders.length) return res.status(404).json({ error: 'Order tidak ditemukan' });

    const custIds = [...new Set(orders.map(o => o.customer_id))];
    const prodIds = [...new Set(orders.map(o => o.product_id).filter(Boolean))];

    const [customers, products, userRows] = await Promise.all([
      sbGet('customers', `?id=in.(${custIds.join(',')})&select=id,nama,wa_number,reply_jid`),
      prodIds.length ? sbGet('products', `?id=in.(${prodIds.join(',')})&select=id,nama,sku,harga,berat_gram,wa_session_id,harga_bundling,persona_cs_nama,advertiser,admin_nama,spin_aktif,spin_prizes`) : Promise.resolve([]),
      sbGet('users', `?id=eq.${user_id}&select=id,mengantar_key,mengantar_origin_id,template_resi_dikirim&limit=1`),
    ]);

    const custMap = Object.fromEntries(customers.map(c => [c.id, c]));
    const prodMap = Object.fromEntries(products.map(p => [p.id, p]));

    // Pakai key & origin_id per user, fallback ke env global
    const userRow      = userRows[0] || {};
    const mngKey       = userRow.mengantar_key       || MENGANTAR_KEY;
    const mngOriginId  = userRow.mengantar_origin_id || process.env.MENGANTAR_ORIGIN_ID || '5fc63315f8f44b34aa4c44c7';

    if (!mngKey) return res.status(400).json({ error: 'Mengantar API key belum dikonfigurasi. Isi di Settings → Mengantar.' });

    // 2. Fetch/create time slot pickup jam 16:00
    const timeId = await getTimeSlot(mngKey, mngOriginId);
    if (!timeId) return res.status(400).json({ error: 'Gagal membuat jadwal pickup di Mengantar. Cek konfigurasi Mengantar.' });

    const results = [];
    const dupMap = await dupCheck(orders.map(o => o.id));
    const dupOk  = new Set(Array.isArray(dup_overrides) ? dup_overrides : []);

    // 3. Proses tiap order SATU PER SATU ke Mengantar
    // Tidak batch — cegah resi ketuker karena urutan response Mengantar tidak dijamin
    // Sisakan waktu cukup buat 1 order terakhir (cari area bisa sampai ~24 detik)
    // + jawab ke dashboard. Order yang belum sempat diproses TIDAK disentuh sama sekali.
    const SISA_MIN_PER_ORDER = 40 * 1000;
    for (const o of orders) {
      if (Date.now() > batas - SISA_MIN_PER_ORDER) {
        results.push({ orderId: o.id, kurir: o.ekspedisi || '-', success: false, skipped: true, not_processed: true,
          error: 'Belum diproses karena waktu habis. Order ini belum dikirim ke Mengantar, kirim lagi khusus order ini.' });
        continue;
      }
      // Guard: skip order yang sudah punya resi (cegah double resi)
      if (o.mengantar_status === 'sent' && o.no_resi) {
        results.push({ orderId: o.id, kurir: o.ekspedisi || '-', success: false, error: `Sudah terkirim (resi: ${o.no_resi})`, skipped: true });
        continue;
      }
      // Guard: tahan resi order yang kemungkinan dobel, kecuali CS sudah cek & centang
      const dup = dupMap[o.id];
      if (dup?.hold) {
        if (!dupOk.has(o.id)) {
          results.push({ orderId: o.id, kurir: o.ekspedisi || '-', success: false, skipped: true, dup_hold: true,
            error: `Ditahan, ${dup.note || 'kemungkinan dobel'}. Cek dulu, lalu centang manual kalau bukan dobel.` });
          continue;
        }
        await sbPatch('orders_new', `?id=eq.${o.id}`, { dup_override_at: new Date().toISOString() }).catch(() => {});
        console.log(`[createMengantar] Dobel di-override CS: ${o.id} (skor ${dup.score})`);
      }
      const kurir = kurirCreate(o.ekspedisi) || 'JNE';
      const cu   = custMap[o.customer_id] || {};
      const prod = prodMap[o.product_id]  || {};
      const al   = o.alamat || {};
      const isCOD      = (o.metode || '').toLowerCase() === 'cod';
      const qty        = o.qty || 1;
      const hargaTotal  = o.harga || (prod.harga * qty) || 0;
      const hargaSatuan = qty > 1 ? Math.round(hargaTotal / qty) : hargaTotal;
      const totalCOD   = o.total || hargaTotal;
      const totalNilai = hargaTotal;
      const berat      = (prod.berat_gram > 0 ? prod.berat_gram : 1000) / 1000;

      // Lookup dest ID — prioritas: override dari preview → cached → auto lookup
      let destId = dest_overrides?.[o.id] || al.mengantar_dest_id || null;
      if (!destId) {
        destId = await lookupDestId(al);
      }
      // Area tidak ketemu / beda kota → jangan dikirim, biar paket tidak nyasar. CS pilih area manual.
      if (!destId) {
        const errArea = 'Area Mengantar tidak cocok dengan alamat order. Klik "Cari Manual", pilih area yang benar, lalu kirim lagi.';
        await sbPatch('orders_new', `?id=eq.${o.id}`, { mengantar_status: 'failed', mengantar_error: errArea }).catch(() => {});
        results.push({ orderId: o.id, kurir, success: false, error: errArea });
        continue;
      }
      if (destId && destId !== al.mengantar_dest_id) {
        await sbPatch('orders_new', `?id=eq.${o.id}`, {
          alamat: { ...al, mengantar_dest_id: destId }
        }).catch(() => {});
      }

      const alamatStr = destId
        ? [al.jalan, al.kodepos].filter(Boolean).join(', ')
        : [al.jalan, al.kelurahan, al.kecamatan, al.kabupaten, al.provinsi, al.kodepos].filter(Boolean).join(', ');

      let custNameFormatted = cu.nama || '-';
      if (prod.sku) {
        const skuParts = [prod.sku + ' ' + qty];
        const bundling = Array.isArray(prod.harga_bundling) ? prod.harga_bundling : [];
        const matchPaket = bundling.find(b => b.qty === qty);
        if (matchPaket?.bonus_sku) {
          skuParts.push(matchPaket.bonus_sku + ' 1');
        }
        custNameFormatted = (cu.nama || '-') + '|' + skuParts.join('+');
      }
      if (!isCOD) custNameFormatted += '|TF';

      const csNama   = prod.persona_cs_nama || '';
      const advNama  = prod.advertiser      || '';
      const admNama  = prod.admin_nama      || '';

      const item = {
        customerName:           custNameFormatted,
        customerPhone:          (cu.wa_number || '').replace(/^62/, '0'),
        customerAddress:        alamatStr || '-',
        parcelContent:          (() => {
          const parts = ['New', (prod.nama || 'Produk'), qty];
          const bundling = Array.isArray(prod.harga_bundling) ? prod.harga_bundling : [];
          const matchPaket = bundling.find(b => b.qty === qty);
          if (matchPaket?.bonus) parts.push('Bonus', matchPaket.bonus, '1');
          if (csNama) parts.push('CS', csNama);
          return parts.join(' ');
        })(),
        weight:                 berat * qty,
        quantity:               qty,
        dontIncludeSubdistrict: false,
        customProducts: [{
          name:   prod.nama || 'Produk',
          qty:    qty,
          price:  hargaSatuan,
          weight: berat,
        }],
      };

      if (destId)   item.customerAddressDataId = destId;
      if (isCOD)    item.COD        = totalCOD;
      else          item.goodsValue = totalNilai;

      const pengirim = ['CS ' + csNama, advNama ? 'ADV ' + advNama : '', admNama].filter(Boolean).join('/');
      const ongkirAsli   = o.ongkir || 0;
      const ongkirPromo  = o.ongkir_after_promo ?? ongkirAsli;
      const potOngkir    = ongkirAsli - ongkirPromo;
      const feeCod       = o.fee_cod || 0;
      const potAdmin     = 0;
      const hargaProdukTotal = hargaTotal;
      item.deliveryInstruction = `${pengirim}|${ongkirAsli}|${potOngkir}|${feeCod}|${potAdmin}|${hargaProdukTotal}`;

      // Lengkapi orders_new dengan data flat sebelum kirim
      await sbPatch('orders_new', `?id=eq.${o.id}`, {
        customer_nama:    cu.nama || '-',
        customer_phone:   (cu.wa_number || '').replace(/^62/, '0'),
        product_nama:     prod.nama || '-',
        berat_gram:       prod.berat_gram || 0,
        mengantar_status: 'pending',
      }).catch(() => {});

      // 4. POST 1 order ke Mengantar
      try {
        const pickupPayload = {
          address_id: mngOriginId,
          type: 'scheduledPickup',
          volume: 'volumeMobil',
          time_id: timeId,
        };
        console.log(`[createMengantar] ${cu.nama || o.id} kurir=${kurir}`);

        const mResp = await fetch(`https://app.mengantar.com/api/public/${mngKey}/order`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ courier: kurir, pickup: pickupPayload, orders: [item] }),
        });
        const mText = await mResp.text();
        console.log(`[createMengantar] HTTP ${mResp.status} ${cu.nama || o.id}:`, mText.slice(0, 400));
        let mJson;
        try { mJson = JSON.parse(mText); } catch { mJson = { success: false, message: `Non-JSON (${mResp.status}): ${mText.slice(0, 200)}` }; }

        if (mJson.success && Array.isArray(mJson.data) && mJson.data.length) {
          const cnote = mJson.data[0].cnote_no || '';
          await sbPatch('orders_new', `?id=eq.${o.id}`, {
            no_resi:          cnote,
            ekspedisi:        kurir,
            status:           'dikirim',
            status_tracking:  'menunggu_pickup',
            mengantar_status: 'sent',
            mengantar_sent_at: new Date().toISOString(),
            mengantar_error:  null,
          }).catch(() => {});
          results.push({ orderId: o.id, kurir, success: true, cnote_no: cnote, unpaid: mJson.data[0].unpaid || false });

          if (mJson.errors?.length) {
            mJson.errors.forEach(err => results.push({ orderId: o.id, kurir, success: false, error: String(err?.message || err) }));
          }
        } else {
          const errDetail = mJson.errors?.length ? ` | ${JSON.stringify(mJson.errors).slice(0, 300)}` : '';
          const errMsg = (mJson.message || mJson.error || mJson.msg || JSON.stringify(mJson).slice(0, 200)) + errDetail;
          await sbPatch('orders_new', `?id=eq.${o.id}`, {
            mengantar_status: 'failed',
            mengantar_error:  String(errMsg).slice(0, 500),
          }).catch(() => {});
          results.push({ orderId: o.id, kurir, success: false, error: String(errMsg) });
        }
      } catch(e) {
        const errMsg = e?.message || e?.toString() || 'Unknown error';
        await sbPatch('orders_new', `?id=eq.${o.id}`, {
          mengantar_status: 'failed',
          mengantar_error:  String(errMsg).slice(0, 500),
        }).catch(() => {});
        results.push({ orderId: o.id, kurir, success: false, error: errMsg });
      }
    }

    // ── Kirim notif resi ke customer via WA ──────────────────
    // Dashboard langsung dapat hasil. WA resi dikirim di belakang (waitUntil),
    // karena tiap WA butuh ~5-10 detik (jeda manusiawi di Baileys).
    const notifItems = results
      .filter(r => r.success && r.orderId && r.cnote_no)
      .map(r => ({ orderId: r.orderId, cnote_no: r.cnote_no, kurir: r.kurir }));
    results.filter(r => r.success && r.orderId && !r.cnote_no)
      .forEach(r => console.log(`[resi-notif] Skip order ${r.orderId}: cnote_no kosong, kurir belum assign AWB`));

    const notifList = siapkanNotifResi(notifItems, { orders, custMap, prodMap, tmplResi: userRow.template_resi_dikirim || null, user_id });
    const notifTask = () => kirimNotifResi(notifList, { batas, user_id, host: hostDari(req), hop: 0 });

    if (notifList.length && !adaKonteksVercel()) {
      // Bukan di Vercel (mis. tes lokal): kirim dulu baru jawab, seperti perilaku lama.
      await notifTask();
      return res.status(200).json({ ok: true, results, notif: { total: notifList.length, background: false } });
    }

    res.status(200).json({ ok: true, results, notif: { total: notifList.length, background: notifList.length > 0 } });
    if (notifList.length) {
      jalankanDiBelakang(notifTask());
    }
    return;

  } catch(e) {
    console.error('[createOrder] Error:', e.message);
    return res.status(500).json({ error: e.message });
  }
}

/* ── RESET RESI ────────────────────────────────────────────
 * Dipakai kalau resi salah (mis. salah ekspedisi). CS batalin dulu resinya
 * manual di Mengantar, lalu tombol "Reset resi" di Detail Order manggil ini.
 * Resi dikosongin + status balik pending, jadi order bisa dikirim ulang ke
 * Mengantar (resi baru + WA resi ke customer jalan lagi seperti biasa).
 * Resi lama disimpan di tracking_events.resi_lama sebagai catatan.
 */
// Event tracking yang artinya paket sudah jalan / sampai → resi tidak boleh direset
const EVENT_TOLAK_RESET = ['delivered', 'retur', 'tiba_kota', 'out_for_delivery', 'bermasalah'];

async function handleResetResi(req, res) {
  const { order_id, user_id } = req.body || {};
  if (!order_id || !user_id) return res.status(400).json({ error: 'order_id dan user_id wajib' });

  try {
    const rows = await sbGet('orders_new',
      `?id=eq.${encodeURIComponent(order_id)}&user_id=eq.${encodeURIComponent(user_id)}&select=id,no_resi,ekspedisi,status,mengantar_status,status_tracking,sampai,tracking_events,alamat&limit=1`);
    const o = rows[0];
    if (!o) return res.status(404).json({ error: 'Order tidak ditemukan' });

    const resiLama = (o.no_resi || '').trim();
    if (!resiLama) return res.status(400).json({ error: 'Order ini belum punya resi, tidak ada yang perlu direset.' });

    const events = o.tracking_events || {};
    if (o.sampai || o.status === 'selesai' || events.delivered) {
      return res.status(400).json({ error: 'Paket sudah sampai/diterima, resi tidak bisa direset.' });
    }
    // Resi yang sudah dibatalkan di Mengantar. Dulu status CANCELLED ikut dicatat
    // sebagai event 'retur', jadi event retur di order seperti ini bukan retur beneran.
    const dibatalkanMng = ['CANCELLED', 'CANCELED'].includes(String(o.status_tracking || '').toUpperCase()) || !!events.dibatalkan;
    const eventJalan = EVENT_TOLAK_RESET.find(e => events[e] && !(dibatalkanMng && e === 'retur'));
    if (eventJalan) {
      return res.status(400).json({ error: `Paket sudah jalan di kurir (${eventJalan}), resi tidak bisa direset. Cek dulu di Mengantar.` });
    }
    if (o.status === 'cancelled') {
      return res.status(400).json({ error: 'Order ini sudah dibatalkan, resi tidak direset.' });
    }

    const now = new Date().toISOString();
    const riwayat = Array.isArray(events.resi_lama) ? events.resi_lama : [];
    const patch = {
      no_resi:           null,
      status:            'pending',
      mengantar_status:  'pending',
      mengantar_sent_at: null,
      mengantar_error:   null,
      status_tracking:   null,
      tracking_lokasi:   null,
      sampai:            false,
      sampai_at:         null,
      // Event lama dihapus supaya WA tracking resi baru tetap jalan; resi lama dicatat
      tracking_events:   { resi_lama: [...riwayat, { resi: resiLama, ekspedisi: o.ekspedisi || null, reset_at: now }] },
    };
    // Area Mengantar lama dibuang supaya dicari ulang (bisa jadi area lama yang salah)
    if (o.alamat?.mengantar_dest_id) {
      const { mengantar_dest_id, ...alamatTanpaArea } = o.alamat;
      patch.alamat = alamatTanpaArea;
    }

    // Hanya patch kalau resinya masih sama (cegah balapan dengan proses lain)
    const updated = await sbPatch('orders_new',
      `?id=eq.${encodeURIComponent(order_id)}&user_id=eq.${encodeURIComponent(user_id)}&no_resi=eq.${encodeURIComponent(resiLama)}`, patch);
    if (!updated.length) return res.status(409).json({ error: 'Resi order ini barusan berubah. Muat ulang halaman lalu coba lagi.' });

    console.log(`[reset-resi] Order ${order_id}: resi ${resiLama} (${o.ekspedisi || '-'}) direset oleh user ${user_id}`);
    return res.status(200).json({ ok: true, resi_lama: resiLama, order: updated[0] });
  } catch (e) {
    console.error('[reset-resi] Error:', e.message);
    return res.status(500).json({ error: e.message });
  }
}

/* ── MAIN HANDLER ─────────────────────────────────────────── */
module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') return res.status(200).end();

  // Route: lacak paket — PUBLIC, tanpa auth (untuk customer)
  if (req.method === 'GET' && req.query?.action === 'lacak') {
    const resi = (req.query.r || '').trim();
    if (!resi || resi.length < 5) return res.status(400).json({ ok: false, error: 'Nomor resi tidak valid' });
    try {
      const rows = await sbGet('orders_new',
        `?no_resi=eq.${encodeURIComponent(resi)}&select=no_resi,ekspedisi,status,status_tracking,tracking_lokasi,tracking_events,metode,product_nama,product_id,customer_nama,qty,sampai,sampai_at,mengantar_sent_at,created_at&limit=1`
      );
      if (!rows.length) return res.status(404).json({ ok: false, error: 'Resi tidak ditemukan' });
      const o = rows[0];
      const events = o.tracking_events || {};
      let step = 0, statusLabel = 'Dikemas', statusDesc = 'Pesanan sedang diproses';
      let is_retur = false;
      if (events.retur) { step = 1; statusLabel = 'Diretur'; statusDesc = 'Paket diretur oleh kurir'; is_retur = true; }
      else if (events.bermasalah) { step = 1; statusLabel = 'Bermasalah'; statusDesc = 'Ada kendala pengiriman'; is_retur = true; }
      else if (events.delivered || o.sampai) { step = 3; statusLabel = 'Diterima'; statusDesc = 'Paket sudah diterima'; }
      else if (events.out_for_delivery) { step = 2; statusLabel = 'Dibawa kurir'; statusDesc = 'Paket sedang diantar ke alamat tujuan'; }
      else if (events.dikirim || events.tiba_kota || o.mengantar_sent_at) { step = 1; statusLabel = 'Dikirim'; statusDesc = 'Paket dalam perjalanan'; }
      let alert = null;
      if (events.retur) alert = 'Paket diretur oleh kurir';
      else if (events.bermasalah) alert = 'Ada kendala pengiriman, sedang ditangani';
      const history = [];
      if (o.created_at) history.push({ waktu: o.created_at, label: 'Pesanan dibuat' });
      if (events.dikirim) history.push({ waktu: events.dikirim, label: 'Paket dikirim dari gudang' });
      if (events.tiba_kota) history.push({ waktu: events.tiba_kota, label: `Tiba di kota tujuan${o.tracking_lokasi ? ' (' + o.tracking_lokasi + ')' : ''}` });
      if (events.out_for_delivery) history.push({ waktu: events.out_for_delivery, label: 'Paket dibawa kurir untuk diantar' });
      if (events.delivered) history.push({ waktu: events.delivered, label: 'Paket diterima' });
      if (events.bermasalah) history.push({ waktu: events.bermasalah, label: 'Kendala pengiriman' });
      if (events.retur) history.push({ waktu: events.retur, label: 'Paket diretur' });
      history.sort((a, b) => new Date(a.waktu) - new Date(b.waktu));
      // Fetch foto produk + testimoni dari products table
      let gambar_url = null, testimoni_urls = [];
      if (o.product_id) {
        const prods = await sbGet('products', `?id=eq.${o.product_id}&select=gambar_url,testimoni_urls&limit=1`).catch(() => []);
        if (prods[0]) {
          gambar_url = prods[0].gambar_url || null;
          testimoni_urls = Array.isArray(prods[0].testimoni_urls) ? prods[0].testimoni_urls : [];
        }
      }
      return res.status(200).json({ ok: true, resi: o.no_resi, kurir: o.ekspedisi || '-', step, statusLabel, statusDesc, alert, is_retur, produk: o.product_nama || '-', product_id: o.product_id || null, nama: o.customer_nama || '-', qty: o.qty || 1, metode: o.metode || '-', lokasi: o.tracking_lokasi || null, history, gambar_url, testimoni_urls });
    } catch (e) {
      console.error('[lacak] Error:', e.message);
      return res.status(500).json({ ok: false, error: 'Server error' });
    }
  }

  // Route: spin-config — PUBLIC, load spin wheel prizes untuk produk tertentu
  if (req.method === 'GET' && req.query?.action === 'spin-config') {
    const productId = (req.query.pid || '').trim();
    if (!productId) return res.status(400).json({ ok: false, error: 'Missing product_id' });
    try {
      const rows = await sbGet('products', `?id=eq.${productId}&select=id,nama,spin_aktif,spin_prizes&limit=1`);
      if (!rows.length || !rows[0].spin_aktif) return res.json({ ok: true, aktif: false, prizes: [] });
      const prizes = rows[0].spin_prizes || [];
      // Strip min_spins from client response (server decides eligibility)
      return res.json({ ok: true, aktif: true, prizes: prizes.map(p => ({ label: p.label || p.name, emoji: p.emoji, color: p.color, name: p.name, tipe: p.tipe || 'biasa' })) });
    } catch (e) {
      console.error('[spin-config] Error:', e.message);
      return res.status(500).json({ ok: false, error: 'Server error' });
    }
  }

  // Route: spin — PUBLIC POST, server-side prize determination
  if (req.method === 'POST' && req.body?.action === 'spin') {
    const resi = (req.body.resi || '').trim();
    const productId = (req.body.product_id || '').trim();
    if (!resi || !productId) return res.status(400).json({ ok: false, error: 'Missing resi/product_id' });
    try {
      // Cek sudah pernah spin?
      const existing = await sbGet('spin_results', `?resi=eq.${encodeURIComponent(resi)}&limit=1`);
      if (existing.length) return res.json({ ok: true, already: true, prize: existing[0].prize_name, emoji: existing[0].prize_emoji, code: existing[0].prize_code });

      // Cek order benar-benar delivered + ambil customer_phone
      const orders = await sbGet('orders_new', `?no_resi=eq.${encodeURIComponent(resi)}&select=sampai,tracking_events,product_id,customer_phone&limit=1`);
      if (!orders.length) return res.status(404).json({ ok: false, error: 'Order not found' });
      const o = orders[0];
      const events = o.tracking_events || {};
      if (events.retur || events.bermasalah) return res.status(400).json({ ok: false, error: 'Paket retur/bermasalah, tidak bisa spin' });
      if (!o.sampai && !events.delivered) return res.status(400).json({ ok: false, error: 'Paket belum sampai' });

      // Load product spin config
      const prods = await sbGet('products', `?id=eq.${productId}&select=spin_aktif,spin_prizes,spin_cycle&limit=1`);
      if (!prods.length || !prods[0].spin_aktif) return res.json({ ok: false, error: 'Spin tidak aktif' });
      const allPrizes = prods[0].spin_prizes || [];
      if (!allPrizes.length) return res.json({ ok: false, error: 'Belum ada hadiah' });

      const CYCLE = prods[0].spin_cycle || 2000;
      const biasa = allPrizes.filter(p => p.tipe !== 'utama');
      const utama = allPrizes.filter(p => p.tipe === 'utama');

      // Ambil semua spin results untuk produk ini (urut created_at)
      const allResults = await sbGet('spin_results', `?product_id=eq.${productId}&select=prize_name,prize_tipe&order=created_at.asc&limit=100000`);
      const totalSpins = allResults.length;

      // Posisi dalam siklus saat ini
      const cycleStart = Math.floor(totalSpins / CYCLE) * CYCLE;
      const cycleResults = allResults.slice(cycleStart);
      const cycleIndex = cycleResults.length; // sudah berapa spin di siklus ini
      const sisaSpin = CYCLE - cycleIndex;     // sisa spin di siklus ini

      // Hitung hadiah utama yang sudah keluar di siklus ini (per nama)
      const utamaCountMap = {};
      for (const r of cycleResults) {
        if (r.prize_tipe === 'utama') utamaCountMap[r.prize_name] = (utamaCountMap[r.prize_name] || 0) + 1;
      }

      // Hadiah utama yang masih ada kuota (max_per_cycle=0 → pajangan, ga akan kepilih)
      const getMax = (p) => p.max_per_cycle != null ? p.max_per_cycle : 1;
      const utamaAvail = utama.filter(p => getMax(p) > 0 && (utamaCountMap[p.name] || 0) < getMax(p));
      const utamaSisa = utamaAvail.reduce((s, p) => s + (getMax(p) - (utamaCountMap[p.name] || 0)), 0);

      let winner;
      if (utamaAvail.length && utamaSisa > 0 && sisaSpin > 0) {
        // Peluang hadiah utama = sisa kuota utama / sisa spin dalam siklus
        // Ini menjamin hadiah utama tersebar merata & habis tepat di akhir siklus
        const chanceUtama = utamaSisa / sisaSpin;
        if (Math.random() < chanceUtama) {
          winner = utamaAvail[Math.floor(Math.random() * utamaAvail.length)];
        }
      }

      // Kalau bukan hadiah utama, pilih random dari hadiah biasa
      if (!winner) {
        if (!biasa.length) return res.json({ ok: false, error: 'Belum ada hadiah biasa' });
        winner = biasa[Math.floor(Math.random() * biasa.length)];
      }

      // Generate code
      const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      let code = 'TA-';
      for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];

      // Save result — include customer_phone + expires_at for voucher redemption
      const expiresAt = new Date();
      expiresAt.setDate(expiresAt.getDate() + 30);
      await sbPost('spin_results', {
        resi,
        product_id: productId,
        prize_name: winner.name,
        prize_emoji: winner.emoji || '🎁',
        prize_code: code,
        prize_tipe: winner.tipe || 'biasa',
        customer_phone: o.customer_phone || null,
        expires_at: expiresAt.toISOString(),
      });

      const isUtama = winner.tipe === 'utama';
      console.log(`[spin] resi=${resi} product=${productId} spin=${totalSpins+1}/${CYCLE} ${isUtama?'★UTAMA':'biasa'} → "${winner.name}" (code=${code})`);
      return res.json({ ok: true, already: false, prize: winner.name, emoji: winner.emoji || '🎁', code, tipe: winner.tipe || 'biasa' });
    } catch (e) {
      console.error('[spin] Error:', e.message);
      return res.status(500).json({ ok: false, error: 'Server error' });
    }
  }

  // Route: search area Mengantar (proxy CORS)
  if (req.method === 'POST' && req.body?.action === 'search-area') {
    const keyword = (req.body.keyword || '').trim();
    if (!keyword || keyword.length < 3) return res.status(400).json({ error: 'Keyword minimal 3 karakter' });
    try {
      const r = await fetch(`https://app.mengantar.com/api/address/autofill?keyword=${encodeURIComponent(keyword)}`, {
        headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json', 'Referer': 'https://www.mengantar.com/', 'Origin': 'https://www.mengantar.com' },
      });
      const json = await r.json();
      const raw = json.data || json || [];
      const areas = (Array.isArray(raw) ? raw : []).slice(0, 10).map(a => ({
        id:        a._id || a.id,
        provinsi:  aProvince(a),
        kabupaten: aCity(a),
        kecamatan: aDistrict(a),
        kelurahan: aSubdistrict(a),
        kodepos:   aZip(a),
        label:     [aProvince(a), aCity(a), aDistrict(a), aSubdistrict(a), aZip(a)].filter(Boolean).join(', '),
      }));
      return res.status(200).json({ ok: true, areas });
    } catch(e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // Route: preview — lookup area Mengantar untuk verifikasi sebelum kirim
  if (req.method === 'POST' && req.body?.action === 'preview-mengantar') {
    return handlePreviewMengantar(req, res);
  }

  // Route: create mengantar order
  if (req.method === 'POST' && req.body?.action === 'create-mengantar') {
    return handleCreateMengantar(req, res);
  }

  // Route: reset resi (setelah resi dibatalkan manual di Mengantar)
  if (req.method === 'POST' && req.body?.action === 'reset-resi') {
    return handleResetResi(req, res);
  }

  // Route: lanjutan kirim WA resi (internal, dipanggil function ini sendiri)
  if (req.method === 'POST' && req.body?.action === 'send-resi-notif') {
    return handleSendResiNotif(req, res);
  }

  // Route: cek detail 1 resi (untuk modal)
  if (req.method === 'POST' && req.body?.action === 'check-single') {
    const { resi, ekspedisi, order_id } = req.body;
    if (!resi) return res.status(400).json({ error: 'resi wajib' });
    try {
      const courier = normalizeKurir(ekspedisi);
      const d = await fetchMengantar(resi, courier || null);

      let records = [];
      let statusCat = '';

      if (d && d.statusCategory && d.statusCategory !== '-' && Array.isArray(d.history)) {
        statusCat = (d.statusCategory || '').toUpperCase();
        records = d.history.map(h => ({
          desc: h.desc || h.content || h.description || '',
          location: h.counter_name || h.location || h.city || h.city_name || '',
          time: h.date || h.actual_time || h.timestamp || null,
        })).reverse();
      }

      // Update DB — reuse data yang sudah di-fetch (tanpa call API lagi)
      if (order_id && statusCat) {
        const tracking = processTrackingData(d, courier);
        if (tracking) {
          const ordRows = await sbGet('orders_new', `?id=eq.${order_id}&select=id,tracking_events,status_tracking,tracking_lokasi&limit=1`);
          const order = ordRows[0];
          if (order) {
            const doneEvents = order.tracking_events || {};
            const patch = { status_tracking: tracking.statusCat, tracking_lokasi: tracking.lokasi || order.tracking_lokasi };
            if (tracking.eventType !== 'update' && !doneEvents[tracking.eventType]) {
              patch.tracking_events = { ...doneEvents, [tracking.eventType]: new Date().toISOString() };
              if (tracking.eventType === 'delivered') { patch.status = 'selesai'; patch.sampai = true; patch.sampai_at = new Date().toISOString(); }
            }
            await sbPatch('orders_new', `?id=eq.${order_id}`, patch);
          }
        }
      }

      return res.status(200).json({ ok: true, records, status: statusCat });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // Route: cek semua resi manual (dari frontend)
  if (req.method === 'POST' && req.body?.action === 'check-all') {
    const userId = req.body.user_id;
    if (!userId) return res.status(400).json({ error: 'user_id wajib' });

    try {
      const orders = await sbGet('orders_new',
        `?user_id=eq.${userId}&status=eq.dikirim&no_resi=not.is.null&no_resi=neq.&select=id,user_id,customer_id,conversation_id,product_id,no_resi,ekspedisi,metode,status_tracking,tracking_lokasi,tracking_events`
      );
      if (!orders.length) return res.status(200).json({ ok: true, total: 0, message: 'Tidak ada order aktif' });

      const custIds = [...new Set(orders.map(o => o.customer_id))];
      const customers = await sbGet('customers', `?id=in.(${custIds.join(',')})&select=id,wa_number,nama,reply_jid`);
      const custMap2 = Object.fromEntries(customers.map(c => [c.id, c]));

      const userRows = await sbGet('users',
        `?id=eq.${userId}&select=id,template_tiba_kota,template_out_for_delivery,template_delivered,template_bermasalah,template_retur&limit=1`
      );
      const userTpl = userRows[0] || {};

      let updated = 0, notifSent = 0, errors = 0;
      const BATCH = 15;
      const startTime = Date.now();
      const MAX_TIME = 50000; // 50s safety margin (Vercel limit 60s)

      async function processOrder(order) {
        try {
          // Langsung fetch tanpa retry (kurir sudah pasti ada dari data order)
          const courier = normalizeKurir(order.ekspedisi);
          const d = await fetchMengantar(order.no_resi, courier || null);
          const tracking = processTrackingData(d, courier);
          if (!tracking) return;

          const { statusCat, eventType, lokasi, deskripsi } = tracking;
          const doneEvents = order.tracking_events || {};

          if (statusCat !== order.status_tracking || lokasi !== order.tracking_lokasi) {
            await sbPatch('orders_new', `?id=eq.${order.id}`, {
              status_tracking: statusCat,
              tracking_lokasi: lokasi || order.tracking_lokasi,
            });
            updated++;
          }

          // Skip kalau event sudah pernah dicatat, atau eventType masih 'update' (tidak dikenal)
          if ((doneEvents[eventType] && eventType !== 'update') || eventType === 'update') return;

          const now = new Date().toISOString();
          const patch = { tracking_events: { ...doneEvents, [eventType]: now } };
          if (eventType === 'delivered') { patch.status = 'selesai'; patch.sampai = true; patch.sampai_at = now; }
          await sbPatch('orders_new', `?id=eq.${order.id}`, patch);

          // Kirim notif WA ke customer untuk event penting
          const cust = custMap2[order.customer_id];
          if (cust && ['tiba_kota','out_for_delivery','delivered','bermasalah','retur'].includes(eventType)) {
            const waTarget = cust.reply_jid || cust.wa_number;
            const namaKak = (cust.nama || '').split(' ')[0];
            const urlLacak = trackingUrl(order.ekspedisi, order.no_resi);
            const isCOD = (order.metode || '').toLowerCase() === 'cod';
            const pesan = await buildPesan({ namaKak, resi: order.no_resi, ekspedisi: order.ekspedisi, eventType, deskripsi, lokasi, isCOD, urlLacak, userTpl });
            if (pesan && waTarget) {
              const waSession = await getWaSession(order.user_id, order.product_id);
              await kirimNotif(waSession, waTarget, pesan);
              notifSent++;

              // Bermasalah/Retur: update conversation state + simpan ke conv_messages
              if ((eventType === 'bermasalah' || eventType === 'retur') && order.conversation_id) {
                try {
                  const convs = await sbGet('conversations', `?id=eq.${order.conversation_id}&select=id,state&limit=1`).catch(() => []);
                  if (convs[0]) {
                    const convState = convs[0].state || {};
                    await sbPost('conv_messages', { conversation_id: convs[0].id, role: 'ai', isi: pesan }).catch(() => {});
                    await sbPatch('conversations', `?id=eq.${convs[0].id}`, {
                      state: { ...convState, delivery_issue: true, delivery_issue_type: eventType, delivery_issue_at: now, delivery_issue_status: statusCat, delivery_issue_resi: order.no_resi },
                      last_msg_at: now,
                    }).catch(() => {});
                  }
                } catch (e) { console.error(`[check-all] conv update error: ${e.message}`); }
              }
            }
          }
        } catch (e) {
          errors++;
          console.error(`[tracking] check-all error ${order.no_resi}:`, e.message);
        }
      }

      // Process in parallel batches, stop early if approaching timeout
      for (let i = 0; i < orders.length; i += BATCH) {
        if (Date.now() - startTime > MAX_TIME) {
          console.log(`[tracking] check-all timeout safety: processed ${i}/${orders.length}, stopping`);
          return res.status(200).json({ ok: true, total: orders.length, processed: i, updated, notifSent, errors, partial: true });
        }
        await Promise.all(orders.slice(i, i + BATCH).map(processOrder));
      }

      return res.status(200).json({ ok: true, total: orders.length, updated, notifSent, errors });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // Route: sync manual pakai STATUS_MAP webhook (konsisten dengan mengantar-webhook.js)
  if (req.method === 'POST' && req.body?.action === 'sync-mengantar') {
    const userId = req.body.user_id;
    if (!userId) return res.status(400).json({ error: 'user_id wajib' });

    const STATUS_MAP = {
      'ACTIVE':'menunggu_pickup','WAITING NEXT PROCESS':'menunggu_pickup','PENDING PICKUP':'menunggu_pickup',
      'MANIFESTED':'menunggu_pickup','PICKED UP':'dikirim','INBOUND PROCESS':'dikirim',
      'OUTBOUND PROCESS':'dikirim','IN TRANSIT':'dikirim','ON SHIPPING':'dikirim',
      'ORIGIN GATEWAY':'dikirim','GATEWAY PROCESS':'dikirim',
      'DESTINATION GATEWAY':'tiba_kota','INCOMING':'tiba_kota',
      'WITH DELIVERY COURIER':'out_for_delivery','ON DELIVERY':'out_for_delivery',
      'DEL':'out_for_delivery','OUT FOR DELIVERY':'out_for_delivery',
      'DELIVERED':'delivered',
      'UNDELIVERED':'bermasalah','PICKUP FAILED':'bermasalah','REJECTED':'bermasalah',
      'DELIVERY PROBLEM':'bermasalah','SHIPPING PROBLEM':'bermasalah',
      'RTS':'retur','RETURN TO SHIPPER':'retur','DELIVERY RETURN':'retur',
      // Dibatalkan di Mengantar bukan retur: dicatat saja, tanpa WA ke customer
      'CANCELED':'dibatalkan','CANCELLED':'dibatalkan',
    };

    try {
      const orders = await sbGet('orders_new',
        `?user_id=eq.${userId}&status=eq.dikirim&no_resi=not.is.null&no_resi=neq.&select=id,user_id,customer_id,conversation_id,product_id,no_resi,ekspedisi,metode,status_tracking,tracking_events`
      );
      if (!orders.length) return res.status(200).json({ ok: true, total: 0, message: 'Tidak ada order aktif' });

      const custIds = [...new Set(orders.map(o => o.customer_id).filter(Boolean))];
      const [customers, userRows] = await Promise.all([
        custIds.length ? sbGet('customers', `?id=in.(${custIds.join(',')})&select=id,wa_number,nama,reply_jid`) : Promise.resolve([]),
        sbGet('users', `?id=eq.${userId}&select=id,template_tiba_kota,template_out_for_delivery,template_delivered,template_bermasalah,template_retur&limit=1`),
      ]);
      const custMap = Object.fromEntries(customers.map(c => [c.id, c]));
      const userTpl = userRows[0] || {};

      let updated = 0, notifSent = 0, errors = 0;
      const startTime = Date.now();

      async function syncOrder(order) {
        try {
          const courier = normalizeKurir(order.ekspedisi);
          const d = await fetchMengantar(order.no_resi, courier || null);
          if (!d) return;

          const statusCat = (d.statusCategory || d.status || d.connote_state || '').toUpperCase();
          if (!statusCat) return;

          const eventType = STATUS_MAP[statusCat];
          if (!eventType) return;

          const doneEvents = order.tracking_events || {};
          const now = new Date().toISOString();

          // Anti-downgrade: jangan turun dari bermasalah ke in-transit
          const wasProb = doneEvents.bermasalah && !doneEvents.delivered;
          if (wasProb && ['menunggu_pickup','dikirim','tiba_kota','out_for_delivery'].includes(eventType)) return;

          // Update status_tracking selalu, tracking_events kalau event baru
          const patch = { status_tracking: statusCat };
          const isNewEvent = !doneEvents[eventType];
          if (isNewEvent || eventType === 'dikirim') {
            patch.tracking_events = { ...doneEvents, [eventType]: now };
          }
          if (eventType === 'delivered') {
            patch.status = 'selesai'; patch.sampai = true; patch.sampai_at = now;
          }
          await sbPatch('orders_new', `?id=eq.${order.id}`, patch);
          updated++;

          // Kirim notif WA hanya untuk event baru yang penting
          if (isNewEvent && ['out_for_delivery','delivered','bermasalah','retur'].includes(eventType)) {
            const cust = custMap[order.customer_id];
            if (cust?.wa_number) {
              const waTarget = cust.reply_jid || cust.wa_number;
              const namaKak  = (cust.nama || '').split(' ')[0];
              const urlLacak = trackingUrl(order.ekspedisi, order.no_resi);
              const isCOD    = (order.metode || '').toLowerCase() === 'cod';
              const pesan = await buildPesan({ namaKak, resi: order.no_resi, ekspedisi: order.ekspedisi, eventType, deskripsi: '', lokasi: '', isCOD, urlLacak, userTpl });
              if (pesan) {
                const waSession = await getWaSession(order.user_id, order.product_id);
                await kirimNotif(waSession, waTarget, pesan);
                notifSent++;

                // Simpan ke conv_messages + update conversation untuk semua event notif
                const convQuery = order.conversation_id
                  ? `?id=eq.${order.conversation_id}&select=id,state&limit=1`
                  : `?customer_id=eq.${order.customer_id}&user_id=eq.${order.user_id}&select=id,state&order=created_at.desc&limit=1`;
                const convs = await sbGet('conversations', convQuery).catch(() => []);
                if (convs[0]) {
                  const convState = convs[0].state || {};
                  await sbPost('conv_messages', { conversation_id: convs[0].id, role: 'ai', isi: pesan }).catch(() => {});
                  const convPatch = { last_msg_at: now };
                  if (eventType === 'delivered') {
                    convPatch.state = { ...convState, delivered: true, delivered_at: now, delivered_resi: order.no_resi };
                  } else if (eventType === 'bermasalah' || eventType === 'retur') {
                    convPatch.state = { ...convState, delivery_issue: true, delivery_issue_type: eventType, delivery_issue_at: now, delivery_issue_status: statusCat, delivery_issue_resi: order.no_resi };
                  }
                  await sbPatch('conversations', `?id=eq.${convs[0].id}`, convPatch).catch(() => {});
                }
              }
            }
          }
        } catch(e) {
          errors++;
          console.error(`[sync-mng] Error ${order.no_resi}:`, e.message);
        }
      }

      const BATCH = 10;
      for (let i = 0; i < orders.length; i += BATCH) {
        if (Date.now() - startTime > 50000) {
          return res.status(200).json({ ok: true, total: orders.length, processed: i, updated, notifSent, errors, partial: true });
        }
        await Promise.all(orders.slice(i, i + BATCH).map(syncOrder));
      }

      return res.status(200).json({ ok: true, total: orders.length, updated, notifSent, errors });
    } catch(e) {
      return res.status(500).json({ error: e.message });
    }
  }

  // Cron tracking sudah diganti oleh webhook Mengantar (mengantar-webhook.js)
  return res.status(200).json({ ok: true, message: 'Tracking cron disabled — pakai mengantar-webhook' });
};
