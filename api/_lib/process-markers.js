/**
 * Process AI markers — WILAYAH_OK, CEK_ONGKIR, ORDER_CONFIRMED, ALAMAT_OK, GANTI_KURIR, etc.
 * Extracted from webhook-baileys.js for maintainability.
 */

const { sbGet, sbPatch, bulatkan } = require('./helpers');
const { callClaude, extractLokasiHaiku } = require('./ai');
const { updateConvState, saveMessage } = require('./customer');
const { cariWilayah, hitungOngkir, getKelurahanByKecamatan, isAlamatLengkapConv, cekWilayahRisk, resolveHargaBundling } = require('./wilayah');
const { sendWA } = require('./send');
const { buildOngkirInjeksi } = require('./prompt-builder');
const { buildCustomerConfirmMsg } = require('./order');
const { extractProposedWilayah } = require('./media');
const { adaPenandaFoto, hapusPenandaFoto } = require('./penanda-foto');
const { applyVoucherToOngkir, applyVoucherToHarga } = require('./voucher');
const { isNoCOD, awalanTanpaCOD } = require('./no-cod');
const { bolehOrderLagiDitahan } = require('./tahan-order');
const { clearStalePendingKec } = require('./auto-wilayah');
const { cariWilayahTeks, ambilDesaTeks, wilayahStr: fmtWilayahMatcher } = require('./wilayah-matcher');

// Kelurahan di kecamatan yang sama sudah terkunci (wilayah_data / ongkir.area) dan ongkir sudah dihitung?
function sudahKunciKelurahanDiKec(convState, first) {
  if (!convState?.ongkir || !first?.kecamatan) return false;
  const nrmW = v => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const kel = convState.wilayah_data?.kelurahan || convState.ongkir?.area?.kelurahan;
  const kec = convState.wilayah_data?.kecamatan || convState.ongkir?.area?.kecamatan;
  return !!kel && !!kec && nrmW(kec) === nrmW(first.kecamatan);
}

/**
 * Marker [WILAYAH_OK] tidak ketemu di DB lokal (misal customer tulis kelurahan sebagai kecamatan:
 * "Tanjung Selor Hilir, Bulungan, Kalimantan Utara"). Sebelum jatuh ke pencarian mentah Mengantar
 * (yang bisa nyasar ke desa senama di provinsi lain), coba pencocok teks cari_wilayah_teks.
 * Hanya dipakai kalau statusnya TERKUNCI (kecamatan pasti).
 * @returns {Promise<null | {rows: object[], wilayahStr: string}>}
 *   rows berbentuk sama dengan hasil cariWilayah: 1 baris = desa sudah jelas,
 *   banyak baris (semua desa 1 kecamatan) = alur tanya kelurahan.
 */
async function wilayahDariMatcher(teksList) {
  const nrm = v => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const sudah = new Set();
  for (const teks of teksList) {
    const t = String(teks || '').trim();
    if (t.length < 4 || sudah.has(nrm(t))) continue;
    sudah.add(nrm(t));
    const db = await cariWilayahTeks(t, 8000);
    if (!db || db.status !== 'TERKUNCI' || !db.kecamatan || !db.kabupaten) {
      console.log(`[WILAYAH_OK matcher] "${t.slice(0, 80)}" → ${db?.status || 'null'} (tidak dipakai)`);
      continue;
    }
    const base = { kecamatan: db.kecamatan, kabupaten: db.kabupaten, provinsi: db.provinsi || '' };
    let kel = db.desa || '';
    if (!kel) {
      // Desa tidak dikunci fungsi SQL, tapi kandidat desa di kecamatan yang sama ditulis utuh di teks
      // (contoh "Tanjung Selor Hilir"). Nama desa yang sama/bagian dari nama kecamatan/kabupaten diabaikan.
      const nt = nrm(t), nKec = nrm(db.kecamatan), nKab = nrm(db.kabupaten);
      const cocok = (Array.isArray(db.kel_kand) ? db.kel_kand : [])
        .filter(k => nrm(k.kecamatan) === nKec && nrm(k.kabupaten) === nKab)
        .filter(k => { const n = nrm(k.kelurahan); return n.length >= 3 && nt.includes(n) && !nKec.includes(n) && !nKab.includes(n); })
        .sort((a, b) => nrm(b.kelurahan).length - nrm(a.kelurahan).length);
      kel = cocok[0]?.kelurahan || '';
    }
    if (kel) {
      const row = { kelurahan: kel, ...base };
      console.log(`[WILAYAH_OK matcher] "${t.slice(0, 80)}" → TERKUNCI ${fmtWilayahMatcher(row)}`);
      return { rows: [row], wilayahStr: fmtWilayahMatcher(row) };
    }
    // Desa ditulis jelas ("Desa X") tapi tidak ada di DB → kunci sampai kecamatan, desa dari teks
    const desaTeks = ambilDesaTeks(t);
    if (desaTeks) {
      const row = { kelurahan: desaTeks, ...base, kelurahan_di_luar_db: true };
      console.log(`[WILAYAH_OK matcher] "${t.slice(0, 80)}" → TERKUNCI kec ${db.kecamatan}, desa "${desaTeks}" di luar DB`);
      return { rows: [row], wilayahStr: fmtWilayahMatcher(row) };
    }
    // Desa belum jelas → semua desa di kecamatan itu, supaya alur tanya kelurahan yang jalan
    const rows = await sbGet('wilayah_id',
      `?kecamatan=eq.${encodeURIComponent(db.kecamatan)}&kabupaten=eq.${encodeURIComponent(db.kabupaten)}&select=kelurahan,kecamatan,kabupaten,provinsi&limit=300`
    ).catch(() => []);
    if (rows.length) {
      console.log(`[WILAYAH_OK matcher] "${t.slice(0, 80)}" → TERKUNCI kec ${db.kecamatan}, ${db.kabupaten} (${rows.length} desa, tanya kelurahan)`);
      return { rows, wilayahStr: fmtWilayahMatcher(base) };
    }
  }
  return null;
}

/**
 * Process all AI markers in rawReply and handle order confirmation flow.
 *
 * @param {Object} ctx - All context from main handler
 * @returns {{ earlyReturn: Object|null, reply: string, rawReply: string }}
 *   earlyReturn: if set, caller should return res.status(200).json(earlyReturn)
 *   reply: cleaned reply text to send to customer
 *   rawReply: potentially modified rawReply (after marker handling)
 */
async function processMarkersInti({
  rawReply: _rawReply,
  conversation, convState, customer, product,
  history, systemPrompt, chatModel, aiKey, aiBase, aiFallback,
  waSession, reply_jid, wa_number, message,
  userMngAreaId, userRekening,
  precomputedOngkir, precomputedFirst, autoOngkirResult, pendingKecResolvedWilayah,
}) {
  let rawReply = _rawReply;

  // Safety net: simpan rawReply asli — kalau processing di bawah error, tetap kirim ini
  const _safeReply = rawReply.replace(/\[(?:ORDER_CONFIRMED|CEK_ONGKIR|WILAYAH_OK|GANTI_KURIR|ORDER_DATA|ALAMAT_OK)[^\]]*\]/g, '').trim();
  let reply = _safeReply; // default — akan di-overwrite di processing kalau sukses

  try { // ← safety net — semua processing di bawah kalau error, reply tetap terkirim

  // ── Two-step: kelurahan resolved via pendingKec → call 1 konfirmasi, call 2 inject ongkir ──
  if (precomputedOngkir && !autoOngkirResult) {
    const histWithPrecomputed = [
      ...history,
      { role: 'assistant', content: rawReply.replace(/\[WILAYAH_OK:[^\]]+\]/g, '').trim() },
      { role: 'user', content: buildOngkirInjeksi(precomputedOngkir, product,
          `Lanjutkan balasan di atas dan langsung tampilkan total harga ke customer sekarang juga. Wilayah customer: ${precomputedFirst?.kelurahan}, ${precomputedFirst?.kecamatan}, ${precomputedFirst?.kabupaten}. `) },
    ];
    const ongkirReply = await callClaude(systemPrompt, histWithPrecomputed, chatModel, aiKey, aiBase, aiFallback);
    if (ongkirReply) rawReply = ongkirReply;
    // Strip [WILAYAH_OK:] dari rawReply supaya handler di bawah tidak proses ulang
    rawReply = rawReply.replace(/\[WILAYAH_OK:[^\]]+\]/g, '').trim();
  }

  // ── Kalau Claude lupa nulis [WILAYAH_OK:] padahal kelurahan sudah resolved → append otomatis
  if (pendingKecResolvedWilayah && !rawReply.includes('[WILAYAH_OK:')) {
    rawReply += ` [WILAYAH_OK:${pendingKecResolvedWilayah}]`;
    console.log(`[pendingKec] Auto-append [WILAYAH_OK:${pendingKecResolvedWilayah}] karena Claude lupa`);
  }

  // ── Deteksi marker khusus ──────────────────────────────────
  const orderConfirmed   = rawReply.includes('[ORDER_CONFIRMED]');
  const cekOngkirMatch   = rawReply.match(/\[CEK_ONGKIR:([^\]]+)\]/);
  const wilayahOkMatch   = rawReply.match(/\[WILAYAH_OK:([^\]]+)\]/);
  const gantiKurirMatch  = rawReply.match(/\[GANTI_KURIR:([^\]]+)\]/);

  // Parse ORDER_DATA sebelum rawReply mungkin di-overwrite ongkir handler
  let orderDataParsed = {};
  const orderDataMatch = rawReply.match(/\[ORDER_DATA:([^\]]+)\]/);
  if (orderDataMatch) {
    try {
      const s = orderDataMatch[1];
      const alamatM  = s.match(/alamat="([^"]+)"/);
      const keluhanM = s.match(/keluhan="([^"]+)"/);
      const metodeM  = s.match(/metode="([^"]+)"/);
      const qtyM     = s.match(/qty=(\d+)/);
      // Jangan default ke 1 kalau AI ga nulis qty — biar fallback ke state.qty yang lebih akurat
      const parsedQty = qtyM ? parseInt(qtyM[1]) : null;
      orderDataParsed = {
        alamat:  alamatM?.[1]  || '',
        keluhan: keluhanM?.[1] || '',
        metode:  metodeM?.[1]  || 'COD',
        qty:     parsedQty,
      };
      console.log('ORDER_DATA parsed:', JSON.stringify(orderDataParsed));
      // Simpan qty ke state supaya WILAYAH_OK & fallback bisa pakai nilai yang benar
      if (parsedQty && (parsedQty > 1 || !convState.qty)) {
        await updateConvState(conversation.id, { qty: parsedQty });
        convState.qty = parsedQty;
      }
    } catch(e) { console.error('ORDER_DATA parse error:', e.message); }
  }

  // ── Handle [WILAYAH_OK:] → cek spesifisitas dulu, baru hitung ongkir ────────
  // Skip kalau precomputedOngkir sudah handle (supaya tidak proses ulang & strip harga)
  // ── Wilayah sudah valid + ongkir sudah ada, dan marker menyebut wilayah yang sama → jangan cek ulang ──
  // Dulu: marker "Jati, Pulogadung, ..." dicari ulang dengan pencarian longgar → ketemu Jati & Jatinegara Kaum
  // → bot mengganti balasannya dengan pertanyaan kelurahan padahal wilayah sudah benar.
  let wilayahSudahBeres = false;
  if (wilayahOkMatch && !autoOngkirResult && !precomputedOngkir) {
    const wdAda = convState.wilayah_data;
    const nrm = v => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const nMarker = nrm(wilayahOkMatch[1]);
    const bagian1 = wilayahOkMatch[1].split(',')[0].replace(/^\s*(desa|ds|kelurahan|kel)\.?\s+/i, '').trim();
    // Marker menyebut desa LAIN dari yang tersimpan (customer koreksi desa) → biarkan alur cek biasa
    const desaLain = wdAda?.kelurahan && wilayahOkMatch[1].includes(',')
      && nrm(bagian1) !== nrm(wdAda.kelurahan) && nrm(bagian1) !== nrm(wdAda.kecamatan);
    if (wdAda?.kecamatan && wdAda?.kabupaten && convState.ongkir && !desaLain
        && (nMarker.includes(nrm(wdAda.kecamatan)) || (wdAda.kelurahan && nMarker.includes(nrm(wdAda.kelurahan))))) {
      wilayahSudahBeres = true;
      console.log(`[WILAYAH_OK] "${wilayahOkMatch[1]}" sama dengan wilayah_data (${wdAda.kecamatan}) + ongkir sudah ada → skip cek ulang`);
      // Desa belum diketahui (kunci sampai kecamatan) dan marker menyebut desa → simpan tulisan desa itu
      if (wdAda.kelurahan_di_luar_db && !wdAda.kelurahan && bagian1.length >= 3 && nrm(bagian1) !== nrm(wdAda.kecamatan)) {
        const wdBaru = { ...wdAda, kelurahan: bagian1 };
        const ongkirBaru = { ...convState.ongkir, area: { ...(convState.ongkir.area || {}), kelurahan: bagian1 } };
        const wilayahBaru = [wdBaru.kelurahan, wdBaru.kecamatan, wdBaru.kabupaten, wdBaru.provinsi].filter(Boolean).join(', ');
        await updateConvState(conversation.id, { wilayah_data: wdBaru, ongkir: ongkirBaru, wilayah: wilayahBaru });
        Object.assign(convState, { wilayah_data: wdBaru, ongkir: ongkirBaru, wilayah: wilayahBaru });
        if (customer?.id) {
          const alamatBaru = { ...(customer.alamat || {}), kelurahan: bagian1 };
          await sbPatch('customers', `?id=eq.${customer.id}`, { alamat: alamatBaru }).catch(() => {});
          customer.alamat = alamatBaru;
        }
        console.log(`[WILAYAH_OK] Desa dari customer disimpan: ${bagian1}`);
      }
    }
  }

  if (wilayahOkMatch && !autoOngkirResult && !precomputedOngkir && !wilayahSudahBeres) {
    let wilayah = wilayahOkMatch[1].trim();
    console.log(`[WILAYAH_OK] detected: ${wilayah}`);

    // Guard: keyword terlalu pendek (< 5 karakter) → kemungkinan nama orang/kata umum, skip
    // Contoh: "Yayu" (4 huruf) bisa match "Nyayum" di Kalimantan via substring
    if (wilayah.length < 5 && !wilayah.includes(',')) {
      console.log(`[WILAYAH_OK] "${wilayah}" terlalu pendek (${wilayah.length} char) — skip, bukan nama wilayah valid`);
      // Jangan process — biarkan bot lanjut normal tanpa ongkir
    } else {

    // Cek apakah wilayah sudah spesifik (minimal kecamatan level)
    let lokalCek = await cariWilayah(wilayah, 100);

    // DB lokal kosong → coba pencocok teks dulu (marker, lalu pesan customer). Kalau terkunci, alur di
    // bawah jalan seperti biasa (hitung ongkir pakai object / tanya kelurahan). Pencarian mentah
    // Mengantar (fallback paling bawah) hanya kalau pencocok juga tidak yakin.
    if (!lokalCek.length) {
      const dariMatcher = await wilayahDariMatcher([wilayah, message]).catch(e => { console.error('[WILAYAH_OK matcher] error:', e.message); return null; });
      if (dariMatcher) {
        console.log(`[WILAYAH_OK] "${wilayah}" tidak ada di DB lokal → pakai pencocok teks: ${dariMatcher.wilayahStr}`);
        lokalCek = dariMatcher.rows;
        wilayah = dariMatcher.wilayahStr;
      }
    }
    const kecamatanUnik = [...new Set(lokalCek.map(r => `${r.kecamatan}||${r.kabupaten}`))];

    if (lokalCek.length > 0 && kecamatanUnik.length > 1) {
      // Wilayah masih terlalu umum (kabupaten/kota) → tanya kecamatan dulu
      console.log(`[WILAYAH_OK] "${wilayah}" terlalu umum — ${kecamatanUnik.length} kecamatan ditemukan`);
      const kecList = [...new Set(lokalCek.map(r => r.kecamatan))];
      const contohKec = kecList.slice(0, 3).join(', ');
      const injeksi = `[SISTEM] "${wilayah}" masih terlalu umum, ada ${kecList.length} kecamatan di sana. JANGAN hitung ongkir dulu.\n`
        + `Semua kecamatan valid: ${kecList.join(', ')}\n`
        + `Tanyakan kecamatannya dengan NATURAL — sebut 2-3 contoh kecamatan (misal: ${contohKec}) supaya customer lebih mudah jawab, tapi jangan listing semuanya. Gaya WhatsApp santai, 1-2 kalimat.\n`
        + `Setelah customer sebut kecamatan yang valid, sistem akan proses lebih lanjut.`;

      const histTanya = [
        ...history,
        { role: 'assistant', content: rawReply.replace(/\[WILAYAH_OK:[^\]]+\]/, '').trim() },
        { role: 'user', content: injeksi },
      ];
      rawReply = await callClaude(systemPrompt, histTanya, chatModel, aiKey, aiBase, aiFallback);

    } else if (lokalCek.length > 0 && kecamatanUnik.length === 1) {
      const first = lokalCek[0];
      // Cek apakah kelurahan sudah spesifik dari hasil pencarian
      const kelurahanUnik = [...new Set(lokalCek.map(r => r.kelurahan))];

      if (kelurahanUnik.length === 1) {
        // Sudah spesifik sampai kelurahan → langsung hitung ongkir, clear pending
        console.log(`[WILAYAH_OK] Kelurahan spesifik: ${first.kelurahan}, ${first.kecamatan} → hitung ongkir`);
        await updateConvState(conversation.id, { wilayah, proposed_wilayah: null, pending_kecamatan: null });
        convState.pending_kecamatan = null;

        // Step 1: Simpan area ke customers.alamat & conv state segera (sebelum hitung ongkir)
        if (customer?.id) {
          const alamatArea = {
            ...(customer.alamat || {}),
            kelurahan: first.kelurahan,
            kecamatan: first.kecamatan,
            kabupaten: first.kabupaten,
            provinsi:  first.provinsi,
          };
          console.log(`[WILAYAH_OK] Coba save customers.alamat, customer.id=${customer?.id}, alamat=`, JSON.stringify(alamatArea));
          const patchRes = await sbPatch('customers', `?id=eq.${customer.id}`, { alamat: alamatArea })
            .catch(e => { console.error('[WILAYAH_OK] Gagal save area awal:', e.message); return null; });
          console.log(`[WILAYAH_OK] Patch result:`, JSON.stringify(patchRes));
          customer.alamat = alamatArea;
        }
        if (!convState.alamat) {
          const alamatStr = [first.kelurahan, first.kecamatan, first.kabupaten, first.provinsi].filter(Boolean).join(', ');
          await updateConvState(conversation.id, { alamat: alamatStr });
          convState.alamat = alamatStr;
        }

        // Coba deteksi qty dari: 1) pesan customer, 2) reply AI, 3) state, 4) bundling prioritas
        let qtyFromReply = null;
        // 1. Dari pesan customer (misal: "2 botol", "mau 3 box")
        const qtyMsgMatch = message.match(/\b(\d+)\s*(?:box|botol|pcs|buah|paket|biji|butir|kotak|dus|kardus|pack)\b/i);
        if (qtyMsgMatch) qtyFromReply = parseInt(qtyMsgMatch[1]);
        // 2. Dari reply AI (misal: "4 box", "qty=4")
        if (!qtyFromReply) {
          const qtyReplyMatch = rawReply.match(/\b(\d+)\s*(?:box|pcs|buah|paket|kotak|dus)\b/i) || rawReply.match(/qty=(\d+)/i);
          if (qtyReplyMatch) qtyFromReply = parseInt(qtyReplyMatch[1]);
        }
        // 3. Dari state (kalau sudah di-set sebelumnya)
        let qtyState = qtyFromReply || parseInt(convState.qty) || 0;
        // 4. Fallback ke paketPrioritas, lalu 1
        if (!qtyState) {
          const _paketPrio = (product?.harga_bundling || []).find(p => p.prioritas);
          qtyState = _paketPrio?.qty || 1;
        }
        if (qtyFromReply && qtyFromReply !== parseInt(convState.qty)) {
          await updateConvState(conversation.id, { qty: qtyFromReply });
          convState.qty = qtyFromReply;
          console.log(`[WILAYAH_OK] qty deteksi: ${qtyFromReply} (dari ${qtyMsgMatch ? 'pesan customer' : 'reply AI'})`);
        }
        // Pakai object first (dari cariWilayah) agar Mengantar query lebih akurat
        const hasil = await hitungOngkir(first, product, qtyState, userMngAreaId);
        if (hasil) {
          // Kunci wilayah juga di wilayah_data + bersihkan sisa flag "nunggu kelurahan".
          // Dulu cuma ongkir yang disimpan → guard wilayahSudahBeres tidak jalan, dan kalau AI menulis
          // [WILAYAH_OK] lagi dengan nama desa lain/singkatan, bot nanya kelurahan ulang setelah ringkasan.
          const wdKunci = {
            kelurahan: hasil.area?.kelurahan || first.kelurahan,
            kecamatan: hasil.area?.kecamatan || first.kecamatan,
            kabupaten: hasil.area?.kota      || first.kabupaten,
            provinsi:  hasil.area?.provinsi  || first.provinsi,
            ...(hasil.kelurahan_di_luar_db ? { kelurahan_di_luar_db: true } : {}),
          };
          const kunciPatch = {
            ongkir: hasil, wilayah_data: wdKunci,
            wilayah_missing: null, wilayah_candidates: null, wilayah_data_partial: null, waiting_for_location: false,
          };
          await updateConvState(conversation.id, kunciPatch);
          Object.assign(convState, kunciPatch);

          // Step 2: Update customers.alamat dengan data ongkir (hanya overwrite field non-null dari API)
          if (customer?.id) {
            const alamatBaru = {
              ...(customer.alamat || {}),
              ...(hasil.area?.kelurahan ? { kelurahan: hasil.area.kelurahan } : {}),
              ...(hasil.area?.kecamatan ? { kecamatan: hasil.area.kecamatan } : {}),
              ...(hasil.area?.kota      ? { kabupaten: hasil.area.kota }      : {}),
              ...(hasil.area?.provinsi  ? { provinsi:  hasil.area.provinsi }  : {}),
              ...(hasil.area?.kodePos   ? { kodepos:   hasil.area.kodePos }   : {}),
              ekspedisi:   hasil.ekspedisi,
              ongkirAsli:  hasil.ongkirAsli,
              ongkirPromo: hasil.ongkirPromo,
              feeCOD:      hasil.feeCOD,
              harga:       hasil.harga,
            };
            await sbPatch('customers', `?id=eq.${customer.id}`, { alamat: alamatBaru })
              .catch(e => console.error('[WILAYAH_OK] Gagal save customer.alamat:', e.message));
            customer.alamat = alamatBaru;
          }

          // ── Cek wilayah risk dari kodepos_stats ──────────────
          const kodepos = hasil.area?.kodePos;
          let wilayahRisk = customer?.wilayah_risk || null;

          // Cek cache di customers.wilayah_risk dulu
          if (!wilayahRisk && kodepos) {
            wilayahRisk = await cekWilayahRisk(kodepos);
            if (wilayahRisk && customer?.id) {
              await sbPatch('customers', `?id=eq.${customer.id}`, { wilayah_risk: wilayahRisk })
                .catch(e => console.error('[wilayahRisk] Gagal save:', e.message));
              customer.wilayah_risk = wilayahRisk;
            }
          }

          // ── Build injeksi berdasarkan risk level ─────────────
          const ongkirInfo = buildOngkirInjeksi(hasil, product, '');
          let injeksi;

          if (isNoCOD(hasil)) {
            // Wilayah tanpa COD: peringatan rawan COD & pertanyaan ekspedisi tidak relevan
            // (dan justru memancing tawaran COD) → langsung tampilkan total Transfer saja
            injeksi = buildOngkirInjeksi(hasil, product, `Ongkir ke ${wilayah}. Lanjutkan balasan di atas dan `)
              + `\n\nJANGAN tanya ekspedisi/kurir pilihan customer. Setelah tampilkan total Transfer, langsung lanjut minta data yang belum ada (nama, alamat detail).`;

          } else if (wilayahRisk?.level === 'rawan') {
            // Area rawan: warning dulu, ongkir disimpan tapi tidak ditampilkan
            injeksi = `[SISTEM - PERINGATAN WILAYAH RAWAN COD]
Area customer (kodepos ${kodepos}) memiliki tingkat RTS ${wilayahRisk.pct}% — ${wilayahRisk.retur} dari ${wilayahRisk.total} orderan pernah retur.

JANGAN tampilkan total ongkir dulu. Sampaikan dengan santai dan empati bahwa area ini sering gagal COD, lalu sarankan Transfer. Contoh gaya: "Kak sebelumnya aku mau kasih info dulu nih, area [kecamatan] dari pengalaman kami agak susah COD, beberapa kali pengiriman balik lagi 😅 Lebih aman Transfer kak biar pesanannya pasti sampai 🙏 Kakak bisa Transfer?"

Kalau customer tetap minta COD → tanya: "Biasanya kakak pakai ekspedisi apa yang lancar COD ke sana? Nanti aku coba sesuaikan 😊"
Kalau customer kasih rekomendasi ekspedisi → boleh lanjut COD, tampilkan total.
Kalau customer setuju Transfer atau tidak punya rekomendasi → push Transfer, tampilkan total Transfer saja.

Data ongkir (simpan untuk ditampilkan setelah customer pilih metode bayar):
${ongkirInfo}`;

          } else if (wilayahRisk?.level === 'perhatian') {
            // Area perlu diperhatikan: mention ringan di akhir
            injeksi = buildOngkirInjeksi(hasil, product, `Ongkir ke ${wilayah}. Lanjutkan balasan di atas dan `)
              + `\n\nCatatan tambahan (sebut ringan setelah tampilkan harga): area kakak memiliki tingkat retur ${wilayahRisk.pct}%, sarankan Transfer tapi tidak perlu dipaksakan.`;

          } else if (!wilayahRisk && kodepos) {
            // Tidak ada data wilayah → tanya preferensi ekspedisi customer
            injeksi = buildOngkirInjeksi(hasil, product, `Ongkir ke ${wilayah}. Lanjutkan balasan di atas dan `)
              + `\n\nData pengalaman pengiriman ke area ini belum tersedia. Setelah tampilkan harga, tanya: "Oh iya kak, biasanya pengiriman ke sana pakai ekspedisi apa yang nyaman? 😊"`;

          } else {
            // Area aman: normal flow
            injeksi = buildOngkirInjeksi(hasil, product, `Ongkir ke ${wilayah}. Lanjutkan balasan di atas dan `);
          }

          const histWithOngkir = [
            ...history,
            { role: 'assistant', content: rawReply.replace(/\[WILAYAH_OK:[^\]]+\]/, '').trim() },
            { role: 'user', content: injeksi },
          ];
          rawReply = await callClaude(systemPrompt, histWithOngkir, chatModel, aiKey, aiBase, aiFallback);
        } else {
          console.warn(`[WILAYAH_OK] hitungOngkir gagal untuk "${wilayah}" (kelurahan spesifik)`);
          await updateConvState(conversation.id, { proposed_wilayah: wilayah });
          // Inject ke Claude supaya kasih tau customer, bukan diam
          const injeksiFail = `[SISTEM] Ongkir ke "${wilayah}" tidak bisa dihitung. Minta alamat lebih spesifik (kelurahan/desa + kecamatan). Contoh: "Kak, bisa info nama desa/kelurahan dan kecamatannya? Biar aku cek ongkirnya ke sana 😊" — JANGAN bilang error/sistem/maintenance, JANGAN bilang kurir belum cover, JANGAN estimasi ongkir sendiri.`;
          const histFail = [
            ...history,
            { role: 'assistant', content: rawReply.replace(/\[WILAYAH_OK:[^\]]+\]/, '').trim() },
            { role: 'user', content: injeksiFail },
          ];
          rawReply = await callClaude(systemPrompt, histFail, chatModel, aiKey, aiBase, aiFallback);
        }

      } else if (sudahKunciKelurahanDiKec(convState, first)) {
        // Marker cuma kebaca sampai kecamatan (misal AI tulis "Padang Bulan Selayang II" padahal di DB
        // "P Bulan Selayang II"), tapi kelurahan di kecamatan yang sama sudah terkunci + ongkir sudah ada
        // → pakai wilayah tersimpan, jangan tanya kelurahan ulang.
        const kelKunci = convState.wilayah_data?.kelurahan || convState.ongkir?.area?.kelurahan;
        console.log(`[WILAYAH_OK] "${wilayah}" cuma sampai kecamatan, kelurahan "${kelKunci}" sudah terkunci + ongkir ada → tidak tanya ulang`);
        rawReply = rawReply.replace(/\[WILAYAH_OK:[^\]]+\]/g, '').trim();
      } else {
        // Kelurahan belum spesifik (hanya kecamatan) → tanya kelurahan dulu
        const kelurahanList = await getKelurahanByKecamatan(first.kecamatan, first.kabupaten);
        console.log(`[WILAYAH_OK] Kec. "${first.kecamatan}" punya ${kelurahanList.length} kelurahan → tanya dulu`);
        await updateConvState(conversation.id, {
          pending_kecamatan: { kecamatan: first.kecamatan, kabupaten: first.kabupaten, provinsi: first.provinsi },
        });

        // Step 1: Simpan kecamatan yang sudah diketahui ke customers.alamat & conv state
        if (customer?.id) {
          const alamatKec = {
            ...(customer.alamat || {}),
            kecamatan: first.kecamatan,
            kabupaten: first.kabupaten,
            provinsi:  first.provinsi,
          };
          await sbPatch('customers', `?id=eq.${customer.id}`, { alamat: alamatKec })
            .catch(e => console.error('[WILAYAH_OK pendingKel] Gagal save kecamatan:', e.message));
          customer.alamat = alamatKec;
        }
        if (!convState.alamat) {
          const alamatStr = [first.kecamatan, first.kabupaten, first.provinsi].filter(Boolean).join(', ');
          await updateConvState(conversation.id, { alamat: alamatStr });
          convState.alamat = alamatStr;
        }
        const contohKel = kelurahanList.slice(0, 3).join(', ');
        const injeksi = `[SISTEM] Kecamatan "${first.kecamatan}", ${first.kabupaten} ditemukan, tapi perlu kelurahan spesifik.\n`
          + `Semua kelurahan valid: ${kelurahanList.join(', ')}\n`
          + `Tanyakan kelurahannya dengan NATURAL — sebut 2-3 contoh kelurahan (misal: ${contohKel}) supaya customer lebih mudah jawab. Gaya WhatsApp santai, 1-2 kalimat.\n`
          + `Setelah customer sebut kelurahan yang valid, konfirmasi dan tulis [WILAYAH_OK:nama kelurahan, ${first.kecamatan}, ${first.kabupaten}, ${first.provinsi}].`;

        const histTanya = [
          ...history,
          { role: 'assistant', content: rawReply.replace(/\[WILAYAH_OK:[^\]]+\]/, '').trim() },
          { role: 'user', content: injeksi },
        ];
        rawReply = await callClaude(systemPrompt, histTanya, chatModel, aiKey, aiBase, aiFallback);
      }

    } else {
      // Tidak ditemukan di local DB — fallback ke Mengantar langsung
      // (seharusnya jarang terjadi karena cariWilayah sudah search dengan limit tinggi)
      console.log(`[WILAYAH_OK] "${wilayah}" tidak ditemukan di local DB — fallback Mengantar`);
      await updateConvState(conversation.id, { wilayah, proposed_wilayah: null, pending_kecamatan: null });
      convState.pending_kecamatan = null;
      const hasil = await hitungOngkir(wilayah, product, parseInt(convState.qty) || 1, userMngAreaId);
      if (hasil) {
        await updateConvState(conversation.id, { ongkir: hasil });
        convState.ongkir = hasil;

        // Simpan ke customers.alamat juga (hanya overwrite field non-null dari API)
        if (customer?.id) {
          const alamatBaru = {
            ...(customer.alamat || {}),
            ...(hasil.area?.kelurahan ? { kelurahan: hasil.area.kelurahan } : {}),
            ...(hasil.area?.kecamatan ? { kecamatan: hasil.area.kecamatan } : {}),
            ...(hasil.area?.kota      ? { kabupaten: hasil.area.kota }      : {}),
            ...(hasil.area?.provinsi  ? { provinsi:  hasil.area.provinsi }  : {}),
            ...(hasil.area?.kodePos   ? { kodepos:   hasil.area.kodePos }   : {}),
            ekspedisi:   hasil.ekspedisi,
            ongkirAsli:  hasil.ongkirAsli,
            ongkirPromo: hasil.ongkirPromo,
            feeCOD:      hasil.feeCOD,
            harga:       hasil.harga,
          };
          await sbPatch('customers', `?id=eq.${customer.id}`, { alamat: alamatBaru })
            .catch(e => console.error('[WILAYAH_OK fallback] Gagal save customer.alamat:', e.message));
          customer.alamat = alamatBaru;
        }

        const injeksi = buildOngkirInjeksi(hasil, product, `Ongkir ke ${wilayah}. Lanjutkan balasan di atas dan `);
        const histWithOngkir = [
          ...history,
          { role: 'assistant', content: rawReply.replace(/\[WILAYAH_OK:[^\]]+\]/, '').trim() },
          { role: 'user', content: injeksi },
        ];
        rawReply = await callClaude(systemPrompt, histWithOngkir, chatModel, aiKey, aiBase, aiFallback);
      } else {
        console.warn(`[WILAYAH_OK fallback] hitungOngkir gagal untuk wilayah: ${wilayah}`);
        await updateConvState(conversation.id, { proposed_wilayah: wilayah });
        const injeksiFail = `[SISTEM] Ongkir ke "${wilayah}" tidak bisa dihitung. Minta alamat lebih spesifik (kelurahan/desa + kecamatan). Contoh: "Kak, bisa info nama desa/kelurahan dan kecamatannya? Biar aku cek ongkirnya ke sana 😊" — JANGAN bilang error/sistem/maintenance, JANGAN bilang kurir belum cover, JANGAN estimasi ongkir sendiri.`;
        const histFail = [
          ...history,
          { role: 'assistant', content: rawReply.replace(/\[WILAYAH_OK:[^\]]+\]/, '').trim() },
          { role: 'user', content: injeksiFail },
        ];
        rawReply = await callClaude(systemPrompt, histFail, chatModel, aiKey, aiBase, aiFallback);
      }
    }
    } // end else (wilayah.length >= 5)
  }

  // ── Handle cek ongkir (dari marker Claude — fallback) ─────
  if (cekOngkirMatch && !autoOngkirResult && !wilayahOkMatch) {
    const wilayah = cekOngkirMatch[1].trim();
    await updateConvState(conversation.id, { wilayah });
    const hasil = await hitungOngkir(wilayah, product, parseInt(convState.qty) || 1, userMngAreaId);
    if (hasil) {
      await updateConvState(conversation.id, { ongkir: hasil });
      convState.ongkir = hasil; // update local state

      // Simpan ke customers.alamat (hanya overwrite field non-null dari API)
      if (customer?.id) {
        const alamatBaru = {
          ...(customer.alamat || {}),
          ...(hasil.area?.kelurahan ? { kelurahan: hasil.area.kelurahan } : {}),
          ...(hasil.area?.kecamatan ? { kecamatan: hasil.area.kecamatan } : {}),
          ...(hasil.area?.kota      ? { kabupaten: hasil.area.kota }      : {}),
          ...(hasil.area?.provinsi  ? { provinsi:  hasil.area.provinsi }  : {}),
          ...(hasil.area?.kodePos   ? { kodepos:   hasil.area.kodePos }   : {}),
          ekspedisi:   hasil.ekspedisi,
          ongkirAsli:  hasil.ongkirAsli,
          ongkirPromo: hasil.ongkirPromo,
          feeCOD:      hasil.feeCOD,
          harga:       hasil.harga,
        };
        await sbPatch('customers', `?id=eq.${customer.id}`, { alamat: alamatBaru })
          .catch(e => console.error('[CEK_ONGKIR] Gagal save customer.alamat:', e.message));
        customer.alamat = alamatBaru;
      }

      const injeksi = buildOngkirInjeksi(hasil, product, `Ongkir ke ${wilayah}. `);

      const historyWithOngkir = [
        ...history,
        { role: 'assistant', content: rawReply.replace(/\[CEK_ONGKIR:[^\]]+\]/, '').trim() },
        { role: 'user', content: injeksi },
      ];
      rawReply = await callClaude(systemPrompt, historyWithOngkir, chatModel, aiKey, aiBase, aiFallback);
    } else {
      rawReply = rawReply.replace(/\[CEK_ONGKIR:[^\]]+\]/, '').trim() ||
        'Maaf kak, aku belum bisa cek ongkir ke wilayah itu. Bisa sebutkan nama kota/kabupatennya lengkap? 🙏';
    }
  }

  // Auto-detection dihapus — andalkan [WILAYAH_OK:] marker dari AI saja

  // ── Simpan proposed_wilayah jika Claude baru tanya/sebut lokasi ──
  // Skip jika ongkir sudah ada (tidak perlu tanya wilayah lagi)
  if (!convState.ongkir) {
    let newProposed = extractProposedWilayah(rawReply);

    // Fallback: Claude bilang "cek ongkir ke X" / "ongkir ke X dulu" tanpa marker
    if (!newProposed) {
      const cekMatch = rawReply.match(/(?:cek ongkir ke|ongkir ke|kirim ke)\s+([A-Za-z][A-Za-z\s,]{2,40}?)(?:\s+dulu|\s+ya|\s*[😊🙏]|$)/i);
      if (cekMatch) {
        const candidate = cekMatch[1].trim().replace(/[,!.]+$/, '');
        if (candidate.length >= 3) newProposed = candidate;
      }
    }

    if (newProposed && newProposed !== convState.proposed_wilayah) {
      console.log(`Simpan proposed_wilayah: ${newProposed}`);
      await updateConvState(conversation.id, { proposed_wilayah: newProposed });
    }
  }

  // ── Simpan data penting ke state kalau baru terdeteksi ────
  const namaMatch    = rawReply.match(/\[NAMA:([^\]]+)\]/);
  const keluhanMatch = rawReply.match(/\[KELUHAN:([^\]]+)\]/);
  const alamatMatch  = rawReply.match(/\[ALAMAT_OK:([^\]]+)\]/);
  const stateUpdate  = {};
  if (namaMatch) {
    const nama = namaMatch[1].trim();
    // Update nama di customers table (kalau belum ada atau masih = wa_number)
    if (customer?.id && (!customer.nama || customer.nama === customer.wa_number)) {
      await sbPatch('customers', `?id=eq.${customer.id}`, { nama })
        .catch(e => console.error('[NAMA] Gagal save customer.nama:', e.message));
      customer.nama = nama;
      console.log(`[NAMA] Nama customer tersimpan: ${nama}`);
    }
  }
  if (keluhanMatch && !convState.keluhan) {
    stateUpdate.keluhan = keluhanMatch[1].trim();
    console.log(`Keluhan tersimpan: ${stateUpdate.keluhan}`);
  }
  if (alamatMatch) {
    // Selalu update alamat — bisa pertama kali ATAU update detail jalan setelah wilayah sudah ada
    stateUpdate.alamat = alamatMatch[1].trim();
    console.log(`Alamat tersimpan/diupdate: ${stateUpdate.alamat}`);
    // Simpan jalan ke customers.alamat (merge, tidak overwrite wilayah/ongkir)
    if (customer?.id) {
      const alamatBaru = {
        ...(customer.alamat || {}),
        jalan: alamatMatch[1].trim(),
      };
      await sbPatch('customers', `?id=eq.${customer.id}`, { alamat: alamatBaru })
        .catch(e => console.error('[ALAMAT_OK] Gagal save customer.alamat:', e.message));
      customer.alamat = alamatBaru;
    }
  }
  if (orderDataParsed.metode && !convState.metode_bayar) {
    stateUpdate.metode_bayar = orderDataParsed.metode;
    console.log(`Metode bayar tersimpan: ${stateUpdate.metode_bayar}`);
  }
  if (Object.keys(stateUpdate).length) {
    await updateConvState(conversation.id, stateUpdate);
  }

  // ── Handle [GANTI_KURIR:] → update ongkir state ke kurir pilihan customer ──
  if (gantiKurirMatch && convState.ongkir?.allRates?.length) {
    const requestedKurir = gantiKurirMatch[1].trim().toLowerCase();
    const match = convState.ongkir.allRates.find(r =>
      r.nama.toLowerCase().includes(requestedKurir) ||
      requestedKurir.includes(r.nama.toLowerCase())
    );
    if (match) {
      // Apply diskon ongkir per qty (persen/rupiah) — tidak pakai promo_ongkir global lagi
      const curQty = parseInt(convState.qty) || 1;
      const dokGanti = Array.isArray(product?.diskon_ongkir_per_qty)
        ? product.diskon_ongkir_per_qty.find(d => d.qty === curQty)
        : null;
      let ongkirPromo = match.ongkir;
      if (dokGanti && dokGanti.diskon > 0) {
        if (dokGanti.tipe === 'rupiah') ongkirPromo = Math.max(0, match.ongkir - dokGanti.diskon);
        else if (dokGanti.diskon >= 100) ongkirPromo = 0;
        else ongkirPromo = Math.round(match.ongkir * (1 - dokGanti.diskon / 100));
      }

      const harga = product?.harga || 0;
      const totalTransferBulat = bulatkan(harga + ongkirPromo);
      const feeCODRaw = Math.ceil((harga + ongkirPromo) * 0.03);
      const totalCODBulat = bulatkan(harga + ongkirPromo + feeCODRaw);
      const feeCODBulat = totalCODBulat - harga - ongkirPromo; // derive dari total agar konsisten
      const tanpaCOD = isNoCOD(convState.ongkir); // wilayah tanpa COD → jangan munculkan angka COD lagi
      const newOngkir = {
        ...convState.ongkir,
        ekspedisi:     match.nama,
        ongkirAsli:    match.ongkir,
        ongkirPromo:   ongkirPromo,
        totalTransfer: totalTransferBulat,
        totalCOD:      tanpaCOD ? 0 : totalCODBulat,
        feeCOD:        tanpaCOD ? 0 : feeCODBulat,
      };
      await updateConvState(conversation.id, { ongkir: newOngkir });
      convState.ongkir = newOngkir;
      console.log(`[GANTI_KURIR] switched to ${match.nama}`);

      // Update ekspedisi + ongkir di customers.alamat
      if (customer?.id) {
        const alamatUpdate = {
          ...(customer.alamat || {}),
          ekspedisi:   match.nama,
          ongkirAsli:  match.ongkir,
          ongkirPromo: ongkirPromo,
          feeCOD:      tanpaCOD ? 0 : feeCODBulat,
          harga:       harga,
        };
        await sbPatch('customers', `?id=eq.${customer.id}`, { alamat: alamatUpdate })
          .catch(e => console.error('[GANTI_KURIR] Gagal save customer.alamat:', e.message));
        customer.alamat = alamatUpdate;
      }
    } else {
      console.warn(`[GANTI_KURIR] kurir "${requestedKurir}" tidak ditemukan di allRates`);
    }
  }

  // ── Bersihkan marker dari reply final (pakai /g agar semua instance terhapus) ──
  reply = rawReply
    .replace(/\[ORDER_CONFIRMED\]/g, '')
    .replace(/\[ORDER_DATA:[^\]]+\]/g, '')
    .replace(/\[NAMA:[^\]]+\]/g, '')
    .replace(/\[KELUHAN:[^\]]+\]/g, '')
    .replace(/\[ALAMAT_OK:[^\]]+\]/g, '')
    .replace(/\[CEK_ONGKIR:[^\]]+\]/g, '')
    .replace(/\[WILAYAH_OK:[^\]]+\]/g, '')
    .replace(/\[GANTI_KURIR:[^\]]+\]/g, '')
    .replace(/\[SISTEM[^\]]*\]/g, '')
    .trim();

  // (auto-eskalasi dihapus — CS manusia ambil alih manual dari dashboard)
  if (false) {
  }

  // ── Update state jika order confirmed → kirim recap grup + konfirmasi customer ──
  // (dijalankan SEBELUM cek reply kosong agar tidak terlewat meski Claude hanya tulis marker)
  // Guard: alamat belum lengkap (cuma kelurahan/kecamatan, tanpa detail jalan/RT/RW) → block, tanya alamat dulu
  if (orderConfirmed && !convState.order_placed) {
    const _custAlamat = customer?.alamat || {};
    const _alamatOrder = rawReply?.match(/\[ORDER_DATA:.*?alamat="([^"]*?)"/)?.[1] || '';
    const _savedAlamat = convState.alamat || '';
    // Cek sebelum ringkasan konfirmasi dikirim (ringkasan dibangun di bawah, setelah guard ini).
    // Maksimal 2x tanya per percakapan — kalau customer tetap tidak kasih detail, ringkasan tetap jalan
    // (CS bisa cek manual) supaya bot tidak muter nanya alamat terus.
    const _sudahDitanya = parseInt(convState.alamat_detail_diminta) || 0;
    const _alamatCukup = isAlamatLengkapConv(customer, convState, _alamatOrder);
    if (!_alamatCukup && _sudahDitanya >= 2) {
      console.log(`[ORDER_CONFIRMED] Alamat masih tanpa detail setelah ${_sudahDitanya}x tanya → lanjut ringkasan. jalan="${_custAlamat.jalan || ''}"`);
    }
    if (!_alamatCukup && _sudahDitanya < 2) {
      console.log(`[ORDER_CONFIRMED] BLOCKED — alamat belum lengkap (tanya ke-${_sudahDitanya + 1}). jalan="${_custAlamat.jalan || ''}" alamatStr="${(_alamatOrder || _savedAlamat).slice(0,50)}"`);
      const injeksi = `[SISTEM] ⚠️ ORDER BELUM BISA DIPROSES — alamat customer belum lengkap (tidak ada detail jalan/RT/RW/patokan).\n`
        + `Wilayah sudah diketahui, JANGAN tanya kelurahan/kecamatan lagi.\n`
        + `Tanya ke customer dengan ramah: "Untuk alamat lengkapnya, jalannya di mana ya kak? RT/RW atau patokan rumahnya biar kurir gampang nemuin 🙏"\n`
        + `Setelah customer kasih detail, tulis [ALAMAT_OK:alamat detail lengkap dari customer].`;
      const histGuard = [...history, { role: 'user', content: injeksi }];
      const replyGuard = await callClaude(systemPrompt, histGuard, chatModel, aiKey, aiBase, aiFallback);
      if (replyGuard) {
        const replyClean = replyGuard.replace(/\[ORDER_CONFIRMED\]/g, '').replace(/\[ORDER_DATA:[^\]]+\]/g, '').trim();
        const { wamid: wamid_ag } = await sendWA(waSession, reply_jid, replyClean).catch(() => ({}));
        await saveMessage(conversation.id, 'ai', replyClean, wamid_ag);
      }
      // Balasan customer berikutnya dibaca sebagai alamat detail (Haiku 4.5) & disimpan ke customers.alamat.jalan
      await updateConvState(conversation.id, { waiting_for_alamat_detail: true, alamat_detail_tries: 0, alamat_detail_diminta: _sudahDitanya + 1 }).catch(() => {});
      convState.waiting_for_alamat_detail = true;
      convState.alamat_detail_diminta = _sudahDitanya + 1;
      return { earlyReturn: { ok: true, action: 'blocked_alamat_belum_lengkap' }, reply };
    }
  }

  // pending_kecamatan basi (kelurahan sudah resolved di ongkir/wilayah_data) → bersihkan, jangan block order
  if (orderConfirmed && convState.pending_kecamatan) {
    await clearStalePendingKec(conversation, convState);
  }

  if (orderConfirmed && convState.pending_kecamatan?.kecamatan) {
    // Guard: kelurahan belum resolved — block ORDER_CONFIRMED, paksa tanya kelurahan dulu
    const pendingKecGuard = convState.pending_kecamatan;
    const kelAll = await getKelurahanByKecamatan(pendingKecGuard.kecamatan, pendingKecGuard.kabupaten).catch(() => []);
    const contoh = kelAll.slice(0, 3).join(', ');
    const injeksi = `[SISTEM] ⚠️ ORDER BELUM BISA DIPROSES — kelurahan/desa belum dikonfirmasi.\n`
      + `Kecamatan yang diketahui: ${pendingKecGuard.kecamatan}, ${pendingKecGuard.kabupaten}.\n`
      + `Kelurahan valid di sana: ${kelAll.join(', ') || 'tidak ditemukan'}.\n`
      + `Tanyakan kelurahan customer dulu dengan ramah (contoh: ${contoh}). `
      + `Setelah customer sebut kelurahan, tulis [WILAYAH_OK:kelurahan, ${pendingKecGuard.kecamatan}, ${pendingKecGuard.kabupaten}, ${pendingKecGuard.provinsi}].`;
    const histGuard = [...history, { role: 'user', content: injeksi }];
    const replyGuard = await callClaude(systemPrompt, histGuard, chatModel, aiKey, aiBase, aiFallback);
    if (replyGuard) {
      const replyClean = replyGuard.replace(/\[ORDER_CONFIRMED\]/g, '').replace(/\[ORDER_DATA:[^\]]+\]/g, '').trim();
      const { wamid: wamid_rc } = await sendWA(waSession, reply_jid, replyClean).catch(()=>({}));
      await saveMessage(conversation.id, 'ai', replyClean, wamid_rc);
    }
    return { earlyReturn: { ok: true, action: 'blocked_pending_kecamatan' }, reply };
  }

  if (orderConfirmed && convState.order_placed && !convState.awaiting_order_confirm) {
    // Order sudah selesai diproses sebelumnya — skip ORDER_CONFIRMED agar tidak kirim konfirmasi ulang
    console.log(`[ORDER_CONFIRMED] Diabaikan — order sudah placed (conv ${conversation.id})`);
    return { earlyReturn: { ok: true, action: 'order_already_placed' }, reply };
  }

  // Guard: kalau sudah dalam flow bukti TF (nunggu bukti atau nunggu QC ACC), jangan proses ORDER_CONFIRMED
  if (orderConfirmed && (convState.awaiting_bukti_tf || convState.awaiting_qc_tf)) {
    console.log(`[ORDER_CONFIRMED] Diabaikan — sedang awaiting_bukti_tf=${!!convState.awaiting_bukti_tf} / awaiting_qc_tf=${!!convState.awaiting_qc_tf} (conv ${conversation.id})`);
    // Strip marker, kirim reply bersih
    reply = (reply || rawReply || '').replace(/\[ORDER_CONFIRMED\]/g, '').replace(/\[ORDER_DATA:[^\]]+\]/g, '').trim();
    if (reply) {
      const { wamid: wamid_skip } = await sendWA(waSession, reply_jid, reply).catch(() => ({}));
      await saveMessage(conversation.id, 'ai', reply, wamid_skip);
    }
    return { earlyReturn: { ok: true, action: 'blocked_awaiting_tf' }, reply };
  }

  // Hard block: conversation sudah pernah closing & order sebelumnya masih jalan → jangan proses ORDER_CONFIRMED lagi.
  // Order sebelumnya sudah beres (repeat_order_boleh, di-set webhook) → boleh lanjut sebagai Repeat Order.
  // Aturan tahan order (order_jalan_id, di-set webhook setelah migration): order baru boleh masuk,
  // database menahannya sampai paket lama beres.
  if (orderConfirmed && convState.closed_order_id && !convState.repeat_order_boleh && !bolehOrderLagiDitahan(convState)) {
    console.log(`[ORDER_CONFIRMED] Diabaikan — conversation sudah closing (order ${convState.closed_order_id}), conv ${conversation.id}`);
    // Strip marker, kirim reply bersih ke customer
    reply = (reply || rawReply || '').replace(/\[ORDER_CONFIRMED\]/g, '').replace(/\[ORDER_DATA:[^\]]+\]/g, '').trim();
    if (reply) {
      const { wamid: wamid_skip } = await sendWA(waSession, reply_jid, reply).catch(() => ({}));
      await saveMessage(conversation.id, 'ai', reply, wamid_skip);
    }
    return { earlyReturn: { ok: true, action: 'order_closed_permanent' }, reply };
  }

  if (orderConfirmed && !convState.order_placed) {
    // Ambil state terbaru
    const convFull    = await sbGet('conversations', `?id=eq.${conversation.id}&limit=1`);
    const latestState = convFull[0]?.state || {};
    let   ongkirData  = latestState.ongkir || convState.ongkir;
    const custAlamat  = customer?.alamat || {};

    // ── Konflik check: alamat ORDER_DATA vs wilayah tersimpan (repeat customer ganti alamat) ──
    // Contoh: customer pernah order dari Kalimantan Barat, sekarang order dari Jakarta
    // → auto-load pakai alamat lama, tapi alamat baru (Jakarta) ada di ORDER_DATA
    // PENTING: bandingkan dengan SEMUA yang customer tulis (ORDER_DATA + form + pesan customer terbaru),
    // bukan cuma baris jalan ORDER_DATA. Kasus Komang (13 Des): alamat jalan "Link, dajan Bingin br jeroan
    // sading no 80" tidak menyebut "badung"/"bali" (itu ada di pesan customer sebelumnya) → wilayah benar
    // dibuang lalu ditebak ulang dari kata "Bingin" → nyasar ke Musi Rawas, Sumatera Selatan.
    let conflictAlamat = false;
    const ongkirTersimpan = ongkirData; // cadangan: dipakai lagi kalau deteksi ulang tidak dapat hasil yang kuat
    if ((ongkirData?.area?.kota || custAlamat?.kabupaten) && orderDataParsed?.alamat) {
      const pesanCustomer = await sbGet('conv_messages',
        `?conversation_id=eq.${conversation.id}&role=eq.customer&order=created_at.desc&limit=15&select=isi`
      ).catch(() => []);
      const teksCustomer = [orderDataParsed.alamat, latestState.form_alamat, ...(pesanCustomer || []).map(m => m.isi)]
        .filter(Boolean).join('\n').toLowerCase();
      const bersih = s => String(s || '').toLowerCase()
        .replace(/^(provinsi|daerah istimewa|dki|kabupaten|kota|kab\.?)\s*/i, '').trim();
      const storedArea = ongkirData?.area?.kota ? ongkirData.area : {
        kelurahan: custAlamat?.kelurahan, kecamatan: custAlamat?.kecamatan,
        kota: custAlamat?.kabupaten, provinsi: custAlamat?.provinsi,
      };
      const storedProv = bersih(storedArea.provinsi);
      const storedKab  = bersih(storedArea.kota);
      // Cek 5-6 karakter pertama (cukup unique untuk nama kota/provinsi Indonesia);
      // kecamatan/kelurahan dicek nama penuh (minimal 4 huruf) supaya tidak kena kata pendek
      const kunci = [storedProv.substring(0, 6), storedKab.substring(0, 6),
        bersih(storedArea.kecamatan), bersih(storedArea.kelurahan)].filter(k => k.length >= 4);
      const adaDiTeks = kunci.some(k => teksCustomer.includes(k));
      if (storedProv && storedKab && !adaDiTeks) {
        conflictAlamat = true;
        console.log(`[ORDER_CONFIRMED] ⚠️ Konflik area: stored="${storedKab}, ${storedProv}" tidak ada di alamat ORDER_DATA "${orderDataParsed.alamat.substring(0, 60)}" maupun pesan customer → force re-detect`);
        ongkirData = null; // clear agar re-compute triggered
      }
    }

    // Fallback: kalau ongkirData kosong tapi wilayah ada di state → hitung ulang on-the-fly
    // PENTING: area lokal (wilayah_id) di-resolve TERPISAH dari hitungOngkir (Mengantar)
    // Jadi walau Mengantar down, breakdown kelurahan/kecamatan/kab/prov tetap terisi
    let localAreaFallback = null;
    // kalau conflictAlamat, paksa re-detect meski custAlamat masih punya kecamatan (alamat lama)
    if (!ongkirData?.area?.kecamatan && (!custAlamat?.kecamatan || conflictAlamat)) {
      // kalau conflict: set null dulu agar step-2 bisa detect dari orderDataParsed.alamat
      let wilayahFallback = conflictAlamat ? null : (latestState.wilayah || convState.wilayah);

      // 1. Resolve area lokal dari wilayah yang ada di state
      if (wilayahFallback) {
        const cek = await cariWilayah(wilayahFallback, 5).catch(() => []);
        if (cek.length > 0) localAreaFallback = cek[0];
      }

      // 2. Kalau belum ketemu, parse dari alamat ORDER_DATA (selalu dicoba, tidak di-gate state)
      if (!localAreaFallback && orderDataParsed.alamat) {
        const alamatParts = orderDataParsed.alamat.split(',').map(s => s.trim()).filter(Boolean);
        // 2a. Coba split koma dulu (alamat format: "Jl X, Kec Y, Kab Z")
        if (alamatParts.length >= 2) {
          for (let i = Math.max(0, alamatParts.length - 4); i < alamatParts.length; i++) {
            const combined = alamatParts.slice(i).join(', ');
            const cek = await cariWilayah(combined, 5).catch(() => []);
            if (cek.length > 0) {
              localAreaFallback = cek[0];
              if (!wilayahFallback) wilayahFallback = cek[0]; // object baris DB → hitungOngkir tidak cari ulang
              console.log(`[ORDER_CONFIRMED] Area lokal dari alamat (split): "${combined}" → ${cek[0].kelurahan}, ${cek[0].kecamatan}`);
              break;
            }
          }
        }
        // 2b. Fallback AI: alamat tanpa koma / split gagal → pakai Haiku extract wilayah
        if (!localAreaFallback) {
          console.log(`[ORDER_CONFIRMED] Split koma gagal (${alamatParts.length} part), coba AI extract...`);
          const aiExtract = await extractLokasiHaiku(orderDataParsed.alamat, aiKey, aiBase, aiFallback).catch(() => null);
          if (aiExtract) {
            const bagian = [aiExtract.kelurahan, aiExtract.kecamatan, aiExtract.kabupaten]
              .map(s => String(s || '').trim()).filter(Boolean);
            const searchKey = bagian.join(', ');
            console.log(`[ORDER_CONFIRMED] AI extract: ${searchKey}`);
            // Satu kata doang (mis. "Bingin" dari nama banjar) terlalu lemah: bisa nyocok ke desa mana saja
            // se-Indonesia. Minimal 2 bagian (desa + kecamatan / kecamatan + kabupaten), kalau kurang → tolak.
            if (bagian.length < 2) {
              console.log(`[ORDER_CONFIRMED] ⚠️ AI extract cuma ${bagian.length} bagian ("${searchKey}") → terlalu lemah, tidak dipakai`);
            } else {
              const cek = await cariWilayah(searchKey, 5).catch(() => []);
              if (cek.length > 0) {
                localAreaFallback = cek[0];
                // Pakai baris DB yang sama untuk hitung ongkir, supaya area lokal & ongkir tidak beda tempat
                if (!wilayahFallback) wilayahFallback = cek[0];
                console.log(`[ORDER_CONFIRMED] Area lokal dari AI: ${cek[0].kelurahan}, ${cek[0].kecamatan}, ${cek[0].kabupaten}`);
              }
            }
          }
        }
      }

      // Konflik tapi deteksi ulang tidak dapat wilayah yang kuat → jangan buang wilayah tersimpan.
      // Lebih aman tampilkan wilayah yang sudah ada (customer bisa koreksi) daripada tebakan ngawur.
      if (conflictAlamat && !localAreaFallback) {
        console.log(`[ORDER_CONFIRMED] ⚠️ Konflik area tapi deteksi ulang kosong → pakai lagi wilayah tersimpan`);
        conflictAlamat  = false;
        ongkirData      = ongkirTersimpan;
        wilayahFallback = null;
      }

      if (localAreaFallback) {
        console.log(`[ORDER_CONFIRMED] Area lokal terpakai: ${localAreaFallback.kelurahan}, ${localAreaFallback.kecamatan}, ${localAreaFallback.kabupaten}`);
      }

      // 3. Hitung ongkir (Mengantar) — kalau gagal, area lokal di atas tetap dipakai
      if (wilayahFallback && product) {
        const wilayahLabel = typeof wilayahFallback === 'object'
          ? [wilayahFallback.kelurahan, wilayahFallback.kecamatan, wilayahFallback.kabupaten].filter(Boolean).join(', ')
          : wilayahFallback;
        console.log(`[ORDER_CONFIRMED] ongkir kosong, re-hitung dari wilayah: ${wilayahLabel}`);
        const qtyFallback = parseInt(latestState.qty || orderDataParsed?.qty || convState.qty || 1) || 1;
        const rekalkulasi = await hitungOngkir(wilayahFallback, product, qtyFallback, userMngAreaId).catch(() => null);
        if (rekalkulasi) {
          ongkirData = rekalkulasi;
          await updateConvState(conversation.id, { ongkir: rekalkulasi }).catch(() => {});
          if (customer?.id && rekalkulasi.area?.kecamatan) {
            const al = {
              ...(customer.alamat || {}),
              kelurahan:   rekalkulasi.area.kelurahan,
              kecamatan:   rekalkulasi.area.kecamatan,
              kabupaten:   rekalkulasi.area.kota,
              provinsi:    rekalkulasi.area.provinsi,
              kodepos:     rekalkulasi.area.kodePos,
              ekspedisi:   rekalkulasi.ekspedisi,
              ongkirAsli:  rekalkulasi.ongkirAsli,
              ongkirPromo: rekalkulasi.ongkirPromo,
              feeCOD:      rekalkulasi.feeCOD,
              harga:       rekalkulasi.harga,
            };
            await sbPatch('customers', `?id=eq.${customer.id}`, { alamat: al })
              .catch(e => console.error('[ORDER_CONFIRMED] Gagal save customer.alamat fallback:', e.message));
            customer.alamat = al;
          }
        } else {
          console.warn(`[ORDER_CONFIRMED] ⚠️ hitungOngkir gagal untuk "${wilayahLabel}" — area lokal dipakai, ongkir tetap 0`);
        }
      }
    }

    // Fallback area: ongkir state → customers.alamat (skip kalau conflict) → area lokal (wilayah_id) → parse wilayah string
    let area = ongkirData?.area?.kecamatan ? ongkirData.area
             : (!conflictAlamat && custAlamat?.kecamatan) ? {
                 kelurahan: custAlamat.kelurahan || '',
                 kecamatan: custAlamat.kecamatan || '',
                 kota:      custAlamat.kabupaten || '',
                 provinsi:  custAlamat.provinsi  || '',
                 kodePos:   custAlamat.kodepos   || '',
               }
             : localAreaFallback ? {
                 kelurahan: localAreaFallback.kelurahan || '',
                 kecamatan: localAreaFallback.kecamatan || '',
                 kota:      localAreaFallback.kabupaten || '',
                 provinsi:  localAreaFallback.provinsi  || '',
                 kodePos:   '',
               }
             : {};

    // Fallback terakhir: parse dari state.wilayah string (format: "kelurahan, kecamatan, kabupaten, provinsi")
    if (!area.kecamatan && (latestState.wilayah || convState.wilayah)) {
      const wStr = latestState.wilayah || convState.wilayah;
      const wParts = wStr.split(',').map(s => s.trim()).filter(Boolean);
      if (wParts.length >= 3) {
        // Cari match di DB lokal untuk data yang akurat
        const wMatch = await cariWilayah(wStr, 1).catch(() => []);
        if (wMatch.length) {
          area = { kelurahan: wMatch[0].kelurahan || '', kecamatan: wMatch[0].kecamatan || '', kota: wMatch[0].kabupaten || '', provinsi: wMatch[0].provinsi || '', kodePos: '' };
          console.log(`[ORDER_CONFIRMED] Area dari state.wilayah DB: ${wMatch[0].kecamatan}, ${wMatch[0].kabupaten}`);
        } else {
          // Fallback: parse langsung dari string
          area = { kelurahan: wParts[0] || '', kecamatan: wParts[1] || '', kota: wParts[2] || '', provinsi: wParts[3] || '', kodePos: '' };
          console.log(`[ORDER_CONFIRMED] Area dari state.wilayah string: ${wParts[1]}, ${wParts[2]}`);
        }
      }
    }

    // Safeguard: area masih kosong → re-fetch customer alamat dari DB
    if (!area.kecamatan && customer?.id) {
      try {
        const freshCust = await sbGet('customers', `?id=eq.${customer.id}&select=alamat&limit=1`);
        const ca = freshCust[0]?.alamat || {};
        if (ca.kecamatan) {
          area = { kelurahan: ca.kelurahan || '', kecamatan: ca.kecamatan || '', kota: ca.kabupaten || '', provinsi: ca.provinsi || '', kodePos: ca.kodepos || '' };
          console.log(`[ORDER_CONFIRMED] Area dari re-fetch customer: ${ca.kecamatan}, ${ca.kabupaten}`);
        }
      } catch(_) {}
    }
    if (!area.kecamatan) console.warn(`[ORDER_CONFIRMED] ⚠️ Area masih kosong setelah semua fallback — konfirmasi tanpa area detail`);

    const metode      = orderDataParsed.metode  || latestState.metode_bayar || 'COD';
    // qty: prioritas ORDER_DATA > state.qty > convState.qty > paketPrioritas > fallback 1
    // orderDataParsed.qty bisa null kalau AI ga nulis qty di marker
    const paketPrio   = (product?.harga_bundling || []).find(p => p.prioritas);
    // Safeguard: kalau AI nulis qty=1 tapi produk punya paketPrio (misal 3 box) dan customer ga pernah bilang qty eksplisit → pakai paketPrio
    let _orderQty = orderDataParsed.qty;
    if (_orderQty === 1 && paketPrio?.qty > 1 && !latestState.qty && !convState.qty) {
      console.log(`[ORDER_CONFIRMED] ⚠️ AI wrote qty=1 tapi paketPrio=${paketPrio.qty} & customer ga pilih qty eksplisit → override ke paketPrio`);
      _orderQty = null; // biarkan fallback ke paketPrio
    }
    const qty         = parseInt(_orderQty || latestState.qty || convState.qty || paketPrio?.qty || 1) || 1;
    if (paketPrio) console.log(`[ORDER_CONFIRMED] qty=${qty} (paketPrio=${paketPrio.qty}, orderData=${orderDataParsed.qty}, state=${latestState.qty || convState.qty})`);
    const alamat      = orderDataParsed.alamat  || latestState.alamat       || '-';
    const isCOD       = metode.toLowerCase() !== 'transfer';

    // Resolve harga bundling sesuai qty yang confirmed (lebih akurat dari ongkirData.harga yg dihitung saat WILAYAH_OK)
    let harga         = resolveHargaBundling(product, qty) || ongkirData?.harga || custAlamat?.harga || product?.harga || 0;

    // ── Recalculate ongkir jika qty berubah (diskon ongkir per qty bisa beda) ──
    // Ongkir di state dihitung saat wilayah dikonfirmasi — qty saat itu mungkin berbeda
    // Cek 2 kondisi: (1) harga produk berubah (bundling beda), (2) qty berubah dari yg dipakai hitungOngkir
    const ongkirQtyLama = ongkirData?.harga || 0;
    const ongkirQtyUsed = ongkirData?._ongkirQty || 0;
    const qtyBerubah    = ongkirQtyUsed > 0 && ongkirQtyUsed !== qty;
    if (ongkirData && product && (harga !== ongkirQtyLama || qtyBerubah) && (convState.wilayah_data || convState.wilayah || latestState.wilayah)) {
      try {
        console.log(`[ORDER_CONFIRMED] Ongkir re-calc needed: harga=${harga} vs lama=${ongkirQtyLama}, qty=${qty} vs ongkirQty=${ongkirQtyUsed}`);
        const wilayahInput = latestState.wilayah_data || convState.wilayah_data || latestState.wilayah || convState.wilayah;
        const freshOngkir = await hitungOngkir(wilayahInput, product, qty, userMngAreaId);
        if (freshOngkir) {
          ongkirData = freshOngkir;
          console.log(`[ORDER_CONFIRMED] Ongkir re-calc qty=${qty}: asli ${freshOngkir.ongkirAsli} promo ${freshOngkir.ongkirPromo}`);
        }
      } catch(e) { console.error('[ORDER_CONFIRMED] Ongkir re-calc error:', e.message); }
    }

    // ── COD-safe courier selection ──
    // Kalau COD, pakai codEkspedisi (kurir termurah yg bisa COD) dari hitungOngkir
    // Kalau Transfer, pakai ekspedisi termurah overall
    let ekspedisi, ongkirAsli, ongkirPromo;

    // Wilayah tidak bisa COD → jangan bikin konfirmasi COD, arahkan Transfer
    const tolakCOD = async () => {
      const noCodMsg = `${awalanTanpaCOD(!!convState.cod_blacklist || !!convState.ongkir?.cod_blacklist)}\n\nKakak bisa order dengan metode *Transfer* ya. Apakah kakak mau lanjut dengan Transfer?`;
      const { wamid: wamid_nocod } = await sendWA(waSession, reply_jid, noCodMsg).catch(() => ({}));
      await saveMessage(conversation.id, 'ai', noCodMsg, wamid_nocod);
      await updateConvState(conversation.id, { metode_bayar: null, cod_not_available: true });
      return { earlyReturn: { ok: true, action: 'cod_not_available' }, reply };
    };

    if (isCOD && ongkirData?.cod_available === false) {
      // codEkspedisi tetap terisi kurir biasa walau tidak ada kurir COD — jadi cek cod_available dulu
      console.log(`[ORDER_CONFIRMED] ⚠️ COD dipilih tapi wilayah tidak bisa COD (cod_available=false) — arahkan Transfer`);
      return tolakCOD();
    }

    if (isCOD && ongkirData?.codEkspedisi) {
      // Pakai kurir COD dari hitungOngkir
      ekspedisi   = ongkirData.codEkspedisi;
      ongkirAsli  = ongkirData.codOngkirAsli  || ongkirData.ongkirAsli  || custAlamat?.ongkirAsli  || 0;
      ongkirPromo = ongkirData.codOngkirPromo || ongkirData.ongkirPromo || custAlamat?.ongkirPromo || 0;
      if (ekspedisi !== ongkirData.ekspedisi) {
        console.log(`[ORDER_CONFIRMED] COD pakai ${ekspedisi} (bukan ${ongkirData.ekspedisi} yg ga support COD)`);
      }
    } else if (isCOD && ongkirData?.allRates?.length) {
      // Fallback: codEkspedisi belum ada (data lama), cari dari allRates
      ekspedisi   = ongkirData.ekspedisi || custAlamat?.ekspedisi || 'KURIR';
      ongkirAsli  = ongkirData.ongkirAsli  || custAlamat?.ongkirAsli  || 0;
      ongkirPromo = ongkirData.ongkirPromo || custAlamat?.ongkirPromo || 0;
      const currentRate = ongkirData.allRates.find(r => r.nama.toLowerCase() === ekspedisi.toLowerCase());
      if (currentRate && !currentRate.cod_supported) {
        const codRates = ongkirData.allRates.filter(r => r.cod_supported).sort((a, b) => a.ongkir - b.ongkir);
        if (codRates.length) {
          console.log(`[ORDER_CONFIRMED] ⚠️ ${ekspedisi} tidak support COD → switch ke ${codRates[0].nama}`);
          ekspedisi   = codRates[0].nama;
          ongkirAsli  = codRates[0].ongkir;
          ongkirPromo = codRates[0].ongkirPromo;
        } else {
          // Tidak ada kurir yang bisa COD → arahkan Transfer
          console.log(`[ORDER_CONFIRMED] ⚠️ Tidak ada kurir yang support COD — arahkan Transfer`);
          return tolakCOD();
        }
      }
    } else {
      // Transfer atau tidak ada data ongkir
      ekspedisi   = ongkirData?.ekspedisi   || custAlamat?.ekspedisi   || 'KURIR';
      ongkirAsli  = ongkirData?.ongkirAsli  || custAlamat?.ongkirAsli  || 0;
      ongkirPromo = ongkirData?.ongkirPromo || custAlamat?.ongkirPromo || 0;
    }

    const ekspLabel = ekspedisi.toUpperCase();

    // ── Apply voucher discount (kalau customer punya active_voucher) ──
    const activeVoucher = latestState.active_voucher;
    let ongkirBeforeVoucher = ongkirPromo;
    let hargaBeforeVoucher = harga;
    if (activeVoucher?.disc && activeVoucher.disc.type !== 'none' && activeVoucher.disc.type !== 'hadiah_produk' && activeVoucher.disc.type !== 'voucher_manual') {
      // Apply diskon ongkir
      ongkirPromo = applyVoucherToOngkir(ongkirPromo, activeVoucher.prize_name);
      if (ongkirBeforeVoucher !== ongkirPromo) {
        console.log(`[ORDER_CONFIRMED] Voucher ${activeVoucher.code} ongkir: ${ongkirBeforeVoucher} → ${ongkirPromo} (${activeVoucher.prize_name})`);
      }
      // Apply diskon produk
      harga = applyVoucherToHarga(harga, activeVoucher.prize_name);
      if (hargaBeforeVoucher !== harga) {
        console.log(`[ORDER_CONFIRMED] Voucher ${activeVoucher.code} harga: ${hargaBeforeVoucher} → ${harga} (${activeVoucher.prize_name})`);
      }
    }

    // Recalculate feeCOD pakai harga bundling yang benar — Transfer selalu 0
    const feeCODCalc  = isCOD ? Math.ceil((harga + ongkirPromo) * 0.03) : 0;
    const feeCOD      = isCOD ? (feeCODCalc || ongkirData?.feeCOD || custAlamat?.feeCOD || 0) : 0;

    // ── Race condition guard: re-fetch state terbaru dari DB sebelum nulis order_snapshot ──
    // Kalau request lain sudah set awaiting_order_confirm = true, skip supaya tidak overwrite
    const freshConv = await sbGet('conversations', `?id=eq.${conversation.id}&select=state&limit=1`);
    const freshState = freshConv[0]?.state || {};
    if (freshState.awaiting_order_confirm) {
      console.log(`[ORDER_CONFIRMED] Race guard — awaiting_order_confirm sudah true, skip ORDER_CONFIRMED tapi tetap kirim reply (conv ${conversation.id})`);
      // Strip tag ORDER_CONFIRMED, kirim reply bersih ke customer (jangan silent)
      const replyClean = (reply || rawReply || '').replace(/\[ORDER_CONFIRMED\]/g, '').replace(/\[ORDER_DATA:[^\]]+\]/g, '').trim();
      if (replyClean) {
        const { wamid: wamid_race } = await sendWA(waSession, reply_jid, replyClean).catch(() => ({}));
        await saveMessage(conversation.id, 'ai', replyClean, wamid_race);
      }
      return { earlyReturn: { ok: true, action: 'order_confirm_race_skipped_with_reply' }, reply };
    }

    // Simpan area & ekspedisi yang sudah confirmed ke ongkir state agar tersimpan permanen di Supabase
    const confirmedOngkir = { ...ongkirData, area, ekspedisi, harga, ongkirAsli, ongkirPromo, feeCOD };
    const totalOrder      = isCOD ? harga + ongkirPromo + feeCOD : harga + ongkirPromo;
    const orderSnapshot   = { alamat, area, qty, metode, ekspedisi, harga, ongkirAsli, ongkirPromo, feeCOD, total: totalOrder, keluhan: orderDataParsed.keluhan || latestState.keluhan || '' };
    await updateConvState(conversation.id, {
      awaiting_order_confirm: true,
      order_confirmed_at: new Date().toISOString(),
      confirm_fu_stage: 0,
      ongkir: confirmedOngkir,
      order_snapshot: orderSnapshot,
    });

    // ── Kirim konfirmasi ke customer (belum tutup — tunggu customer konfirmasi) ──
    try {
      let confirmMsg = buildCustomerConfirmMsg({
        customer, alamat, area, qty,
        productNama: product?.nama,
        satuan: product?.satuan,
        isCOD, ekspLabel,
        harga, ongkirAsli, ongkirPromo, feeCOD,
        rekening: !isCOD ? userRekening : null,
      });
      // Tambah info voucher kalau ada
      if (activeVoucher?.code) {
        const hematOngkir = ongkirBeforeVoucher - ongkirPromo;
        const hematHarga = hargaBeforeVoucher - harga;
        const hematParts = [];
        if (hematOngkir > 0) hematParts.push(`hemat Rp ${hematOngkir.toLocaleString('id-ID')} ongkir`);
        if (hematHarga > 0) hematParts.push(`hemat Rp ${hematHarga.toLocaleString('id-ID')} harga produk`);
        if (hematParts.length) {
          confirmMsg = confirmMsg.replace('Sudah bener kak?', `🎫 *Voucher ${activeVoucher.code}*: ${hematParts.join(' + ')}!\n\nSudah bener kak?`);
        }
      }
      const { wamid: wamid_cm } = await sendWA(waSession, reply_jid, confirmMsg).catch(()=>({}));
      await saveMessage(conversation.id, 'ai', confirmMsg, wamid_cm);
      console.log(`Konfirmasi pesanan terkirim ke customer ${wa_number} — menunggu konfirmasi`);
    } catch(e) {
      console.error('Send konfirmasi ke customer error:', e.message);
    }

    // Jangan lanjut kirim reply Claude — pesan konfirmasi sudah cukup
    return { earlyReturn: { ok: true, action: 'order_confirm_sent' }, reply };
  }

  } catch (processingErr) {
    // Safety net: processing gagal (ongkir/marker/guard error) → tetap kirim reply apa adanya
    console.error(`[safety-net] Processing error, kirim reply apa adanya: ${processingErr.message}`);
    reply = _safeReply || rawReply;
  }

  return { earlyReturn: null, reply, rawReply };
}

/**
 * Pembungkus: tangani penanda [KIRIM_FOTO] sebelum & sesudah proses marker lain.
 * - Penanda dibuang dari rawReply SEBELUM diproses, jadi tidak ada jalur kirim
 *   (termasuk jalur internal yang kirim sendiri) yang membawa penanda ke customer.
 * - Kalau panggilan Claude kedua di dalam proses (mis. setelah ongkir) juga menulis
 *   penanda, ikut dibuang dari reply akhir dan tetap dihitung.
 * @returns {{ earlyReturn, reply, rawReply, kirimFoto: boolean }}
 */
async function processMarkers(args) {
  const rawAwal = args.rawReply || '';
  let kirimFoto = adaPenandaFoto(rawAwal);
  const hasil = await processMarkersInti({ ...args, rawReply: hapusPenandaFoto(rawAwal) });
  if (adaPenandaFoto(hasil.reply) || adaPenandaFoto(hasil.rawReply)) kirimFoto = true;
  if (kirimFoto) console.log('[FOTO] AI menulis penanda [KIRIM_FOTO]');
  return {
    ...hasil,
    reply: hapusPenandaFoto(hasil.reply),
    rawReply: hapusPenandaFoto(hasil.rawReply),
    kirimFoto,
  };
}

module.exports = { processMarkers };
