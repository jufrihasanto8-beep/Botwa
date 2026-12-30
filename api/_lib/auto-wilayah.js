/**
 * Auto-resolve wilayah & ongkir sebelum call Claude.
 * - Auto-search wilayah dari pesan customer (via tabel lokal wilayah_id)
 * - Auto-trigger ongkir jika customer konfirmasi wilayah
 * - Qty change recalc
 * - Metode bayar hint injection
 *
 * Extracted from webhook-baileys.js for maintainability.
 */

const { sbGet, sbPatch } = require('./helpers');
const { extractLokasiHaiku, aiMatchKelurahan, bacaAlamatDetailHaiku } = require('./ai');
const { updateConvState } = require('./customer');
const { ambilDesaTeks, wilayahStr: fmtWilayahMatcher } = require('./wilayah-matcher');
const { cariWilayah, hitungOngkir, validateWilayahDB, formatWilayah, getKelurahanByKecamatan, cleanKelInput, isConfirmation, containsConfirmation, isAlamatLengkap, ALAMAT_DETAIL_RE, PATOKAN_RE, utamakanSamaPersis } = require('./wilayah');
const { extractProposedWilayah } = require('./media');
const { isNoCOD } = require('./no-cod');
const { buildQtyChangeInjeksi } = require('./prompt-builder');
const { sudahClosingAktif } = require('./repeat-order');

const _normKec = s => String(s || '').toLowerCase().replace(/^(kec\.?|kecamatan)\s*/i, '').replace(/[^a-z0-9]/g, '');

/**
 * pending_kecamatan dianggap basi kalau kelurahan sudah resolved di ongkir/wilayah_data
 * untuk kecamatan yang sama (atau pending tanpa kecamatan). Kasus: ongkir resolve lewat
 * jalur auto-load/refresh yang tidak clear pending_kecamatan → bot tanya desa terus.
 */
function isPendingKecStale(convState) {
  const pk = convState?.pending_kecamatan;
  if (!pk) return false;
  const kelResolved = convState.ongkir?.area?.kelurahan || convState.wilayah_data?.kelurahan;
  if (!kelResolved) return false;
  const kecResolved = convState.ongkir?.area?.kecamatan || convState.wilayah_data?.kecamatan;
  if (!pk.kecamatan || !kecResolved) return true;
  return _normKec(pk.kecamatan) === _normKec(kecResolved);
}

/** Hapus pending_kecamatan yang basi dari state (mutasi convState + simpan DB). */
async function clearStalePendingKec(conversation, convState) {
  if (!isPendingKecStale(convState)) return false;
  console.log(`[pendingKec] Clear basi: pending=${convState.pending_kecamatan?.kecamatan} kelurahan resolved=${convState.ongkir?.area?.kelurahan || convState.wilayah_data?.kelurahan}`);
  convState.pending_kecamatan = null;
  await updateConvState(conversation.id, { pending_kecamatan: null }).catch(e => console.error('[pendingKec] Gagal clear:', e.message));
  return true;
}

const ALAMAT_DETAIL_MAX_TRIES = 3; // berhenti baca setelah 3 balasan berturut-turut bukan alamat

/**
 * Baca alamat detail (jalan/RT/dusun/patokan) dari pesan customer & simpan ke customers.alamat.jalan.
 * Haiku 4.5 hanya dipanggil kalau:
 *  (a) bot lagi nunggu alamat detail (state.waiting_for_alamat_detail), ATAU
 *  (b) jalan belum tersimpan & pesan customer jelas berisi alamat (kata geo + jalan/dusun/RT/patokan)
 * Kalau Haiku gagal → fallback regex (simpan pesan apa adanya kalau ada kata alamat/patokan).
 *
 * Mutates: convState, customer
 * @returns {Promise<string|null>} detail yang tersimpan, atau null
 */
async function bacaAlamatDetail({ message, convState, conversation, customer, aiKey, aiBase, aiFallback = null, sumber = 'chat' }) {
  const text = String(message || '').trim();
  if (!text || text.length < 4 || text.length > 500) return null;
  if (/^\[SISTEM/i.test(text)) return null;
  if (sudahClosingAktif(convState)) return null; // repeat order (order lama sudah beres) tetap dibaca
  if (isConfirmation(text)) return null;

  const sudahAdaJalan = isAlamatLengkap(customer?.alamat, '', [convState.ongkir?.area, convState.wilayah_data]);
  const waiting = !!convState.waiting_for_alamat_detail;
  const adaKataDetail = ALAMAT_DETAIL_RE.test(text) || PATOKAN_RE.test(text);
  const hasGeoKeyword = /\b(kec\.?|kab\.?|kel\.?|desa|ds\.?|kecamatan|kabupaten|kelurahan|provinsi|kota)\b/i.test(text);
  // (b) alamat pertama dari customer / form: hanya kalau jelas berisi detail
  const alamatPertama = !sudahAdaJalan && (sumber === 'form' ? adaKataDetail : (adaKataDetail && hasGeoKeyword));

  if (!waiting && !alamatPertama) return null;
  if (waiting && sudahAdaJalan && sumber !== 'form') {
    // Sudah ada detail tersimpan → matikan flag, tidak perlu panggil Haiku
    convState.waiting_for_alamat_detail = false;
    await updateConvState(conversation.id, { waiting_for_alamat_detail: false, alamat_detail_tries: 0 }).catch(() => {});
    return null;
  }

  const wilayahStr = convState.wilayah
    || [convState.ongkir?.area?.kelurahan, convState.ongkir?.area?.kecamatan, convState.ongkir?.area?.kota].filter(Boolean).join(', ');

  let detail = null;
  let detailDinilaiHaiku = false;
  const hasil = await bacaAlamatDetailHaiku(text, { wilayah: wilayahStr }, aiKey, aiBase, aiFallback).catch(() => null);
  if (hasil) {
    console.log(`[bacaAlamat] Haiku (${sumber}) "${text.slice(0, 60)}" →`, JSON.stringify(hasil));
    if (hasil.is_alamat) { detail = hasil.detail; detailDinilaiHaiku = true; }
  } else if (adaKataDetail && !/\?\s*$/.test(text)) {
    // Fallback regex: Haiku gagal tapi pesan jelas berisi kata alamat/patokan
    detail = text.replace(/\s+/g, ' ').slice(0, 200);
    console.log(`[bacaAlamat] Haiku gagal → fallback regex simpan: "${detail.slice(0, 60)}"`);
  }

  if (!detail) {
    if (waiting) {
      const tries = (parseInt(convState.alamat_detail_tries) || 0) + 1;
      const upd = tries >= ALAMAT_DETAIL_MAX_TRIES
        ? { waiting_for_alamat_detail: false, alamat_detail_tries: 0 }
        : { alamat_detail_tries: tries };
      Object.assign(convState, upd);
      await updateConvState(conversation.id, upd).catch(() => {});
    }
    return null;
  }

  // Simpan ke customers.alamat.jalan (merge, tidak hapus wilayah/ongkir)
  if (customer?.id) {
    // jalan_detail_ok: detail ini jawaban customer waktu bot nanya alamat detail & Haiku menilainya
    // alamat detail → isAlamatLengkap percaya walau tanpa kata Jl/RT/patokan (cegah nanya berulang-ulang)
    const alamatBaru = { ...(customer.alamat || {}), jalan: detail, jalan_detail_ok: (waiting && detailDinilaiHaiku) ? detail : null };
    await sbPatch('customers', `?id=eq.${customer.id}`, { alamat: alamatBaru })
      .catch(e => console.error('[bacaAlamat] Gagal save customer.alamat:', e.message));
    customer.alamat = alamatBaru;
  }
  // state.alamat = detail + wilayah (kecuali detail sudah memuat kecamatannya)
  const kecRef = (convState.ongkir?.area?.kecamatan || wilayahStr.split(',')[1] || '').trim().toLowerCase();
  const alamatState = wilayahStr && !(kecRef && detail.toLowerCase().includes(kecRef))
    ? `${detail}, ${wilayahStr}`
    : detail;
  const upd = { alamat: alamatState, waiting_for_alamat_detail: false, alamat_detail_tries: 0 };
  Object.assign(convState, upd);
  await updateConvState(conversation.id, upd).catch(e => console.error('[bacaAlamat] Gagal save state:', e.message));
  console.log(`[bacaAlamat] ✅ Alamat detail tersimpan (${sumber}): "${detail}"`);
  return detail;
}

/**
 * Pre-Claude wilayah resolution: search wilayah, trigger ongkir, inject hints.
 *
 * Mutates: history (push), convState, customer
 * @returns {{ pendingKecResolvedWilayah, precomputedOngkir, precomputedFirst, autoOngkirResult }}
 */
async function resolveWilayahPreClaude({
  message, convState, conversation, customer, product,
  history, aiKey, aiBase, aiFallback = null, userMngAreaId, userRekening, wa_number,
}) {
  let pendingKecResolvedWilayah = null;
  let precomputedOngkir = null;
  let precomputedFirst  = null;
  let autoOngkirResult = null;
  let proposedWilayah = convState.proposed_wilayah;

  // Default qty: state > paketPrioritas > 1 — dipakai di semua hitungOngkir calls
  const _defaultPaketPrio = (product?.harga_bundling || []).find(p => p.prioritas);
  const defaultQty = parseInt(convState.qty) || _defaultPaketPrio?.qty || 1;

  // Bersihkan pending_kecamatan basi (kelurahan sudah resolved) — fix chat yang sudah nyangkut
  await clearStalePendingKec(conversation, convState);

  // ── Saran wilayah dari pencocok alamat (AI belum cukup yakin untuk mengunci sendiri) ──
  // Bot sudah tanya "alamatnya masuk Kec. X ya kak?" → customer bilang benar → kunci & hitung total.
  const saran = convState.saran_wilayah;
  if (saran?.kecamatan && saran?.kabupaten && !convState.ongkir && !convState.wilayah_data && message) {
    const n = v => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const lastAi = [...(history || [])].reverse().find(h => h.role === 'assistant');
    const botBaruTanyaSaran = typeof lastAi?.content === 'string' && n(lastAi.content).includes(n(saran.kecamatan));
    const msgLower = message.toLowerCase().replace(/[.,!?]+/g, ' ').trim();
    const menolak = /\b(bukan|salah|tidak|nggak|ngga|enggak|engga|gak|ga|beda)\b/.test(msgLower);
    const setuju = isConfirmation(message) || (containsConfirmation(message) && message.length <= 40);
    if (botBaruTanyaSaran && setuju && !menolak) {
      const desaTeks = saran.kelurahan ? '' : ambilDesaTeks(convState.form_alamat || '');
      const wd = {
        kelurahan: saran.kelurahan || desaTeks,
        kecamatan: saran.kecamatan, kabupaten: saran.kabupaten, provinsi: saran.provinsi || '',
        ...(saran.kelurahan ? {} : { kelurahan_di_luar_db: true }),
      };
      const hasil = await hitungOngkir(wd, product, defaultQty, userMngAreaId).catch(() => null);
      const wilayahTxt = fmtWilayahMatcher(wd);
      const stateUpdate = {
        wilayah_data: wd, wilayah: wilayahTxt, saran_wilayah: null,
        waiting_for_location: false, proposed_wilayah: null, pending_kecamatan: null,
        wilayah_data_partial: null, wilayah_missing: null, wilayah_candidates: null,
        ...(hasil ? { ongkir: hasil } : {}),
      };
      await updateConvState(conversation.id, stateUpdate);
      Object.assign(convState, stateUpdate);
      if (hasil) autoOngkirResult = { wilayah: wilayahTxt, hasil };
      if (customer?.id) {
        const alamatBaru = { ...(customer.alamat || {}), kelurahan: wd.kelurahan, kecamatan: wd.kecamatan, kabupaten: wd.kabupaten, provinsi: wd.provinsi };
        await sbPatch('customers', `?id=eq.${customer.id}`, { alamat: alamatBaru }).catch(() => {});
        customer.alamat = alamatBaru;
      }
      console.log(`[saranWilayah] Customer setuju → ${wilayahTxt}${hasil ? ' + ongkir' : ' (ongkir gagal)'}`);
    } else if (botBaruTanyaSaran && menolak) {
      await updateConvState(conversation.id, { saran_wilayah: null, waiting_for_location: true });
      convState.saran_wilayah = null;
      convState.waiting_for_location = true;
      console.log(`[saranWilayah] Customer menolak saran ${saran.kecamatan} → tanya ulang`);
    }
  }

  // ── WEBHOOK-LEVEL: Auto-search wilayah via tabel lokal wilayah_id ──
  // Kelurahan di ongkir sudah terisi → pending_kecamatan tidak dihitung lagi (cegah search ulang tiap pesan)
  const kelurahanBelumTerisi = !convState.ongkir?.area?.kelurahan || (convState.pending_kecamatan && !isPendingKecStale(convState));
  // Sinyal jelas: pesan customer mengandung kata geo eksplisit (kec, kab, desa, jalan, dll)
  const hasGeoKeyword = /\b(kec\.?|kab\.?|kel\.?|desa|ds\.?|jl\.?|jalan|rt\s*\d|rw\s*\d|kodepos|kode\s*pos|kecamatan|kabupaten|kelurahan|provinsi)\b/i.test(message);
  // Guard: kalau waiting_for_location tapi pesan jelas bukan wilayah, skip search
  const isObviouslyNotWilayah = convState.waiting_for_location && !hasGeoKeyword && !convState.pending_kecamatan &&
    /^(masih|sudah|udah|belum|tidak|ga|gak|nggak|engga|lagi|lama|baru|iya|ya|ok|oke|baik|makasih|terima|harga|mahal|murah|berapa|kapan|gimana|bagaimana)\b/i.test(message);
  const perluSearchWilayah = (!convState.wilayah || kelurahanBelumTerisi) && (
    convState.pending_kecamatan ||          // lagi narrowing kelurahan
    (convState.waiting_for_location && !isObviouslyNotWilayah) || // bot lagi nanya alamat, tapi bukan jawaban non-geo
    hasGeoKeyword                           // customer langsung kirim alamat dgn kata geo
  );

  if (perluSearchWilayah && message.length >= 3 && message.length <= 300 && !isConfirmation(message)) {
    try {
      const pendingKec = convState.pending_kecamatan;
      let hasil = []; // default kosong: jalur "__resolved__" tidak mengisi hasil

      // Pesan panjang (>80 char): pakai Haiku extract dulu, baru search dengan term terstruktur
      let haikuExtracted = null;
      if (message.length > 80 && hasGeoKeyword) {
        haikuExtracted = await extractLokasiHaiku(message, aiKey, aiBase, aiFallback).catch(() => null);
        console.log(`[wilayah] Long msg Haiku extract:`, haikuExtracted);
        // Jika Haiku berhasil extract kelurahan+kecamatan, coba validate langsung
        if (haikuExtracted?.kecamatan) {
          const validasi = await validateWilayahDB(haikuExtracted);
          if (validasi.valid) {
            // Langsung resolve — semua data ada
            const wd = validasi.row;
            const wilayahStr = `${wd.kelurahan}, ${wd.kecamatan}, ${wd.kabupaten}, ${wd.provinsi}`;
            if (customer?.id) {
              const alamatArea = { ...(customer.alamat || {}), kelurahan: wd.kelurahan, kecamatan: wd.kecamatan, kabupaten: wd.kabupaten, provinsi: wd.provinsi };
              await sbPatch('customers', `?id=eq.${customer.id}`, { alamat: alamatArea }).catch(() => {});
              customer.alamat = alamatArea;
            }
            await updateConvState(conversation.id, { wilayah: wilayahStr, wilayah_data: wd, pending_kecamatan: null, proposed_wilayah: null, waiting_for_location: false, wilayah_missing: null, wilayah_candidates: null, wilayah_data_partial: null });
            convState.wilayah = wilayahStr;
            convState.wilayah_data = wd;
            convState.pending_kecamatan = null;
            convState.waiting_for_location = false;
            convState.wilayah_missing = null;
            convState.wilayah_candidates = null;
            convState.wilayah_data_partial = null;

            const ho = await hitungOngkir(wd, product, defaultQty, userMngAreaId).catch(() => null);
            if (ho) {
              await updateConvState(conversation.id, { ongkir: ho });
              convState.ongkir = ho;
              if (customer?.id) {
                const al = { ...(customer.alamat || {}), kodepos: ho.area?.kodePos || '', ekspedisi: ho.ekspedisi, ongkirAsli: ho.ongkirAsli, ongkirPromo: ho.ongkirPromo, feeCOD: ho.feeCOD, harga: ho.harga };
                await sbPatch('customers', `?id=eq.${customer.id}`, { alamat: al }).catch(() => {});
                customer.alamat = al;
              }
              precomputedOngkir = ho;
              precomputedFirst = wd;
            } else {
              pendingKecResolvedWilayah = wilayahStr;
              history.push({ role: 'user', content: `[SISTEM] Wilayah: ${wilayahStr}. Konfirmasi ke customer dan tulis [WILAYAH_OK:${wilayahStr}] di akhir pesan.` });
            }
            console.log(`[wilayah] Long msg → langsung resolve: ${wilayahStr}`);
            // Skip sisa blok cariWilayah
            haikuExtracted = '__resolved__';
          }
        }
      }

      if (haikuExtracted === '__resolved__') {
        // Already resolved above, skip
      } else if (pendingKec?.kecamatan) {
        // Untuk pending_kecamatan + pesan panjang: extract kelurahan dari Haiku result
        let kwClean;
        if (haikuExtracted?.kelurahan) {
          kwClean = haikuExtracted.kelurahan.toLowerCase();
          console.log(`[pendingKec] Long msg: Haiku extracted kelurahan "${kwClean}"`);
        } else {
          kwClean = cleanKelInput(message);
        }

        const searchDiKec = async (kw) => {
          if (!kw || kw.length < 2) return [];
          const rows = await sbGet('wilayah_id',
            `?kelurahan=ilike.*${encodeURIComponent(kw)}*&kecamatan=ilike.${encodeURIComponent(pendingKec.kecamatan)}&kabupaten=ilike.${encodeURIComponent(pendingKec.kabupaten)}&select=kelurahan,kecamatan,kabupaten,provinsi&limit=5`
          ).catch(() => []);
          // Nama persis menang: "Jati" tidak boleh ikut menarik "Jatinegara Kaum"
          return utamakanSamaPersis(rows, 'kelurahan', kw);
        };

        let byKel = await searchDiKec(kwClean);

        if (!byKel.length && kwClean.length >= 5) {
          byKel = await searchDiKec(kwClean.slice(0, 5));
        }

        if (!byKel.length && kwClean.length >= 4) {
          byKel = await searchDiKec(kwClean.slice(0, 4));
        }

        // Fuzzy: match via subsequence
        if (!byKel.length && kwClean.length >= 4) {
          const allKel = await getKelurahanByKecamatan(pendingKec.kecamatan, pendingKec.kabupaten);
          const inp = kwClean.replace(/[^a-z0-9]/g, '');
          const isSubseq = (needle, hay) => {
            let ni = 0;
            for (let hi = 0; hi < hay.length && ni < needle.length; hi++) {
              if (needle[ni] === hay[hi]) ni++;
            }
            return ni === needle.length;
          };
          const match = allKel.find(kel => {
            const k = kel.toLowerCase().replace(/[^a-z0-9]/g, '');
            return isSubseq(inp, k) || k.startsWith(inp.slice(0, 4));
          });
          if (match) {
            byKel = await sbGet('wilayah_id',
              `?kelurahan=ilike.${encodeURIComponent(match)}&kecamatan=ilike.${encodeURIComponent(pendingKec.kecamatan)}&kabupaten=ilike.${encodeURIComponent(pendingKec.kabupaten)}&select=kelurahan,kecamatan,kabupaten,provinsi&limit=5`
            ).catch(() => []);
            console.log(`[pendingKec] Fuzzy match: "${kwClean}" → "${match}"`);
          }
        }

        // AI Match (Sonnet)
        if (!byKel.length) {
          const allKel = byKel.length ? [] : await getKelurahanByKecamatan(pendingKec.kecamatan, pendingKec.kabupaten);
          if (allKel.length > 0) {
            const aiMatch = await aiMatchKelurahan(message, allKel, pendingKec.kecamatan, pendingKec.kabupaten, aiKey, aiBase, aiFallback);
            if (aiMatch) {
              byKel = await sbGet('wilayah_id',
                `?kelurahan=ilike.${encodeURIComponent(aiMatch)}&kecamatan=ilike.${encodeURIComponent(pendingKec.kecamatan)}&kabupaten=ilike.${encodeURIComponent(pendingKec.kabupaten)}&select=kelurahan,kecamatan,kabupaten,provinsi&limit=5`
              ).catch(() => []);
            }
          }
        }

        hasil = byKel;
        if (byKel.length > 0) {
          console.log(`[pendingKec] "${message}" (clean:"${kwClean}") → ${byKel.length} hasil di ${pendingKec.kecamatan}`);
        } else {
          hasil = await cariWilayah(kwClean || message, 5);
        }
      } else {
        // Untuk pesan panjang, pakai Haiku-extracted terms agar search lebih akurat
        let kwGlobal;
        if (haikuExtracted?.kecamatan) {
          kwGlobal = [haikuExtracted.kelurahan, haikuExtracted.kecamatan, haikuExtracted.kabupaten].filter(Boolean).join(' ');
          console.log(`[wilayah] Long msg: search with Haiku terms "${kwGlobal}"`);
        } else {
          kwGlobal = cleanKelInput(message);
        }
        hasil = await cariWilayah(kwGlobal || message, 5);
      }

      if (hasil.length > 0) {
        const kecamatanUnik = [...new Set(hasil.map(r => `${r.kecamatan}||${r.kabupaten}`))];

        if (pendingKec?.kecamatan && hasil.length >= 1 && kecamatanUnik.length === 1) {
          const first = hasil[0];
          const wilayahKonfirm = `${first.kelurahan}, ${first.kecamatan}, ${first.kabupaten}, ${first.provinsi}`;

          if (customer?.id) {
            const alamatArea = {
              ...(customer.alamat || {}),
              kelurahan: first.kelurahan, kecamatan: first.kecamatan, kabupaten: first.kabupaten, provinsi: first.provinsi,
            };
            await sbPatch('customers', `?id=eq.${customer.id}`, { alamat: alamatArea })
              .catch(e => console.error('[pendingKec] Gagal save area:', e.message));
            customer.alamat = alamatArea;
          }

          await updateConvState(conversation.id, { wilayah: wilayahKonfirm, pending_kecamatan: null, proposed_wilayah: null, wilayah_missing: null, wilayah_candidates: null, wilayah_data_partial: null });
          convState.wilayah = wilayahKonfirm;
          convState.pending_kecamatan = null;
          convState.wilayah_missing = null;
          convState.wilayah_candidates = null;
          convState.wilayah_data_partial = null;

          const hasilOngkir = await hitungOngkir(wilayahKonfirm, product, defaultQty, userMngAreaId).catch(() => null);
          if (hasilOngkir) {
            await updateConvState(conversation.id, { ongkir: hasilOngkir, waiting_for_location: false });
            convState.ongkir = hasilOngkir;
            convState.waiting_for_location = false;

            if (customer?.id) {
              const alamatLengkap = {
                ...(customer.alamat || {}),
                kodepos: hasilOngkir.area?.kodePos || '',
                ekspedisi: hasilOngkir.ekspedisi, ongkirAsli: hasilOngkir.ongkirAsli,
                ongkirPromo: hasilOngkir.ongkirPromo, feeCOD: hasilOngkir.feeCOD, harga: hasilOngkir.harga,
              };
              await sbPatch('customers', `?id=eq.${customer.id}`, { alamat: alamatLengkap })
                .catch(e => console.error('[pendingKec] Gagal save ongkir:', e.message));
              customer.alamat = alamatLengkap;
            }

            precomputedOngkir = hasilOngkir;
            precomputedFirst  = first;
          } else {
            pendingKecResolvedWilayah = wilayahKonfirm;
            history.push({ role: 'user', content:
              `[SISTEM] Kelurahan: ${wilayahKonfirm}. Konfirmasi ke customer dan tulis [WILAYAH_OK:${wilayahKonfirm}] di akhir pesan.`
            });
          }
          console.log(`[pendingKec] Kelurahan confirmed & saved: ${first.kelurahan}, ${first.kecamatan}`);

        } else if (kecamatanUnik.length === 1) {
          const first = hasil[0];
          const kelurahanList = await getKelurahanByKecamatan(first.kecamatan, first.kabupaten);

          if (kelurahanList.length <= 1) {
            const wKonfirm = `${first.kelurahan}, ${formatWilayah(first)}`;
            if (customer?.id) {
              const alamatArea = { ...(customer.alamat||{}), kelurahan:first.kelurahan, kecamatan:first.kecamatan, kabupaten:first.kabupaten, provinsi:first.provinsi };
              await sbPatch('customers',`?id=eq.${customer.id}`,{alamat:alamatArea}).catch(()=>{});
              customer.alamat = alamatArea;
            }
            await updateConvState(conversation.id, { wilayah: wKonfirm, pending_kecamatan: null, proposed_wilayah: null, wilayah_missing: null, wilayah_candidates: null, wilayah_data_partial: null });
            convState.wilayah = wKonfirm;
            convState.pending_kecamatan = null;
            convState.wilayah_missing = null;
            convState.wilayah_candidates = null;
            convState.wilayah_data_partial = null;
            const ho = await hitungOngkir(wKonfirm, product, defaultQty, userMngAreaId).catch(()=>null);
            if (ho) {
              await updateConvState(conversation.id, { ongkir: ho });
              convState.ongkir = ho;
              if (customer?.id) {
                const al = { ...(customer.alamat||{}), kodepos:ho.area?.kodePos||'', ekspedisi:ho.ekspedisi, ongkirAsli:ho.ongkirAsli, ongkirPromo:ho.ongkirPromo, feeCOD:ho.feeCOD, harga:ho.harga };
                await sbPatch('customers',`?id=eq.${customer.id}`,{alamat:al}).catch(()=>{});
                customer.alamat = al;
              }
              precomputedOngkir = ho;
              precomputedFirst  = first;
            } else {
              pendingKecResolvedWilayah = wKonfirm;
              history.push({ role:'user', content: `[SISTEM] Wilayah: ${wKonfirm}. Konfirmasi ke customer dan tulis [WILAYAH_OK:${wKonfirm}] di akhir pesan.` });
            }
          } else {
            // Untuk pesan panjang, cleanKelInput menghasilkan noise. Pakai Haiku-extracted kelurahan jika ada
            const kwCleanGlobal = (haikuExtracted?.kelurahan) ? haikuExtracted.kelurahan.toLowerCase() : cleanKelInput(message);
            const autoMatchKel = kelurahanList.find(kel => {
              const kelN = kel.toLowerCase().replace(/[^a-z0-9]/g, '');
              const kwN  = kwCleanGlobal.replace(/[^a-z0-9]/g, '');
              return kelN === kwN || kelN.startsWith(kwN) || kwN.startsWith(kelN);
            });

            if (autoMatchKel) {
              const wKonfirm = `${autoMatchKel}, ${first.kecamatan}, ${first.kabupaten}, ${first.provinsi}`;
              console.log(`[autoMatchKel] keyword "${kwCleanGlobal}" → kelurahan "${autoMatchKel}" di Kec. ${first.kecamatan}`);
              if (customer?.id) {
                const alamatArea = { ...(customer.alamat||{}), kelurahan:autoMatchKel, kecamatan:first.kecamatan, kabupaten:first.kabupaten, provinsi:first.provinsi };
                await sbPatch('customers',`?id=eq.${customer.id}`,{alamat:alamatArea}).catch(()=>{});
                customer.alamat = alamatArea;
              }
              await updateConvState(conversation.id, { wilayah: wKonfirm, pending_kecamatan: null, proposed_wilayah: null, wilayah_missing: null, wilayah_candidates: null, wilayah_data_partial: null });
              convState.wilayah = wKonfirm;
              convState.pending_kecamatan = null;
              convState.wilayah_missing = null;
              convState.wilayah_candidates = null;
              convState.wilayah_data_partial = null;
              history.push({ role: 'user', content:
                `[SISTEM] Sistem mendeteksi otomatis: Kelurahan ${autoMatchKel}, Kec. ${first.kecamatan}, ${first.kabupaten}, ${first.provinsi}. Konfirmasi ke customer dengan natural dan tulis [WILAYAH_OK:${wKonfirm}] di akhir pesan. Jangan tanya kelurahan lagi.`
              });
              const ho = await hitungOngkir(wKonfirm, product, defaultQty, userMngAreaId).catch(()=>null);
              if (ho) {
                await updateConvState(conversation.id, { ongkir: ho });
                convState.ongkir = ho;
                if (customer?.id) {
                  const al = { ...(customer.alamat||{}), kodepos:ho.area?.kodePos||'', ekspedisi:ho.ekspedisi, ongkirAsli:ho.ongkirAsli, ongkirPromo:ho.ongkirPromo, feeCOD:ho.feeCOD, harga:ho.harga };
                  await sbPatch('customers',`?id=eq.${customer.id}`,{alamat:al}).catch(()=>{});
                  customer.alamat = al;
                }
                precomputedOngkir = ho;
                precomputedFirst  = { ...first, kelurahan: autoMatchKel };
              } else {
                pendingKecResolvedWilayah = wKonfirm;
              }
            } else {
              await updateConvState(conversation.id, {
                pending_kecamatan: { kecamatan: first.kecamatan, kabupaten: first.kabupaten, provinsi: first.provinsi },
              });
              const contohKel = kelurahanList.slice(0, 3).join(', ');
              const hint = `[SISTEM] Kecamatan "${first.kecamatan}", ${first.kabupaten}, ${first.provinsi} ditemukan.\n`
                + `Semua kelurahan valid: ${kelurahanList.join(', ')}\n`
                + `Tanyakan kelurahannya dengan NATURAL — sebut 2-3 contoh (misal: ${contohKel}). Gaya WA santai, 1-2 kalimat.\n`
                + `Setelah customer sebut kelurahan yang valid, tulis [WILAYAH_OK:kelurahan, ${first.kecamatan}, ${first.kabupaten}, ${first.provinsi}].`;
              history.push({ role: 'user', content: hint });
              console.log(`Tawarkan ${kelurahanList.length} kelurahan di Kec. ${first.kecamatan}`);
            }
          }

        } else if (pendingKec?.kecamatan) {
          const kelAll = await getKelurahanByKecamatan(pendingKec.kecamatan, pendingKec.kabupaten);
          const contoh = kelAll.slice(0, 3).join(', ');
          const hint = `[SISTEM] Kelurahan "${message}" tidak ditemukan di Kecamatan ${pendingKec.kecamatan}.\n`
            + `Kelurahan valid di sana: ${kelAll.join(', ')}\n`
            + `Minta customer pilih kelurahan yang ada dengan ramah, contoh: ${contoh}. Jangan tulis [WILAYAH_OK] sampai customer sebut kelurahan yang valid.`;
          history.push({ role: 'user', content: hint });

        } else {
          const kecList = [...new Set(hasil.map(r => r.kecamatan))].slice(0, 4);
          const hint = `[SISTEM] Sistem menemukan beberapa kecamatan untuk "${message}": ${kecList.join(', ')}, dll.\n`
            + `Tanyakan kecamatannya dengan NATURAL — sebut 2-3 pilihan sebagai contoh (misal: "${kecList[0]}, ${kecList[1] || kecList[0]}, atau kecamatan lain?"). `
            + `Jangan kaku, gaya WA santai. Setelah dapat kecamatan, sistem akan bantu cari kelurahannya.`;
          history.push({ role: 'user', content: hint });
          console.log(`Multiple kecamatan untuk "${message}": ${kecList.join(' | ')}`);
        }
      }
    } catch(e) { console.error('Wilayah hint error:', e.message); }
  }

  // ── WEBHOOK-LEVEL: Auto-trigger ongkir jika customer konfirmasi wilayah ──
  // Deteksi lokasi dari pesan customer — aktif kalau waiting_for_location ATAU pesan panjang geo tanpa wilayah
  const longGeoNeedResolve = hasGeoKeyword && message.length > 80 && !convState.wilayah && kelurahanBelumTerisi;
  if ((convState.waiting_for_location || longGeoNeedResolve) && !convState.ongkir && !convState.wilayah_data && !isConfirmation(message) && !(proposedWilayah && containsConfirmation(message))) {
    console.log(`[location] waiting_for_location aktif, extract dari: "${message.slice(0,80)}"`);
    const lokasi = await extractLokasiHaiku(message, aiKey, aiBase, aiFallback);
    console.log(`[location] Haiku extract:`, lokasi);

    if (lokasi?.kecamatan || lokasi?.kabupaten || lokasi?.kelurahan) {
      const partial = convState.wilayah_data_partial || {};
      const merged = {
        kelurahan: lokasi.kelurahan || partial.kelurahan || '',
        kecamatan: lokasi.kecamatan || partial.kecamatan || '',
        kabupaten: lokasi.kabupaten || partial.kabupaten || '',
      };

      const validasi = await validateWilayahDB(merged);
      console.log(`[location] validateWilayahDB:`, JSON.stringify({ valid: validasi.valid, row: validasi.row, missing: validasi.missing }));

      if (validasi.valid) {
        const wd = validasi.row;
        const wilayahStr = `${wd.kelurahan}, ${wd.kecamatan}, ${wd.kabupaten}, ${wd.provinsi}`;
        const hasilOngkir = await hitungOngkir(wd, product, defaultQty, userMngAreaId).catch(() => null);

        const stateUpdate = {
          wilayah_data: wd, wilayah: wilayahStr,
          proposed_wilayah: null, pending_kecamatan: null,
          waiting_for_location: false,
          wilayah_data_partial: null, wilayah_missing: null, wilayah_candidates: null,
        };
        if (hasilOngkir) stateUpdate.ongkir = hasilOngkir;
        await updateConvState(conversation.id, stateUpdate);
        Object.assign(convState, stateUpdate);
        proposedWilayah = null;
        if (hasilOngkir) {
          autoOngkirResult = { wilayah: wilayahStr, hasil: hasilOngkir, fromAddress: true };
        }
        console.log(`[location] ✅ Wilayah valid: ${wilayahStr}${hasilOngkir ? ' + ongkir OK' : ''}`);

        if (customer?.id) {
          const alamatBaru = { ...(customer.alamat || {}), kelurahan: wd.kelurahan, kecamatan: wd.kecamatan, kabupaten: wd.kabupaten, provinsi: wd.provinsi };
          await sbPatch('customers', `?id=eq.${customer.id}`, { alamat: alamatBaru }).catch(() => {});
          customer.alamat = alamatBaru;
        }
      } else {
        const stateUpdate = {
          wilayah_data_partial: validasi.row || partial,
          wilayah_missing: validasi.missing || [],
          wilayah_candidates: (validasi.candidates || []).slice(0, 10),
          waiting_for_location: true,
        };
        await updateConvState(conversation.id, stateUpdate);
        Object.assign(convState, stateUpdate);
        console.log(`[location] ⚠️ Partial, missing: ${validasi.missing?.join(', ')}`);
      }
    } else {
      // Pesan tidak mengandung lokasi → clear flag agar tidak terus-menerus trigger search
      // Flag akan di-set ulang oleh webhook jika AI response berikutnya nanya lokasi lagi
      await updateConvState(conversation.id, { waiting_for_location: false });
      convState.waiting_for_location = false;
      console.log(`[location] Tidak ada lokasi dalam pesan, waiting_for_location di-clear`);
    }
  }

  // Auto-trigger ongkir: customer konfirmasi & wilayah_data sudah valid
  if (convState.wilayah_data && !convState.ongkir && containsConfirmation(message)) {
    console.log(`[autoOngkir] wilayah_data ada, trigger ongkir dari object bersih`);
    const wd = convState.wilayah_data;
    const hasil = await hitungOngkir(wd, product, defaultQty, userMngAreaId);
    if (hasil) {
      await updateConvState(conversation.id, { ongkir: hasil, proposed_wilayah: null, pending_kecamatan: null, waiting_for_location: false });
      convState.ongkir = hasil;
      convState.pending_kecamatan = null;
      convState.waiting_for_location = false;
      autoOngkirResult = { wilayah: `${wd.kelurahan}, ${wd.kecamatan}, ${wd.kabupaten}`, hasil };
      if (customer?.id) {
        const alamatBaru = { ...(customer.alamat || {}), kelurahan: wd.kelurahan, kecamatan: wd.kecamatan, kabupaten: wd.kabupaten, provinsi: wd.provinsi, ekspedisi: hasil.ekspedisi, ongkirAsli: hasil.ongkirAsli, ongkirPromo: hasil.ongkirPromo, feeCOD: hasil.feeCOD, harga: hasil.harga };
        await sbPatch('customers', `?id=eq.${customer.id}`, { alamat: alamatBaru }).catch(() => {});
        customer.alamat = alamatBaru;
      }
    }
  }

  // Fallback: proposed_wilayah (legacy string) + konfirmasi
  // Pakai isConfirmation (strict) bukan containsConfirmation, agar "sudah cukup lama" dll tidak trigger
  if (!autoOngkirResult && proposedWilayah && isConfirmation(message) && !convState.ongkir) {
    console.log(`Auto-trigger ongkir untuk wilayah: ${proposedWilayah}`);
    const lokasiParsed = await extractLokasiHaiku(proposedWilayah, aiKey, aiBase, aiFallback).catch(() => null);
    const validasi = lokasiParsed ? await validateWilayahDB(lokasiParsed) : { valid: false };

    const ongkirInput = validasi.valid ? validasi.row : proposedWilayah;
    const hasil = await hitungOngkir(ongkirInput, product, defaultQty, userMngAreaId);
    if (hasil) {
      const wilayahStr = validasi.valid ? `${validasi.row.kelurahan}, ${validasi.row.kecamatan}, ${validasi.row.kabupaten}, ${validasi.row.provinsi}` : proposedWilayah;
      const stateUpdate = { wilayah: wilayahStr, proposed_wilayah: null, pending_kecamatan: null, ongkir: hasil, waiting_for_location: false };
      if (validasi.valid) stateUpdate.wilayah_data = validasi.row;
      await updateConvState(conversation.id, stateUpdate);
      Object.assign(convState, stateUpdate);
      autoOngkirResult = { wilayah: wilayahStr, hasil };

      if (customer?.id) {
        const alamatBaru = {
          ...(customer.alamat || {}),
          ...(hasil.area?.kelurahan ? { kelurahan: hasil.area.kelurahan } : {}),
          ...(hasil.area?.kecamatan ? { kecamatan: hasil.area.kecamatan } : {}),
          ...(hasil.area?.kota      ? { kabupaten: hasil.area.kota }      : {}),
          ...(hasil.area?.provinsi  ? { provinsi:  hasil.area.provinsi }  : {}),
          ekspedisi: hasil.ekspedisi, ongkirAsli: hasil.ongkirAsli, ongkirPromo: hasil.ongkirPromo, feeCOD: hasil.feeCOD, harga: hasil.harga,
        };
        await sbPatch('customers', `?id=eq.${customer.id}`, { alamat: alamatBaru }).catch(() => {});
        customer.alamat = alamatBaru;
      }
    } else {
      console.warn(`[autoOngkir] hitungOngkir gagal untuk "${proposedWilayah}", inject hint WILAYAH_OK ke Claude`);
      history.push({ role: 'user', content: `[SISTEM] Customer mengkonfirmasi wilayah "${proposedWilayah}". WAJIB tulis [WILAYAH_OK:${proposedWilayah}] di balasanmu sekarang agar sistem bisa hitung ongkir.` });
    }
  }

  // Fallback: customer konfirmasi tapi proposed_wilayah null → coba extract dari last AI message
  if (!autoOngkirResult && !proposedWilayah && !convState.ongkir && !convState.wilayah && !convState.wilayah_data && isConfirmation(message)) {
    const lastAiFallback = [...history].reverse().find(h => h.role === 'assistant');
    if (lastAiFallback?.content) {
      const extracted = extractProposedWilayah(lastAiFallback.content);
      if (extracted) {
        console.log(`[fallback-confirm] Extract wilayah dari last AI message: "${extracted}"`);
        history.push({ role: 'user', content: `[SISTEM] Customer mengkonfirmasi wilayah. Wilayah yang disebutkan sebelumnya: "${extracted}". WAJIB tulis [WILAYAH_OK:${extracted}] di balasanmu sekarang.` });
      }
    }
  }

  // ── Deteksi qty berubah → recalc ongkir (berat beda = ongkir beda) ──
  // Lagi nunggu konfirmasi / koreksi ringkasan → ganti qty lewat alur koreksi (webhook), bukan di sini.
  // Kasus: "jgn nti peot 2 kotak nya" saat konfirmasi pesanan 8 box jangan bikin qty jadi 2.
  const lagiKonfirmasiOrder = convState.awaiting_order_confirm || convState.awaiting_order_correction;
  if (convState.ongkir && !autoOngkirResult && !lagiKonfirmasiOrder) {
    const qtyMatch = message.match(/\b(\d+)\s*(?:box|botol|pcs|buah|paket|biji|butir|kotak|dus|kardus|pack)\b/i)
                   || message.match(/\b(?:mau|beli|ambil|pesan|order|qty)\s*(\d+)\b/i);
    if (qtyMatch) {
      const qtyBaru = parseInt(qtyMatch[1] || qtyMatch[2]);
      const qtyLama = parseInt(convState.qty) || 0;
      if (qtyBaru > 0 && qtyBaru !== qtyLama) {
        console.log(`[qty-change] Customer ganti qty: ${qtyLama} → ${qtyBaru}, recalc ongkir (berat berubah)`);
        await updateConvState(conversation.id, { qty: qtyBaru });
        convState.qty = qtyBaru;
        const wilayahRecalc = convState.wilayah_data || convState.wilayah;
        if (wilayahRecalc && product) {
          try {
            const prevOngkir = convState.ongkir;
            const freshOngkir = await hitungOngkir(wilayahRecalc, product, qtyBaru, userMngAreaId);
            if (freshOngkir) {
              await updateConvState(conversation.id, { ongkir: freshOngkir });
              convState.ongkir = freshOngkir;
              console.log(`[qty-change] Ongkir recalc qty=${qtyBaru}: asli=${freshOngkir.ongkirAsli} promo=${freshOngkir.ongkirPromo} (berat ${((product.berat_gram||1000)/1000)*qtyBaru}kg)`);
              // Kasih angka baru ke AI. Kalau pesan yang sama juga pilih COD/Transfer, hint metode
              // di bawah sudah menampilkan total dari ongkir baru → jangan dobel.
              // Sudah order / lagi konfirmasi order → jangan tawarkan harga lagi (koreksi punya alur sendiri).
              const sebutMetode = /\bcod\b/i.test(message) || /\btransfer\b|\btf\b|\bbank\b/i.test(message);
              const sudahOrder = sudahClosingAktif(convState) // repeat order terbuka tetap dapat total baru
                || convState.awaiting_order_confirm || convState.awaiting_order_correction;
              if (!sebutMetode && !sudahOrder) {
                history.push({ role: 'user', content: buildQtyChangeInjeksi(freshOngkir, product, qtyBaru, prevOngkir) });
                console.log(`[qty-change] Inject total ${qtyBaru} box ke AI (TF ${freshOngkir.totalTransfer}${isNoCOD(freshOngkir) ? ', tanpa COD' : `, COD ${freshOngkir.totalCOD}`})`);
              }
            }
          } catch(e) { console.error('[qty-change] Recalc error:', e.message); }
        }
      }
    }
  }

  // ── HINT: Customer pilih metode bayar → inject total reminder ke Claude ──
  if (convState.ongkir && !autoOngkirResult) {
    const pilihCOD = /\bcod\b/i.test(message);
    const pilihTF  = /\btransfer\b|\btf\b|\bbank\b/i.test(message);
    // "KLO TF brp" / "bisa cod?" = baru NANYA, belum memilih. Dulu dianggap pilih → bot kirim rekening
    // dan disuruh langsung closing. "Cod aja lah" / "mau tf" = memilih.
    const RE_PILIH_METODE = /\b(aja|ajah|saja|ajalah|sajalah|pilih|mau|jadi|ambil|deh|lah|pakai|pake|lewat)\b/i;
    const RE_TANYA_METODE = /\?|\b(brp|berapa|brapa|brpa|kalau|kalo|klo|klw|kl|bisa|bisakah|apa|apakah|ada|gimana|gmn|bagaimana|total|totalnya)\b/i;
    const tanyaMetodeSaja = (pilihCOD || pilihTF) && RE_TANYA_METODE.test(message) && !RE_PILIH_METODE.test(message);
    if (pilihCOD || pilihTF) {
      const fmt = n => `Rp ${Number(n||0).toLocaleString('id-ID')}`;
      const d = convState.ongkir;
      const ongkirDisplay = d.ongkirAsli !== d.ongkirPromo
        ? `~${fmt(d.ongkirAsli)}~ ${fmt(d.ongkirPromo)}`
        : fmt(d.ongkirPromo);
      const ekspLabel = d.ekspedisi || 'KURIR';

      const hasNama   = customer?.nama && customer.nama !== wa_number;
      const hasAlamat = !!(convState.alamat || convState.form_alamat);
      const dataLengkap = hasNama && hasAlamat;

      const alamatFinal = convState.alamat || convState.form_alamat || '';
      const namaFinal   = customer?.nama || '';
      const keluhanFinal = convState.keluhan || '-';
      const qtyFinal    = parseInt(convState.qty) || defaultQty; // qty bisa baru berubah di blok [qty-change] di atas
      const metode      = pilihCOD ? 'COD' : 'Transfer';

      let hint;
      if (pilihCOD && isNoCOD(d)) {
        // Wilayah tanpa COD: customer minta/tanya COD → JANGAN tampilkan total COD, JANGAN closing COD.
        // Jelaskan singkat lalu arahkan ke Transfer (tunggu customer setuju dulu, jangan auto-closing).
        hint = `[SISTEM] Customer menyebut COD, tapi wilayah customer TIDAK BISA COD (semua kurir ke sana tidak support COD).\n`
          + `Jawab jujur singkat bahwa COD belum tersedia untuk wilayahnya, lalu ajak lanjut Transfer dengan hangat (transfer aman, ada garansi kalau tercantum di data produk). Tampilkan HANYA total Transfer:\n`
          + `💳 Transfer\n`
          + `${product?.nama || 'Produk'} ${fmt(d.harga)} + ongkir ${ongkirDisplay} = TOTAL ${fmt(d.totalTransfer)}\n`
          + `Via ${ekspLabel} ya kak 🚗\n\n`
          + `DILARANG tulis total COD, DILARANG tanya "COD atau transfer?", DILARANG tanya ekspedisi pilihan customer, DILARANG tulis [ORDER_CONFIRMED] di pesan ini.`;
        console.log(`[metode-hint] COD diminta tapi wilayah tanpa COD — arahkan Transfer`);
      } else if (tanyaMetodeSaja) {
        const barisTF  = `💳 Transfer\n${product?.nama || 'Produk'} ${fmt(d.harga)} + ongkir ${ongkirDisplay} = TOTAL ${fmt(d.totalTransfer)}`;
        const barisCOD = `📦 COD\n${product?.nama || 'Produk'} ${fmt(d.harga)} + ongkir ${fmt((d.ongkirPromo || 0) + (d.feeCOD || 0))} = TOTAL ${fmt(d.totalCOD)}`;
        const baris = [pilihTF ? barisTF : '', pilihCOD && !isNoCOD(d) ? barisCOD : ''].filter(Boolean).join('\n\n');
        hint = `[SISTEM] Customer baru NANYA soal ${[pilihTF ? 'Transfer' : '', pilihCOD ? 'COD' : ''].filter(Boolean).join(' dan ')}, BELUM memilih metode bayar.\n`
          + `Jawab pertanyaannya dengan total ini:\n\n${baris}\nVia ${ekspLabel} ya kak 🚗\n\n`
          + `Lalu tanya singkat kakak mau pakai COD atau Transfer. JANGAN bilang "transfer ya" / "COD ya" seolah customer sudah memilih, `
          + `JANGAN kirim nomor rekening, JANGAN tulis [ORDER_CONFIRMED] atau [ORDER_DATA] di pesan ini.`;
        console.log(`[metode-hint] ${metode} — customer baru nanya, belum memilih`);
      } else if (dataLengkap) {
        if (pilihCOD) {
          hint = `[SISTEM] Customer memilih COD. Data sudah LENGKAP:\n`
            + `- Nama: ${namaFinal}\n- Alamat: ${alamatFinal}\n- HP: ${wa_number}\n\n`
            + `WAJIB lakukan SEKARANG dalam 1 pesan:\n`
            + `1. Tampilkan total:\n`
            + `📦 COD\n`
            + `${product?.nama || 'Produk'} ${fmt(d.harga)} + ongkir ${fmt((d.ongkirPromo || 0) + (d.feeCOD || 0))} = TOTAL ${fmt(d.totalCOD)}\n`
            + `Via ${ekspLabel} ya kak 🚗\n\n`
            + `2. Langsung tulis marker di AKHIR pesan (jangan tanya konfirmasi lagi):\n`
            + `[ORDER_CONFIRMED]\n`
            + `[ORDER_DATA:alamat="${alamatFinal}" keluhan="${keluhanFinal}" metode="COD" qty=${qtyFinal}]`;
        } else {
          hint = `[SISTEM] Customer memilih Transfer. Data sudah LENGKAP:\n`
            + `- Nama: ${namaFinal}\n- Alamat: ${alamatFinal}\n- HP: ${wa_number}\n\n`
            + `WAJIB lakukan SEKARANG dalam 1 pesan:\n`
            + `1. Tampilkan total:\n`
            + `💳 Transfer\n`
            + `${product?.nama || 'Produk'} ${fmt(d.harga)} + ongkir ${ongkirDisplay} = TOTAL ${fmt(d.totalTransfer)}\n`
            + `Via ${ekspLabel} ya kak 🚗\n\n`
            + `2. Kasih info rekening: ${userRekening || '(rekening belum diisi)'}\n\n`
            + `3. Langsung tulis marker di AKHIR pesan (jangan tanya konfirmasi lagi):\n`
            + `[ORDER_CONFIRMED]\n`
            + `[ORDER_DATA:alamat="${alamatFinal}" keluhan="${keluhanFinal}" metode="Transfer" qty=${qtyFinal}]`;
        }
        console.log(`[metode-hint] ${metode} — data LENGKAP, inject direct closing`);
      } else {
        if (pilihCOD) {
          hint = `[SISTEM] Customer memilih COD. WAJIB tampilkan ULANG total lengkap ke customer PERSIS seperti ini:\n\n`
            + `📦 COD\n`
            + `${product?.nama || 'Produk'} ${fmt(d.harga)} + ongkir ${fmt((d.ongkirPromo || 0) + (d.feeCOD || 0))} = TOTAL ${fmt(d.totalCOD)}\n`
            + `Via ${ekspLabel} ya kak 🚗\n\n`
            + `Setelah tampilkan total di atas, minta data yang BELUM ADA saja (nama, nomor HP, alamat lengkap). `
            + `Cek dulu dari data customer yang sudah diketahui — jangan tanya ulang yang sudah ada. JANGAN hanya bilang "Siap kak" tanpa total.`;
        } else {
          hint = `[SISTEM] Customer memilih Transfer. WAJIB tampilkan ULANG total lengkap ke customer PERSIS seperti ini:\n\n`
            + `💳 Transfer\n`
            + `${product?.nama || 'Produk'} ${fmt(d.harga)} + ongkir ${ongkirDisplay} = TOTAL ${fmt(d.totalTransfer)}\n`
            + `Via ${ekspLabel} ya kak 🚗\n\n`
            + `Setelah tampilkan total di atas, langsung kasih info rekening lalu minta data yang BELUM ADA saja (nama, nomor HP, alamat lengkap). JANGAN hanya bilang "Siap kak" tanpa total.`;
        }
        console.log(`[metode-hint] ${metode} — data BELUM lengkap (nama:${hasNama}, alamat:${hasAlamat}), inject reminder`);
      }
      history.push({ role: 'user', content: hint });
    }
  }

  return { pendingKecResolvedWilayah, precomputedOngkir, precomputedFirst, autoOngkirResult };
}

module.exports = { resolveWilayahPreClaude, bacaAlamatDetail, isPendingKecStale, clearStalePendingKec };
