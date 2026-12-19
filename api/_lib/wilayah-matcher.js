/**
 * Pencocok alamat teks bebas → wilayah_id (DB dulu, AI hanya milih dari kandidat DB).
 *
 * 1. Fungsi Postgres cari_wilayah_teks (sql/2026-12-12-cari-wilayah-teks.sql, tanpa AI).
 *    Status TERKUNCI = kecamatan pasti (tes 271 alamat form: 213 terkunci, 0 kecamatan salah).
 * 2. Kalau belum terkunci dan ada kandidat: Sonnet memilih SATU nomor dari daftar kandidat DB.
 *    Aturan aman: hanya dikunci kalau AI bilang "tinggi" DAN memilih desa dari daftar yang ada di
 *    kecamatan yang sama (tes 55 alamat: 10 benar, 0 salah). Selain itu tebakan AI cuma dipakai
 *    sebagai pertanyaan "... ya kak?" (status SARAN), bukan dikunci.
 *
 * Kalau fungsi SQL belum dipasang / error / timeout → return null, bot jalan dengan alur lama.
 */

const { SUPABASE_URL, sbH, sbGet, fetchWithTimeout } = require('./helpers');
const { hitungOngkir } = require('./wilayah');
const { buildOngkirInjeksi } = require('./prompt-builder');
const { isNoCOD } = require('./no-cod');
const { panggilAI } = require('./ai');

const ANTHROPIC_BASE = 'https://api.anthropic.com';
const MODEL_PILIH = 'claude-sonnet-4-6'; // model yang sama dengan tes 12 Des (via mwapi)

const SYS_PILIH = 'Kamu pencocok alamat pengiriman di Indonesia. Kamu hanya boleh memilih wilayah dari daftar kandidat yang diberikan, tidak boleh mengarang nama lain. Kalau alamat tidak cukup jelas untuk satu pilihan, jawab null.';

const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

let _fungsiBelumAda = false; // cegah spam log kalau migration SQL belum dijalankan

/** Panggil fungsi Postgres cari_wilayah_teks. Return objek hasil atau null. */
async function cariWilayahTeks(teks, timeoutMs = 15000) {
  const t = String(teks || '').trim();
  if (t.length < 4 || _fungsiBelumAda) return null;
  try {
    const res = await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/rpc/cari_wilayah_teks`, {
      method: 'POST',
      headers: sbH(),
      body: JSON.stringify({ p_teks: t.slice(0, 400) }),
    }, timeoutMs);
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      if (res.status === 404 || /PGRST202|could not find the function/i.test(body)) {
        _fungsiBelumAda = true;
        console.warn('[matcher] Fungsi cari_wilayah_teks belum ada di DB — jalankan sql/2026-12-12-cari-wilayah-teks.sql. Pakai alur lama.');
      } else {
        console.error(`[matcher] rpc HTTP ${res.status}: ${body.slice(0, 200)}`);
      }
      return null;
    }
    const data = await res.json();
    return data && typeof data === 'object' ? data : null;
  } catch (e) {
    console.error('[matcher] rpc error:', e.message);
    return null;
  }
}

function promptPilih(teks, kecKand, kelKand) {
  const kk = kecKand.map((x, n) => `${n + 1}. ${x.kecamatan} | ${x.kabupaten}`).join('\n') || '(kosong)';
  const ll = kelKand.map((x, n) => `${n + 1}. ${x.kelurahan} | ${x.kecamatan} | ${x.kabupaten}`).join('\n') || '(kosong)';
  return `Alamat dari pelanggan:\n"""${String(teks).slice(0, 400)}"""\n\nKandidat kecamatan (Kecamatan | Kabupaten/Kota):\n${kk}\n\nKandidat kelurahan/desa (Kelurahan | Kecamatan | Kabupaten/Kota):\n${ll}\n\n` +
    'Pilih kecamatan hanya kalau alamat jelas menunjuk ke salah satu kandidat (nama kecamatan/kelurahan disebut, atau nama jalan/perumahan/tempat terkenal yang kamu yakin letaknya). Kalau ragu, ada dua kemungkinan atau lebih, atau tidak ada kandidat yang cocok, isi null. Kelurahan dipilih hanya kalau disebut atau jelas.\n' +
    'Jawab JSON saja tanpa teks lain: {"kec": nomor kandidat kecamatan atau null, "kel": nomor kandidat kelurahan atau null, "yakin": "tinggi" atau "sedang" atau "rendah"}';
}

/**
 * Minta AI memilih nomor kandidat. Nomor di luar daftar ditolak (dianggap null).
 * @returns {{kec: object|null, kel: object|null, yakin: string}|null}
 */
async function aiPilihWilayah(teks, kecKand, kelKand, { aiKey, aiBase, aiFallback = null } = {}) {
  if (!aiKey || !kecKand?.length) return null;
  const base = aiBase || ANTHROPIC_BASE;
  try {
    // Normal (log 18 Des, MWAPI): 1,2–1,5 detik → timeout 10 detik (dulu 20), cadangan 10 detik
    const jawab = await panggilAI({
      key: aiKey, base, fallback: aiFallback, label: 'matcher-ai', timeoutMs: 10000,
      body: {
        model: MODEL_PILIH, max_tokens: 200, temperature: 0, system: SYS_PILIH,
        messages: [{ role: 'user', content: promptPilih(teks, kecKand, kelKand) }],
      },
    });
    if (!jawab) return null;
    const data = jawab.data;
    const raw = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
    const jsonStr = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').match(/\{[\s\S]*\}/)?.[0];
    if (!jsonStr) return null;
    const p = JSON.parse(jsonStr);
    const ambil = (list, n) => (Number.isInteger(n) && n >= 1 && n <= list.length) ? list[n - 1] : null;
    const hasil = {
      kec: ambil(kecKand, p.kec),
      kel: ambil(kelKand, p.kel),
      yakin: ['tinggi', 'sedang', 'rendah'].includes(p.yakin) ? p.yakin : 'rendah',
    };
    console.log(`[matcher-ai] kec=${hasil.kec ? `${hasil.kec.kecamatan}/${hasil.kec.kabupaten}` : '-'} kel=${hasil.kel?.kelurahan || '-'} yakin=${hasil.yakin} (${jawab.sumber}, usage in=${data.usage?.input_tokens} out=${data.usage?.output_tokens})`);
    return hasil;
  } catch (e) {
    console.error('[matcher-ai] error:', e.message);
    return null;
  }
}

async function cariProvinsi(kecamatan, kabupaten) {
  const rows = await sbGet('wilayah_id',
    `?kecamatan=eq.${encodeURIComponent(kecamatan)}&kabupaten=eq.${encodeURIComponent(kabupaten)}&select=provinsi&limit=1`
  ).catch(() => []);
  return rows[0]?.provinsi || '';
}

/**
 * Ambil nama desa/kelurahan yang ditulis customer (untuk desa yang tidak ada di DB).
 * Contoh: "Desa Melonguane Tengah Kec. ..." → "Melonguane Tengah".
 */
function ambilDesaTeks(teks) {
  const m = String(teks || '').match(/\b(?:desa|ds|kelurahan|kel|kelurhan)\b\.?\s*([a-z][a-z .'-]{1,40}?)(?=\s*(?:,|\.|\bkec\b|\bkecamatan\b|\bkab\b|\bkabupaten\b|\bkota\b|\brt\b|\brw\b|\bdusun\b|\bdsn\b|\bjl\b|\bjalan\b|\bprov|$))/i);
  if (!m) return '';
  const t = m[1].replace(/\s+/g, ' ').trim();
  return t.length >= 3 ? t.replace(/\b\w/g, c => c.toUpperCase()) : '';
}

/**
 * Cocokkan alamat teks bebas.
 * @returns {Promise<null | {
 *   status: 'TERKUNCI'|'SARAN'|'TANYA',
 *   sumber: 'db'|'ai',
 *   wilayah?: {kelurahan, kecamatan, kabupaten, provinsi, kelurahan_di_luar_db?: boolean},
 *   saran?: {kelurahan?, kecamatan, kabupaten, provinsi},
 *   kabupaten?: string, provinsi?: string,
 *   ai_dipanggil: boolean
 * }>}
 */
async function cocokkanAlamat(teks, { aiKey, aiBase, aiFallback = null, pakaiAI = true } = {}) {
  const db = await cariWilayahTeks(teks);
  if (!db) return null;
  console.log(`[matcher] "${String(teks).slice(0, 80)}" → ${db.status} kec=${db.kecamatan || '-'} kab=${db.kabupaten || '-'} desa=${db.desa || '-'}`);

  if (db.status === 'TERKUNCI' && db.kecamatan && db.kabupaten) {
    const desaDb = db.desa || '';
    const desaTeks = desaDb ? '' : ambilDesaTeks(teks);
    return {
      status: 'TERKUNCI', sumber: 'db', ai_dipanggil: false,
      wilayah: {
        kelurahan: desaDb || desaTeks,
        kecamatan: db.kecamatan, kabupaten: db.kabupaten, provinsi: db.provinsi || '',
        ...(desaDb ? {} : { kelurahan_di_luar_db: true }),
      },
    };
  }

  const kecKand = Array.isArray(db.kec_kand) ? db.kec_kand : [];
  const kelKand = Array.isArray(db.kel_kand) ? db.kel_kand : [];
  const tanya = { status: 'TANYA', sumber: 'db', ai_dipanggil: false, kabupaten: db.status === 'KAB_SAJA' ? db.kabupaten : null, provinsi: db.provinsi || null };
  if (!pakaiAI || !aiKey || !kecKand.length) return tanya;

  const ai = await aiPilihWilayah(teks, kecKand, kelKand, { aiKey, aiBase, aiFallback });
  tanya.ai_dipanggil = true;
  if (!ai?.kec) return tanya;

  const kelSejalan = ai.kel && norm(ai.kel.kecamatan) === norm(ai.kec.kecamatan) && norm(ai.kel.kabupaten) === norm(ai.kec.kabupaten);
  const provinsi = await cariProvinsi(ai.kec.kecamatan, ai.kec.kabupaten);

  // Aturan aman: yakin tinggi + desa dari daftar di kecamatan yang sama → kunci
  if (ai.yakin === 'tinggi' && kelSejalan) {
    return {
      status: 'TERKUNCI', sumber: 'ai', ai_dipanggil: true,
      wilayah: { kelurahan: ai.kel.kelurahan, kecamatan: ai.kec.kecamatan, kabupaten: ai.kec.kabupaten, provinsi },
    };
  }

  // Selain itu: tebakan AI hanya jadi pertanyaan konfirmasi ke customer
  return {
    status: 'SARAN', sumber: 'ai', ai_dipanggil: true, yakin: ai.yakin,
    saran: {
      kelurahan: kelSejalan ? ai.kel.kelurahan : '',
      kecamatan: ai.kec.kecamatan, kabupaten: ai.kec.kabupaten, provinsi,
    },
  };
}

/** Teks wilayah untuk ditampilkan: "Jati, Pulogadung, Kota Administrasi Jakarta Timur, DKI Jakarta". */
function wilayahStr(w) {
  return [w?.kelurahan, w?.kecamatan, w?.kabupaten, w?.provinsi].filter(Boolean).join(', ');
}

/** Teks singkat untuk pertanyaan ke customer: "Kec. Pulogadung, Jakarta Timur". */
function saranStr(s) {
  const kab = String(s?.kabupaten || '').replace(/^(Kabupaten|Kota)( Administrasi)?\s+/i, '');
  return [s?.kelurahan ? `${/^kota\b/i.test(s?.kabupaten || '') ? 'Kel.' : 'Desa'} ${s.kelurahan}` : '', s?.kecamatan ? `Kec. ${s.kecamatan}` : '', kab].filter(Boolean).join(', ');
}

/**
 * Cocokkan alamat + hitung ongkir kalau terkunci. Dipakai saat lead form masuk (gmail.js) dan
 * saat pesan pertama customer kalau belum dicek (webhook).
 * @returns {Promise<null | {hasil, ongkir, stateUpdate}>} stateUpdate siap di-merge ke conversations.state
 */
async function siapkanWilayah(teks, { product, qty = 1, userMngAreaId = null, aiKey, aiBase, aiFallback = null, pakaiAI = true } = {}) {
  const hasil = await cocokkanAlamat(teks, { aiKey, aiBase, aiFallback, pakaiAI });
  if (!hasil) return null;
  const cek = { status: hasil.status, sumber: hasil.sumber, ai: hasil.ai_dipanggil, at: new Date().toISOString() };

  if (hasil.status === 'TERKUNCI') {
    const wd = hasil.wilayah;
    let ongkir = null;
    if (product) {
      ongkir = await hitungOngkir(wd, product, qty, userMngAreaId).catch(e => { console.error('[matcher] ongkir error:', e.message); return null; });
    }
    return {
      hasil, ongkir,
      stateUpdate: {
        wilayah_data: wd, wilayah: wilayahStr(wd),
        waiting_for_location: false, proposed_wilayah: null, pending_kecamatan: null,
        saran_wilayah: null, wilayah_data_partial: null, wilayah_missing: null, wilayah_candidates: null,
        matcher_cek: cek,
        ...(ongkir ? { ongkir } : {}),
      },
    };
  }
  if (hasil.status === 'SARAN') {
    return { hasil, ongkir: null, stateUpdate: { saran_wilayah: hasil.saran, waiting_for_location: true, matcher_cek: cek } };
  }
  return { hasil, ongkir: null, stateUpdate: { matcher_cek: cek } };
}

/**
 * Ambil blok harga yang memang untuk customer dari buildOngkirInjeksi (angka sama persis dengan
 * yang nanti dipakai bot di chat). Return null kalau formatnya tidak dikenali.
 */
function blokHargaCustomer(ongkir, product) {
  if (!ongkir) return null;
  let teks;
  try { teks = buildOngkirInjeksi(ongkir, product, ''); } catch { return null; }
  const m = teks.match(/\(jangan ubah angka\):\n\n([\s\S]*?)\n\n(?:Setelah|SETELAH|Sampaikan)/);
  const blok = m?.[1]?.trim();
  return blok && /TOTAL/.test(blok) ? blok : null;
}

/** Tambahan pesan greeting form lead: total (kalau terkunci) atau pertanyaan "... ya kak?" (kalau saran). */
function tambahanGreeting(siap, product) {
  if (!siap) return null;
  if (siap.hasil.status === 'TERKUNCI' && siap.ongkir) {
    const blok = blokHargaCustomer(siap.ongkir, product);
    if (!blok) return null;
    const wd = siap.hasil.wilayah;
    const tujuan = saranStr({ kelurahan: wd.kelurahan, kecamatan: wd.kecamatan, kabupaten: wd.kabupaten });
    const penutup = isNoCOD(siap.ongkir)
      ? 'Untuk wilayah kakak pengiriman via Transfer ya kak 🙏 COD belum tersedia di sana.'
      : 'Kakak enaknya COD atau Transfer? 😊';
    return `Ongkir ke ${tujuan} sudah kami hitungkan ya kak:\n\n${blok}\n\n${penutup}`;
  }
  if (siap.hasil.status === 'SARAN') {
    return `Alamatnya masuk ${saranStr(siap.hasil.saran)} ya kak? Kalau benar, kami langsung hitungkan totalnya 🙏`;
  }
  return null;
}

module.exports = { cariWilayahTeks, aiPilihWilayah, cocokkanAlamat, siapkanWilayah, blokHargaCustomer, tambahanGreeting, ambilDesaTeks, wilayahStr, saranStr, MODEL_PILIH };
