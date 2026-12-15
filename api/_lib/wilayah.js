/**
 * Wilayah & Ongkir — fungsi terkait wilayah Indonesia, Mengantar API, hitung ongkir
 * Extracted from webhook-baileys.js
 */

const { fetchWithTimeout, sbGet, bulatkan } = require('./helpers');

const VALIDASI_URL = process.env.VALIDASI_SUPABASE_URL;
const VALIDASI_KEY = process.env.VALIDASI_SUPABASE_KEY;

/* ── PROMO & HARGA HELPERS ───────────────────────────────── */
const PROVINSI_JAWA = ['dki jakarta','jawa barat','jawa tengah','di yogyakarta','yogyakarta','jawa timur','banten'];
function isDalamJawa(provinsi) {
  if (!provinsi) return false;
  const p = provinsi.toLowerCase().trim();
  const result = PROVINSI_JAWA.some(j => p === j || p.includes(j));
  console.log(`[PROMO] isDalamJawa("${provinsi}") = ${result}`);
  return result;
}
function getPromoPotongan(promo, provinsi, ongkirAsli = 0) {
  if (!promo) return 0;
  const isPersen = promo.unit === 'persen';
  const calc = (nilai) => isPersen ? Math.round(ongkirAsli * (nilai / 100)) : (nilai || 0);
  if (promo.tipe === 'potong') return calc(promo.nilai);
  if (promo.tipe === 'potong_wilayah') return isDalamJawa(provinsi) ? calc(promo.nilai_jawa) : calc(promo.nilai_luar);
  return 0;
}

// Cari harga bundling untuk qty tertentu. Kalau tidak match → fallback harga satuan × qty
function resolveHargaBundling(product, qty = 1) {
  const satuan = product?.harga || 0;
  const bundling = product?.harga_bundling;
  if (!Array.isArray(bundling) || !bundling.length) return satuan * qty;
  const exact = bundling.find(p => p.qty === qty);
  if (exact) return exact.harga;
  // Tidak ada paket yang cocok → satuan × qty
  return satuan * qty;
}

function formatPromoOngkir(promo) {
  if (!promo || promo.tipe === 'none') return 'tidak ada';
  const isPersen = promo.unit === 'persen';
  const fmt = (v) => isPersen ? `${v}%` : `Rp ${(v||0).toLocaleString('id-ID')}`;
  if (promo.tipe === 'gratis_penuh') return 'GRATIS ongkir';
  if (promo.tipe === 'potong') return `Hemat ${fmt(promo.nilai)} dari ongkir (semua wilayah)`;
  if (promo.tipe === 'potong_wilayah') return `Dalam Jawa hemat ${fmt(promo.nilai_jawa)} · Luar Jawa hemat ${fmt(promo.nilai_luar)}`;
  if (promo.tipe === 'gratis_sd') return `Gratis ongkir s/d Rp ${promo.nilai?.toLocaleString('id-ID')}`;
  return 'ada promo';
}

/* ── NORMALISASI ANGKA → HURUF untuk nama wilayah Indonesia ── */
const ANGKA_MAP = { '1':'Satu','2':'Dua','3':'Tiga','4':'Empat','5':'Lima','6':'Enam','7':'Tujuh','8':'Delapan','9':'Sembilan','10':'Sepuluh',
  '11':'Sebelas','12':'Dua Belas','13':'Tiga Belas','14':'Empat Belas','15':'Lima Belas' };
function normalizeAngkaWilayah(str) {
  if (!str) return str;
  // "Woloan 1 Utara" → "Woloan Satu Utara", "Taratara 2" → "Taratara Dua"
  return str.replace(/\b(\d{1,2})\b/g, (m, num) => ANGKA_MAP[num] || m);
}

/* ── VARIAN NAMA WILAYAH untuk pencarian Mengantar ─────────── */
// DB lokal (wilayah_id) menulis angka sebagai kata: "Ilir Timur Satu", "Delapan-belas Ilir",
// dan sering menggabung kata: "Sungaibuah", "Mustikajaya". Mengantar bisa pakai
// "ILIR TIMUR I", "18 ILIR", "SUNGAI BUAH". Helper di bawah bikin varian tulisan
// untuk dicari ulang + pembanding nama yang kebal beda tulisan.
const KATA_SATUAN = { nol: 0, satu: 1, dua: 2, tiga: 3, empat: 4, lima: 5, enam: 6, tujuh: 7, delapan: 8, sembilan: 9 };
const KATA_KHUSUS = { sepuluh: 10, sebelas: 11, seratus: 100 };
const ROMAWI = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X',
  'XI', 'XII', 'XIII', 'XIV', 'XV', 'XVI', 'XVII', 'XVIII', 'XIX', 'XX'];
const ROMAWI_KE_ANGKA = Object.fromEntries(ROMAWI.map((r, i) => [r.toLowerCase(), i]).filter(([r]) => r));

// "delapan-belas" → 18, "dua-puluh-delapan" → 28, "satu" → 1. Bukan angka → null
function _kataKeAngka(kata) {
  const parts = String(kata).toLowerCase().split('-').filter(Boolean);
  if (!parts.length) return null;
  let n = 0, adaAngka = false;
  for (const p of parts) {
    if (p in KATA_SATUAN) { n += KATA_SATUAN[p]; adaAngka = true; }
    else if (p in KATA_KHUSUS) { n += KATA_KHUSUS[p]; adaAngka = true; }
    else if (p === 'belas' && adaAngka && n < 10) n += 10;
    else if (p === 'puluh' && adaAngka && n < 10) n *= 10;
    else if (p === 'ratus' && adaAngka && n < 10) n *= 100;
    else return null;
  }
  return adaAngka ? n : null;
}

// Pecah nama jadi token; "Dua Belas" / "Dua Puluh" disatukan dulu jadi "Dua-Belas"
function _tokenWilayah(nama) {
  return String(nama || '').trim()
    .replace(/\b([a-z]+)\s+(belas|puluh|ratus)\b/gi, '$1-$2')
    .replace(/\b([a-z]+-(?:puluh|ratus))\s+(satu|dua|tiga|empat|lima|enam|tujuh|delapan|sembilan)\b/gi, '$1-$2')
    .split(/\s+/).filter(Boolean);
}

// Bentuk baku untuk membandingkan: huruf kecil, angka-kata & romawi → digit, tanpa spasi/tanda baca.
// "Ilir Timur Satu" = "ILIR TIMUR I" = "ilirtimur1"; "Delapan-belas Ilir" = "18 ILIR" = "18ilir"
function kanonWilayah(nama) {
  return _tokenWilayah(nama).map(t => {
    const low = t.toLowerCase().replace(/[^a-z0-9-]/g, '');
    const angka = _kataKeAngka(low);
    if (angka !== null) return String(angka);
    if (low in ROMAWI_KE_ANGKA) return String(ROMAWI_KE_ANGKA[low]);
    return low;
  }).join('').replace(/[^a-z0-9]/g, '');
}

// Nama sama? Cek tulisan polos dulu (perilaku lama), lalu bentuk baku
function samaNamaWilayah(a, b) {
  if (!a || !b) return false;
  const polos = s => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
  if (polos(a) && polos(a) === polos(b)) return true;
  const ka = kanonWilayah(a), kb = kanonWilayah(b);
  return !!ka && ka === kb;
}

// Kata depan/belakang umum di nama wilayah, untuk memecah nama gabung ("Mustikajaya" → "Mustika Jaya")
const AWALAN_GABUNG = ['sungai', 'bukit', 'tanjung', 'kampung', 'kebon', 'kebun', 'karang', 'tegal', 'pasir', 'mekar', 'suka', 'sumber', 'tanah', 'batu', 'air', 'muara', 'kuala', 'padang', 'pulau', 'teluk', 'talang', 'rawa', 'jati', 'cempaka', 'pondok', 'mustika', 'bojong', 'cipta', 'harapan', 'margo', 'marga', 'sido', 'gajah'];
const AKHIRAN_GABUNG = ['jaya', 'sari', 'mulya', 'mulia', 'makmur', 'baru', 'lama', 'indah', 'asri', 'raya', 'rejo', 'rejeki', 'harjo', 'agung', 'buah', 'timur', 'barat', 'utara', 'selatan', 'tengah', 'hilir', 'hulu', 'ilir', 'ulu', 'kidul', 'lor', 'wetan', 'kulon', 'mekar', 'permai', 'luhur', 'tani', 'pangeran'];

function _pecahGabung(kata) {
  const low = kata.toLowerCase();
  if (low.length < 7 || !/^[a-z]+$/.test(low)) return null;
  const kapital = s => s.charAt(0).toUpperCase() + s.slice(1);
  for (const aw of AWALAN_GABUNG) {
    if (low.startsWith(aw) && low.length - aw.length >= 3) return `${kapital(aw)} ${kapital(low.slice(aw.length))}`;
  }
  for (const ak of AKHIRAN_GABUNG) {
    if (low.endsWith(ak) && low.length - ak.length >= 3) return `${kapital(low.slice(0, -ak.length))} ${kapital(ak)}`;
  }
  return null;
}

// Varian tulisan nama wilayah (tidak termasuk nama aslinya), urut dari yang paling mungkin
function variasiNamaWilayah(nama) {
  const asli = String(nama || '').trim();
  if (!asli) return [];
  const tokens = _tokenWilayah(asli);
  const angkaDi = tokens.map(t => _kataKeAngka(t));
  const hasil = [];
  const tambah = s => { s = s.replace(/\s+/g, ' ').trim(); if (s && s.toLowerCase() !== asli.toLowerCase() && !hasil.some(h => h.toLowerCase() === s.toLowerCase())) hasil.push(s); };

  if (angkaDi.some(n => n !== null)) {
    const last = tokens.length - 1;
    // Angka di akhir → romawi, sisanya digit: "Ilir Timur Satu" → "Ilir Timur I", "Dua-puluh Ilir Satu" → "20 Ilir I"
    if (angkaDi[last] !== null && last > 0 && angkaDi[last] <= 20) {
      tambah(tokens.map((t, i) => angkaDi[i] === null ? t : (i === last ? ROMAWI[angkaDi[i]] : String(angkaDi[i]))).join(' '));
    }
    // Semua angka → digit: "Delapan-belas Ilir" → "18 Ilir", "Ilir Timur Satu" → "Ilir Timur 1"
    tambah(tokens.map((t, i) => angkaDi[i] === null ? t : String(angkaDi[i])).join(' '));
  }
  // Tanda hubung jadi spasi: "Demang-Lebardaun" → "Demang Lebardaun" (nama berangka sudah ditangani di atas)
  if (asli.includes('-') && angkaDi.every(n => n === null)) tambah(asli.replace(/-/g, ' '));
  // Nama gabung dipecah: "Sungaibuah" → "Sungai Buah", "Mustikajaya" → "Mustika Jaya"
  const pecah = tokens.map(t => _pecahGabung(t) || t).join(' ');
  if (pecah !== tokens.join(' ')) tambah(pecah);
  // Dua kata disatukan: "Mustika Jaya" → "Mustikajaya"
  if (tokens.length === 2 && angkaDi.every(n => n === null)) tambah(tokens[0] + tokens[1].toLowerCase());
  return hasil;
}

/* ── VALIDASI WILAYAH via DB wilayah_id ────────────────────── */
// Terima object dari Haiku extract, validasi & lengkapi dari DB
// Return: { valid: true, row: {kelurahan,kecamatan,kabupaten,provinsi}, missing: [] }
//    atau { valid: false, row: partial|null, missing: ['kelurahan'|'kecamatan'|'kabupaten'], candidates: [...] }
async function validateWilayahDB(lokasi) {
  if (!lokasi) return { valid: false, row: null, missing: ['kelurahan','kecamatan','kabupaten'] };
  // Normalisasi angka → huruf (1→Satu, 2→Dua, dst) karena DB pakai huruf
  const kel = normalizeAngkaWilayah((lokasi.kelurahan || '').trim());
  const kec = normalizeAngkaWilayah((lokasi.kecamatan || '').trim());
  const kab = (lokasi.kabupaten || '').trim(); // kabupaten jarang pakai angka

  // Case 1: ketiga field ada → cek exact match di DB
  if (kel && kec && kab) {
    const exact = await sbGet('wilayah_id',
      `?kelurahan=ilike.${encodeURIComponent(kel)}&kecamatan=ilike.${encodeURIComponent(kec)}&kabupaten=ilike.*${encodeURIComponent(kab)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=1`
    ).catch(() => []);
    if (exact.length) return { valid: true, row: exact[0], missing: [] };
    // Mungkin kelurahan typo → coba kec+kab aja, nanti tanya kelurahan
    const kecKab = await sbGet('wilayah_id',
      `?kecamatan=ilike.${encodeURIComponent(kec)}&kabupaten=ilike.*${encodeURIComponent(kab)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=20`
    ).catch(() => []);
    if (kecKab.length) {
      // kec+kab valid tapi kelurahan ga cocok
      const kelList = [...new Set(kecKab.map(r => r.kelurahan))];
      return { valid: false, row: { kecamatan: kecKab[0].kecamatan, kabupaten: kecKab[0].kabupaten, provinsi: kecKab[0].provinsi }, missing: ['kelurahan'], candidates: kelList };
    }
  }

  // Case 2: kecamatan + kabupaten ada, kelurahan kosong
  if (kec && kab) {
    const rows = await sbGet('wilayah_id',
      `?kecamatan=ilike.${encodeURIComponent(kec)}&kabupaten=ilike.*${encodeURIComponent(kab)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=20`
    ).catch(() => []);
    if (rows.length) {
      const kelList = [...new Set(rows.map(r => r.kelurahan))];
      return { valid: false, row: { kecamatan: rows[0].kecamatan, kabupaten: rows[0].kabupaten, provinsi: rows[0].provinsi }, missing: ['kelurahan'], candidates: kelList };
    }
  }

  // Case 3: kelurahan + kabupaten ada, kecamatan kosong → lookup
  if (kel && kab) {
    const rows = await sbGet('wilayah_id',
      `?kelurahan=ilike.${encodeURIComponent(kel)}&kabupaten=ilike.*${encodeURIComponent(kab)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=20`
    ).catch(() => []);
    const kecUnik = [...new Set(rows.map(r => r.kecamatan))];
    if (kecUnik.length === 1) return { valid: true, row: rows[0], missing: [] };
    if (kecUnik.length > 1) return { valid: false, row: { kelurahan: kel, kabupaten: rows[0].kabupaten, provinsi: rows[0].provinsi }, missing: ['kecamatan'], candidates: kecUnik };
  }

  // Case 4: kelurahan + kecamatan ada, kabupaten kosong → lookup
  if (kel && kec) {
    const rows = await sbGet('wilayah_id',
      `?kelurahan=ilike.${encodeURIComponent(kel)}&kecamatan=ilike.${encodeURIComponent(kec)}&select=kelurahan,kecamatan,kabupaten,provinsi&limit=5`
    ).catch(() => []);
    if (rows.length === 1) return { valid: true, row: rows[0], missing: [] };
    if (rows.length > 1) {
      const kabList = [...new Set(rows.map(r => r.kabupaten))];
      return { valid: false, row: { kelurahan: kel, kecamatan: kec }, missing: ['kabupaten'], candidates: kabList };
    }
  }

  // Case 5: cuma kecamatan → cek berapa kabupaten
  if (kec) {
    const rows = await sbGet('wilayah_id',
      `?kecamatan=ilike.${encodeURIComponent(kec)}&select=kelurahan,kecamatan,kabupaten,provinsi&limit=50`
    ).catch(() => []);
    const kabUnik = [...new Set(rows.map(r => r.kabupaten))];
    if (kabUnik.length === 1) {
      const kelList = [...new Set(rows.map(r => r.kelurahan))];
      return { valid: false, row: { kecamatan: rows[0].kecamatan, kabupaten: rows[0].kabupaten, provinsi: rows[0].provinsi }, missing: ['kelurahan'], candidates: kelList };
    }
    if (kabUnik.length > 1) return { valid: false, row: { kecamatan: kec }, missing: ['kabupaten','kelurahan'], candidates: kabUnik };
  }

  // Case 6: cuma kelurahan → cek berapa kecamatan
  if (kel) {
    const rows = await sbGet('wilayah_id',
      `?kelurahan=ilike.${encodeURIComponent(kel)}&select=kelurahan,kecamatan,kabupaten,provinsi&limit=50`
    ).catch(() => []);
    const kecUnik = [...new Set(rows.map(r => `${r.kecamatan}||${r.kabupaten}`))];
    if (kecUnik.length === 1) return { valid: true, row: rows[0], missing: [] };
    if (kecUnik.length > 1) {
      const candidates = [...new Set(rows.map(r => `${r.kecamatan}, ${r.kabupaten}`))];
      return { valid: false, row: { kelurahan: kel }, missing: ['kecamatan','kabupaten'], candidates };
    }
  }

  // Case 7: cuma kabupaten atau ga ada sama sekali
  return { valid: false, row: kab ? { kabupaten: kab } : null, missing: ['kelurahan','kecamatan','kabupaten'] };
}

/* ── SEARCH WILAYAH LOKAL (tabel wilayah_id di Supabase) ─── */
const _wilayahCache = new Map();
// Kalau ada baris yang namanya PERSIS sama (abaikan spasi/tanda baca/huruf besar) → pakai itu saja.
// Pencarian ilike *x* sengaja longgar; tanpa ini "Jati" ikut menarik "Jatinegara Kaum" lalu bot tanya ulang.
function utamakanSamaPersis(rows, field, nilai) {
  if (!Array.isArray(rows) || rows.length < 2 || !nilai) return rows;
  const n = v => String(v || '').toLowerCase().replace(/^(kota|kabupaten|kab\.?)\s+(administrasi\s+)?/, '').replace(/[^a-z0-9]/g, '');
  const target = n(nilai);
  if (!target) return rows;
  const persis = rows.filter(r => n(r[field]) === target);
  return persis.length ? persis : rows;
}

async function cariWilayah(keyword, limit = 50) {
  const cacheKey = `${keyword}::${limit}`;
  if (_wilayahCache.has(cacheKey)) return _wilayahCache.get(cacheKey);
  try {
    const cleanPart = s => s.trim().toLowerCase()
      .replace(/\bkota\b/gi, '').replace(/\bkabupaten\b/gi, '').replace(/\bkab\b/gi, '')
      .replace(/\bprovinsi\b/gi, '').replace(/\bprov\b/gi, '').trim();

    // Kalau input comma-separated (misal: "Medan Timur, Medan" atau "Kranggan, Galur, Kulonprogo")
    const parts = keyword.split(',').map(cleanPart).filter(s => s.length >= 2);
    if (parts.length >= 2) {
      const [part1, part2, part3] = parts;

      // Coba: part1=kecamatan, part2=kabupaten
      const byKecKab = await sbGet('wilayah_id',
        `?kecamatan=ilike.*${encodeURIComponent(part1)}*&kabupaten=ilike.*${encodeURIComponent(part2)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=${limit}`
      ).catch(() => []);
      if (byKecKab.length > 0) {
        const hasilKec = utamakanSamaPersis(byKecKab, 'kecamatan', part1);
        _wilayahCache.set(cacheKey, hasilKec); return hasilKec;
      }

      // Coba: part1=kelurahan, part2=kecamatan
      const byKelKec = await sbGet('wilayah_id',
        `?kelurahan=ilike.*${encodeURIComponent(part1)}*&kecamatan=ilike.*${encodeURIComponent(part2)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=${limit}`
      ).catch(() => []);
      if (byKelKec.length > 0) {
        // Nama persis menang: "Jati, Pulogadung" → hanya Jati, bukan Jatinegara Kaum juga
        const hasilKel = utamakanSamaPersis(utamakanSamaPersis(byKelKec, 'kelurahan', part1), 'kecamatan', part2);
        _wilayahCache.set(cacheKey, hasilKel); return hasilKel;
      }

      // Coba dengan part3 kalau ada (kelurahan, kecamatan, kabupaten)
      if (part3) {
        const byAll = await sbGet('wilayah_id',
          `?kecamatan=ilike.*${encodeURIComponent(part2)}*&kabupaten=ilike.*${encodeURIComponent(part3)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=${limit}`
        ).catch(() => []);
        if (byAll.length > 0) { _wilayahCache.set(cacheKey, byAll); return byAll; }
      }
    }

    const kw = cleanPart(keyword);
    if (kw.length < 2) return [];

    // Cari di semua level dengan limit tinggi untuk kabupaten/provinsi
    const [byKec, byKab, byKel, byProv] = await Promise.all([
      sbGet('wilayah_id', `?kecamatan=ilike.*${encodeURIComponent(kw)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=${limit}`).catch(() => []),
      sbGet('wilayah_id', `?kabupaten=ilike.*${encodeURIComponent(kw)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=100`).catch(() => []), // limit tinggi untuk kab
      sbGet('wilayah_id', `?kelurahan=ilike.*${encodeURIComponent(kw)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=${limit}`).catch(() => []),
      sbGet('wilayah_id', `?provinsi=ilike.*${encodeURIComponent(kw)}*&select=kelurahan,kecamatan,kabupaten,provinsi&limit=100`).catch(() => []), // limit tinggi untuk prov
    ]);

    // Gabung & deduplikasi berdasarkan kecamatan+kabupaten
    const seen = new Set();
    const merged = [];
    // Prioritas: kecamatan > kelurahan > kabupaten > provinsi (dari spesifik ke umum)
    for (const row of [...byKec, ...byKel, ...byKab, ...byProv]) {
      const key = `${row.kecamatan}||${row.kabupaten}`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(row);
      }
    }
    _wilayahCache.set(cacheKey, merged);
    return merged;
  } catch(e) {
    console.error('cariWilayah error:', e.message);
    return [];
  }
}

// Kata detail alamat: jalan/RT/RW/dusun dsb + kata patokan (belakang gereja, dekat masjid, dst)
const ALAMAT_DETAIL_RE = /\b(RT|RW|Jl\.?|Jln\.?|Jlm|Jalan|No\.?|Nomor|Gang|Gg\.?|Lorong|Lr\.?|Blok|Perum|Perumahan|Dusun|Dsn\.?|Dukuh|Kampung|Kp\.?|Komplek|Kompleks|Komp\.?|Lingkungan|Lingk\.?|Asrama|Huta|Jorong|Banjar|BTN|Kav|Kavling|Griya|Cluster|Residence|Villa|Ruko|Apartemen|Apartmen|Apartment|Rusun|Hotel|Wisma|Mess|Perm|Kos|Kost|Poros|Block|Jaga|PT)\b|\b(?:rt|rw|no)\.?\s*\d|\b\d{1,3}\s*\/\s*\d{1,3}\b/i;
const PATOKAN_RE = /\b(belakang|depan|dekat|dkt|samping|sebelah|seberang|sebrang|pinggir|ujung|simpang|persimpangan|patokan|gereja|masjid|mesjid|musholla|mushola|surau|langgar|sekolah|SD|SMP|SMA|pasar|puskesmas|kantor|toko|warung|balai|lapangan|pertigaan|perempatan|jembatan|gapura|tugu|gerbang|dinas|school|rumah\s+makan|rm|polsek|polres|koramil|kodim|rumah(?:nya)?\s+(?:pak|bu|ibu|bapak|cat|warna))\b/i;

// Kata wilayah administratif — bukan detail alamat. Dibuang dulu sebelum dicek.
const KATA_ADMIN_RE = /\b(desa|ds|kelurahan|kel|kecamatan|kec|kc|kabupaten|kab|kb|kota|kotamadya|kodya|administrasi|provinsi|propinsi|prov|kode\s*pos|kodepos|kd\s*pos|indonesia|daerah\s+istimewa|daerah\s+khusus(?:\s+ibukota)?|dki|diy)\b\.?/gi;

function _escRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// Nama wilayah yang sudah dikunci (kelurahan/kecamatan/kabupaten/provinsi), dari customers.alamat
// dan/atau state (ongkir.area / wilayah_data). Dipakai untuk membuang nama wilayah dari teks alamat.
function _namaWilayah(...sumber) {
  const nama = new Set();
  for (const w of sumber) {
    if (!w || typeof w !== 'object') continue;
    for (const v of [w.kelurahan, w.kecamatan, w.kabupaten, w.kota, w.provinsi]) {
      const n = String(v || '').trim();
      if (n.length < 3) continue;
      nama.add(n);
      const tanpaPrefix = n.replace(/^(kabupaten|kota\s+administrasi|kota|kab\.?)\s+/i, '').trim();
      if (tanpaPrefix.length >= 3) nama.add(tanpaPrefix);
    }
  }
  return [...nama].sort((a, b) => b.length - a.length);
}

// Sisa teks alamat setelah nama wilayah, kata administratif, kode pos & tanda baca dibuang.
// Contoh: "Desa puduria jaya kec buke konsel" (kecamatan Buke) → "puduria jaya konsel"
function sisaDetailAlamat(teks, namaWilayah = []) {
  let t = ` ${String(teks || '').toLowerCase()} `;
  for (const n of namaWilayah) {
    t = t.replace(new RegExp(`(^|[^a-z0-9])${_escRe(n.toLowerCase())}(?=[^a-z0-9]|$)`, 'g'), '$1 ');
  }
  t = t.replace(KATA_ADMIN_RE, ' ')
    .replace(/\b\d{5}\b/g, ' ')           // kode pos
    .replace(/[,;:()\\\-.]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return t;
}

function _punyaDetail(teks, namaWilayah) {
  const sisa = sisaDetailAlamat(teks, namaWilayah);
  if (sisa.length < 3) return false;
  if (ALAMAT_DETAIL_RE.test(sisa) || PATOKAN_RE.test(sisa)) return true;
  // Nama tempat + nomor (nomor rumah/blok/dusun), mis. "Permata Sendangmulyo 116", "Palagan Asri 3 B9".
  // Kode pos sudah dibuang; nama wilayah ber-angka yang sudah dikunci juga sudah dibuang.
  return /[a-z]{3,}/.test(sisa) && /(^|\s)[a-z]?\d{1,4}[a-z]?(\s|$)/.test(sisa);
}

// Cek apakah alamat sudah cukup detail (jalan/RT/RW/dusun ATAU patokan rumah)
// Mencegah RTS karena alamat cuma desa/kelurahan/kecamatan tanpa detail jalan.
// Nama wilayah yang sudah dikunci dibuang dulu (mis. kelurahan "Pasar Baru" / kecamatan "Simpang Empat"
// tidak dihitung sebagai detail). Panjang teks saja TIDAK cukup — kasus Ashari (15 Des):
// jalan "Desa puduria jaya kec buke konsel" (33 huruf) dulu lolos padahal cuma nama desa + kecamatan.
// @param alamatObj  customers.alamat (jalan, kelurahan, kecamatan, kabupaten, provinsi, jalan_detail_ok)
// @param alamatStr  convState.alamat / alamat di ORDER_DATA
// @param wilayah    (opsional) wilayah terkunci dari state: ongkir.area dan/atau wilayah_data (objek atau array)
function isAlamatLengkap(alamatObj, alamatStr, wilayah) {
  const namaWilayah = _namaWilayah(alamatObj, ...[].concat(wilayah || []));

  // Cek dari customers.alamat.jalan (object) — detail yang sudah disimpan (termasuk patokan)
  const jalan = (alamatObj?.jalan || '').trim();
  if (jalan.length >= 4) {
    // Detail yang sudah dinilai Haiku sebagai alamat detail (jawaban customer saat ditanya) → percaya
    const ok = String(alamatObj?.jalan_detail_ok || '').trim().toLowerCase();
    if (ok.length >= 3 && jalan.toLowerCase().includes(ok)) return true;
    if (_punyaDetail(jalan, namaWilayah)) return true;
  }

  // Cek dari convState.alamat / ORDER_DATA alamat (string)
  const str = (alamatStr || '').trim();
  if (str && _punyaDetail(str, namaWilayah)) return true;

  return false;
}

// Versi untuk percakapan: gabungkan semua teks alamat yang ditulis customer di percakapan ini
// (alamat ORDER_DATA, state.alamat, alamat dari form) + wilayah terkunci di state.
function isAlamatLengkapConv(customer, state, alamatTambahan = '') {
  const st = state || {};
  const teks = [alamatTambahan, st.alamat, st.form_alamat].filter(Boolean).join(' | ');
  return isAlamatLengkap(customer?.alamat, teks, [st.ongkir?.area, st.wilayah_data]);
}

// Format wilayah untuk tampil ke Claude/customer (kecamatan + kabupaten + provinsi)
function formatWilayah(row) {
  return [row.kecamatan, row.kabupaten, row.provinsi].filter(Boolean).join(', ');
}

// Format wilayah untuk query ke Mengantar — strip prefix Kabupaten/Kota agar Mengantar bisa match
function formatWilayahMengantar(row) {
  const stripKab = s => (s || '').replace(/^(kabupaten|kota|kab\.?)\s*/i, '').trim();
  return [row.kelurahan, row.kecamatan, stripKab(row.kabupaten), row.provinsi].filter(Boolean).join(', ');
}

// Ambil semua kelurahan di satu kecamatan (untuk ditawarkan ke customer sebagai pilihan)
async function getKelurahanByKecamatan(kecamatan, kabupaten) {
  try {
    const rows = await sbGet('wilayah_id',
      `?kecamatan=ilike.${encodeURIComponent(kecamatan)}&kabupaten=ilike.${encodeURIComponent(kabupaten)}&select=kelurahan&order=kelurahan.asc&limit=20`
    );
    // Deduplikasi
    return [...new Set(rows.map(r => r.kelurahan))];
  } catch(e) {
    console.error('getKelurahanByKecamatan error:', e.message);
    return [];
  }
}

// Bersihkan kata sopan/filler dari pesan sebelum search wilayah
// Contoh: "sewon kak" → "sewon", "pendowoharjo ya" → "pendowoharjo"
function cleanKelInput(msg) {
  return msg.trim().toLowerCase()
    .replace(/\b(kelurahannya|kelurahan|desanya|desa|kecamatannya|kecamatan|kabupatennya|kabupaten|kotanya|kota|provinsinya|provinsi|alamatnya|alamat|daerah|daerahnya|wilayah|wilayahnya|di\s+daerah|dari)\b/gi, '')
    .replace(/\b(kak|bang|pak|bu|mbak|mas|kang|mba|ya|iya|ok|oke|siap|dong|deh|lah|nih|sih|gan|bro|sis|sudah|sdh|udah|betul|bener|benar|yep|yup|boleh|lanjut|yoi|ini)\b/g, '')
    .replace(/\s+/g, ' ').trim();
}

// Deteksi apakah pesan customer adalah konfirmasi singkat
function isConfirmation(msg) {
  const lower = msg.toLowerCase().trim().replace(/[.!,]+$/, '');
  // Support variasi sapaan: kak, bu, pak, mas, mbak, bang, dll
  const sapaan = '(kak|bu|pak|mas|mbak|bang|mba|sis|bro|gan|ka)';
  const kata   = '(iya|ya|yakin|bener|betul|ok|oke|okey|yep|yup|iyah|bnar|benar|yes|confirm|bisa|boleh|lanjut|siap|yoi|iyaa|yaa|udah|sudah)';
  // "iya", "iya kak", "benar bu", "iya benar kak", "ya udah lanjut", dll
  return new RegExp(`^${kata}(\\s+${kata})?(\\s+${sapaan})?$`).test(lower);
}

// Cek apakah pesan MENGANDUNG kata konfirmasi (tidak harus seluruh pesan)
// Untuk kasus campuran seperti "Kel.Dr. Sutomo.Sby.ini sdh benar"
function containsConfirmation(msg) {
  const lower = msg.toLowerCase().replace(/[.,!?]+/g, ' ').trim();
  const konfirmasiWords = /\b(iya|ya|yakin|bener|betul|ok|oke|okey|yep|yup|iyah|benar|yes|confirm|bisa|boleh|lanjut|siap|yoi|udah|sudah|sdh)\b/;
  return konfirmasiWords.test(lower);
}

/* ── MENGANTAR PUBLIC API ─────────────────────────────────── */
const MENGANTAR_ORIGIN_ID = process.env.MENGANTAR_ORIGIN_ID || '5fc63315f8f44b34aa4c44c7';
const MENGANTAR_HEADERS = {
  'User-Agent': 'Mozilla/5.0',
  'Accept': 'application/json',
};

async function mengantarFetch(path, timeoutMs = 20000) {
  try {
    const res = await fetchWithTimeout(`https://app.mengantar.com/api/${path}`, { headers: MENGANTAR_HEADERS }, timeoutMs);
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.error(`[mengantarFetch] HTTP ${res.status} — ${body.slice(0, 200)}`);
      return null;
    }
    const text = await res.text();
    try { return JSON.parse(text); } catch(e) {
      console.error(`[mengantarFetch] JSON parse error — ${text.slice(0, 200)}`);
      return null;
    }
  } catch(e) {
    console.error(`[mengantarFetch] ${path.split('?')[0]} — ${e.message}`);
    return null;
  }
}

/* ── HITUNG ONGKIR via Mengantar public API ───────────────── */
// ── Provinsi untuk saring hasil Mengantar di jalur string (lokal null) ──
// Kunci → nama/singkatan yang biasa ditulis customer atau dipakai Mengantar.
const PROVINSI_ALIAS = {
  aceh: ['aceh', 'nad', 'nanggroe aceh darussalam'],
  sumut: ['sumatera utara', 'sumatra utara', 'sumut'],
  sumbar: ['sumatera barat', 'sumatra barat', 'sumbar'],
  riau: ['riau'],
  kepri: ['kepulauan riau', 'kepri'],
  jambi: ['jambi'],
  sumsel: ['sumatera selatan', 'sumatra selatan', 'sumsel'],
  babel: ['kepulauan bangka belitung', 'bangka belitung', 'babel'],
  bengkulu: ['bengkulu'],
  lampung: ['lampung'],
  dki: ['dki jakarta', 'daerah khusus ibukota jakarta', 'daerah khusus jakarta', 'jakarta', 'dki'],
  jabar: ['jawa barat', 'jabar'],
  banten: ['banten'],
  jateng: ['jawa tengah', 'jateng'],
  diy: ['di yogyakarta', 'daerah istimewa yogyakarta', 'yogyakarta', 'jogjakarta', 'jogja', 'diy'],
  jatim: ['jawa timur', 'jatim'],
  bali: ['bali'],
  ntb: ['nusa tenggara barat', 'ntb'],
  ntt: ['nusa tenggara timur', 'ntt'],
  kalbar: ['kalimantan barat', 'kalbar'],
  kalteng: ['kalimantan tengah', 'kalteng'],
  kalsel: ['kalimantan selatan', 'kalsel'],
  kaltim: ['kalimantan timur', 'kaltim'],
  kaltara: ['kalimantan utara', 'kaltara'],
  sulut: ['sulawesi utara', 'sulut'],
  gorontalo: ['gorontalo'],
  sulteng: ['sulawesi tengah', 'sulteng'],
  sulbar: ['sulawesi barat', 'sulbar'],
  sulsel: ['sulawesi selatan', 'sulsel'],
  sultra: ['sulawesi tenggara', 'sultra'],
  maluku: ['maluku'],
  malut: ['maluku utara', 'malut'],
  papua: ['papua', 'papua barat', 'papua barat daya', 'papua tengah', 'papua pegunungan', 'papua selatan', 'pabar'],
};
// Provinsi hasil pemekaran: data kurir bisa masih pakai provinsi induk → dianggap cocok juga
const PROVINSI_INDUK = { kaltara: 'kaltim', sulbar: 'sulsel', malut: 'maluku', kepri: 'riau', babel: 'sumsel', banten: 'jabar', gorontalo: 'sulut' };
const _nrmProv = s => String(s || '').toLowerCase().replace(/^\s*(provinsi|propinsi|prov\.?)\s*/, '').replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
const _PROV_LIST = Object.entries(PROVINSI_ALIAS)
  .flatMap(([k, al]) => al.map(a => [a, k]))
  .sort((a, b) => b[0].length - a[0].length); // nama terpanjang dulu ("kepulauan riau" sebelum "riau")

/** Kunci provinsi dari teks yang isinya HANYA nama provinsi ("Kalimantan Utara", "Prov. Jatim"). */
function kunciProvinsiPersis(teks) {
  const t = _nrmProv(teks);
  if (!t) return null;
  const hit = _PROV_LIST.find(([a]) => a === t);
  return hit ? hit[1] : null;
}
/** Kunci provinsi dari nama provinsi Mengantar ("KALIMANTAN UTARA", "DI YOGYAKARTA"). */
function kunciProvinsiArea(nama) {
  const t = _nrmProv(nama);
  if (!t) return null;
  const hit = _PROV_LIST.find(([a]) => a === t) || _PROV_LIST.find(([a]) => a.length >= 4 && (` ${t} `).includes(` ${a} `));
  return hit ? hit[1] : null;
}
function provinsiCocok(kunciInput, kunciArea) {
  if (!kunciInput || !kunciArea) return false;
  return kunciInput === kunciArea || PROVINSI_INDUK[kunciInput] === kunciArea || PROVINSI_INDUK[kunciArea] === kunciInput;
}

// Request-level cache: hindari lookup Mengantar berulang untuk wilayah yang sama (termasuk null/gagal)
const _ongkirCache = new Map(); // key → { result, ts }
const ONGKIR_CACHE_TTL = 60_000; // 60 detik — cukup untuk 1 request + retry

// Terima object {kelurahan, kecamatan, kabupaten, provinsi} ATAU string (backward compat)
/**
 * Nomor diblacklist COD (pernah RTS, lihat migration tahan order): ongkir tetap dihitung,
 * tapi COD dimatikan untuk chat ini (product._codBlacklist di-set webhook dari state.cod_blacklist).
 * Ditempel setelah cache karena cache dipakai bersama semua customer.
 */
function terapkanBlacklistCOD(hasil, product) {
  if (!hasil || !product?._codBlacklist) return hasil;
  return {
    ...hasil,
    cod_available: false,
    cod_blacklist: true,
    totalCOD: 0,
    feeCOD: 0,
    allRates: Array.isArray(hasil.allRates) ? hasil.allRates.map(r => ({ ...r, cod_supported: false })) : hasil.allRates,
  };
}

async function hitungOngkir(wilayahInput, product, qty = 1, userMngOriginId = null) {
  return terapkanBlacklistCOD(await hitungOngkirAsli(wilayahInput, product, qty, userMngOriginId), product);
}

async function hitungOngkirAsli(wilayahInput, product, qty = 1, userMngOriginId = null) {
  // ── Cache check ──
  const cacheKey = typeof wilayahInput === 'object'
    ? `${(wilayahInput.kelurahan||'').toLowerCase()}|${(wilayahInput.kecamatan||'').toLowerCase()}|${(wilayahInput.kabupaten||'').toLowerCase()}|${wilayahInput.kelurahan_di_luar_db ? 'luar' : ''}|${qty}`
    : `${String(wilayahInput||'').toLowerCase()}|${qty}`;
  const cached = _ongkirCache.get(cacheKey);
  if (cached && (Date.now() - cached.ts < ONGKIR_CACHE_TTL)) {
    console.log(`[hitungOngkir] CACHE HIT "${cacheKey}" → ${cached.result ? 'ada ongkir' : 'null (gagal sebelumnya)'}`);
    return cached.result;
  }
  const stripKab = s => (s || '').replace(/^(kabupaten|kota|kab\.?)\s*/i, '').trim();
  let lokal = null;

  // ── Normalisasi input: object (preferred) vs string (legacy) ──
  if (typeof wilayahInput === 'object' && wilayahInput !== null && (wilayahInput.kecamatan || wilayahInput.kelurahan)) {
    // Object dari wilayah_data — sudah bersih, langsung pakai
    lokal = wilayahInput;
    console.log(`[hitungOngkir] START object: kel="${lokal.kelurahan}" kec="${lokal.kecamatan}" kab="${lokal.kabupaten}" qty=${qty}`);
  } else {
    // String legacy — strip prefix & cari di DB lokal
    let wilayah = String(wilayahInput || '');
    // Guard: skip kalau jelas bukan wilayah (terlalu panjang atau kata-kata non-lokasi)
    // Safety net: skip kalau terlalu panjang atau terlalu banyak kata (bukan wilayah)
    const wordCount = wilayah.trim().split(/\s+/).length;
    if (wilayah.length > 80 || wordCount > 6) {
      console.log(`[hitungOngkir] SKIP — input terlalu panjang (${wordCount} kata, ${wilayah.length} chars): "${wilayah.slice(0, 60)}"`);
      return null;
    }
    wilayah = wilayah.replace(/\b(kelurahannya|kelurahan|kel\.?|desanya|desa|ds\.?|kecamatannya|kecamatan|kec\.?|kabupatennya|kabupaten|kab\.?|kotanya|kota|provinsinya|provinsi|prov\.?|alamatnya|alamat|daerahnya|daerah|wilayahnya|wilayah)\b/gi, '').replace(/\s+/g, ' ').trim();
    console.log(`[hitungOngkir] START string="${wilayah}" qty=${qty} originId=${userMngOriginId || MENGANTAR_ORIGIN_ID}`);

    const lokalMatch = await cariWilayah(wilayah, 3);
    lokal = lokalMatch[0] || null;
    if (lokalMatch.length > 1) {
      const kw = wilayah.toLowerCase();
      const scored = lokalMatch.map(r => {
        let score = 0;
        if (r.kelurahan.toLowerCase() === kw) score += 50;
        else if (r.kelurahan.toLowerCase().includes(kw)) score += 30;
        if (r.kecamatan.toLowerCase() === kw) score += 40;
        else if (r.kecamatan.toLowerCase().includes(kw)) score += 20;
        if (r.kabupaten.toLowerCase().includes(kw)) score += 10;
        return { row: r, score };
      });
      scored.sort((a, b) => b.score - a.score);
      lokal = scored[0].row;
    }
  }

  try {
    // ── Bangun query Mengantar ──
    // Paling akurat: "kelurahan kecamatan" — 1 result tepat
    const queryFallbacks = lokal ? [
      lokal.kelurahan && lokal.kecamatan ? `${lokal.kelurahan} ${lokal.kecamatan}` : null,
      lokal.kelurahan,
      lokal.kecamatan,
      lokal.kecamatan && lokal.kabupaten ? `${lokal.kecamatan} ${stripKab(lokal.kabupaten)}` : null,
    ].filter(Boolean) : (() => {
      // lokal null — split comma-separated dan coba tiap bagian ke Mengantar
      // Contoh: "Kadolokatapi, Wolio, Baubau, Sulawesi Tenggara"
      //   → "Kadolokatapi Wolio", "Wolio Baubau", "Kadolokatapi", "Wolio", "Baubau"
      const raw = String(wilayahInput || '');
      const parts = raw.split(',').map(s => s.trim().replace(/^(kota|kabupaten|kab\.?|provinsi|prov\.?)\s*/i, '').trim()).filter(s => s.length >= 2);
      if (parts.length >= 2) {
        return [
          `${parts[0]} ${parts[1]}`,
          parts.length > 2 ? `${parts[1]} ${parts[2]}` : null,
          ...parts.slice(0, 3),
        ].filter(Boolean);
      }
      return [raw];
    })();

    let queryDisplay = lokal ? formatWilayah(lokal) : String(wilayahInput || '');
    if (lokal) console.log(`[hitungOngkir] lokal: "${lokal.kelurahan}, ${lokal.kecamatan}, ${lokal.kabupaten}" → queries: ${queryFallbacks.join(' | ')}`);

    // ── Helper pencarian & skor area Mengantar ──
    const normStr = s => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const aSubdistrict = a => a.SUBDISTRICT_NAME || a.subdistrict || '';
    const aDistrict    = a => a.DISTRICT_NAME    || a.district    || '';
    const aCity        = a => a.CITY_NAME        || a.city        || a.regency || '';
    const aProvince    = a => a.PROVINCE_NAME    || a.province    || '';
    const kotaPolos    = s => normStr(stripKab(s));
    const memuat = (besar, kecil) => !!kecil && (
      besar.toLowerCase().includes(kecil.toLowerCase()) ||
      (kanonWilayah(kecil).length >= 3 && kanonWilayah(besar).includes(kanonWilayah(kecil)))
    );

    const triedQueries = new Set();
    let adaRespons = false; // minimal 1 search dapat jawaban dari Mengantar (bukan error jaringan)
    const cariArea = async (queries, timeoutMs = 10000) => {
      const baru = queries.filter(q => q && !triedQueries.has(q.toLowerCase()));
      baru.forEach(q => triedQueries.add(q.toLowerCase()));
      const hasil = await Promise.all(
        baru.map(q =>
          mengantarFetch(`address/autofill?keyword=${encodeURIComponent(q)}`, timeoutMs)
            .then(json => {
              if (json) adaRespons = true;
              const res = Array.isArray(json) ? json : (json?.data || []);
              console.log(`[hitungOngkir] search "${q}" → ${res.length} results`);
              return res;
            })
            .catch(() => [])
        )
      );
      return hasil.flat();
    };

    const seenIds = new Set();
    const allAreas = [];
    const kumpulkan = areas => {
      for (const a of areas) {
        const id = a._id || a.id;
        if (!id || seenIds.has(id)) continue;
        seenIds.add(id);
        allAreas.push(a);
      }
    };

    const skorArea = a => {
      let score = 0;
      if (lokal) {
        if (samaNamaWilayah(aSubdistrict(a), lokal.kelurahan)) score += 50;
        else if (memuat(aSubdistrict(a), lokal.kelurahan)) score += 30;
        if (samaNamaWilayah(aDistrict(a), lokal.kecamatan)) score += 30;
        else if (memuat(aDistrict(a), lokal.kecamatan)) score += 15;
        if (normStr(aCity(a)) === normStr(lokal.kabupaten) || (kotaPolos(aCity(a)) && kotaPolos(aCity(a)) === kotaPolos(lokal.kabupaten))) score += 20;
        if (normStr(aProvince(a)) === normStr(lokal.provinsi)) score += 10;
      } else {
        const parts = String(wilayahInput || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
        for (const part of parts) {
          if (normStr(aSubdistrict(a)) === normStr(part)) score += 50;
          else if (aSubdistrict(a).toLowerCase().includes(part)) score += 25;
          if (normStr(aDistrict(a)) === normStr(part)) score += 30;
          else if (aDistrict(a).toLowerCase().includes(part)) score += 15;
          if (normStr(aCity(a)) === normStr(part)) score += 20;
          else if (aCity(a).toLowerCase().includes(part)) score += 10;
          if (normStr(aProvince(a)) === normStr(part)) score += 10;
        }
      }
      return score;
    };
    const pilihTerbaik = () => {
      let best = allAreas[0], bestSkor = -1;
      for (const a of allAreas) {
        const sk = skorArea(a);
        if (sk > bestSkor) { bestSkor = sk; best = a; }
      }
      return { best, bestSkor };
    };
    // Hasil "lemah": tidak ada area yang cocok kelurahan/kecamatan-nya (misal "Ilir Timur Tiga" nyasar ke "CAMPANG TIGA ILIR")
    const hasilLemah = () => {
      if (!lokal) return false;
      return !allAreas.some(a =>
        samaNamaWilayah(aSubdistrict(a), lokal.kelurahan) || samaNamaWilayah(aDistrict(a), lokal.kecamatan));
    };

    // ── Tahap 1: query biasa (kirim semua secara parallel) ──
    kumpulkan(await cariArea(queryFallbacks));

    // ── Tahap 2: varian tulisan (angka romawi/digit, nama dipisah/digabung) ──
    // Hanya jalan kalau tahap 1 kosong atau tidak ada area yang cocok kelurahan/kecamatan
    if (lokal && (!allAreas.length || hasilLemah())) {
      const kelVar = lokal.kelurahan_di_luar_db ? [] : variasiNamaWilayah(lokal.kelurahan);
      const kecVar = variasiNamaWilayah(lokal.kecamatan);
      const kabPolos = stripKab(lokal.kabupaten);
      const kelPakai = kelVar[0] || (lokal.kelurahan_di_luar_db ? '' : lokal.kelurahan);
      const kecPakai = kecVar[0] || lokal.kecamatan;
      const queryVarian = (kelVar.length || kecVar.length) ? [
        kelPakai && kecPakai ? `${kelPakai} ${kecPakai}` : null,
        ...kelVar,
        ...kecVar,
        kecVar[0] && kabPolos ? `${kecVar[0]} ${kabPolos}` : null,
      ].filter(q => q && !triedQueries.has(q.toLowerCase())).slice(0, 8) : [];
      if (queryVarian.length) {
        console.log(`[hitungOngkir] coba varian tulisan: ${queryVarian.join(' | ')}`);
        kumpulkan(await cariArea(queryVarian, 6000));
      }
    }

    // ── Jalur string tanpa data lokal: saring area per provinsi / kota yang disebut ──
    // Dulu "Tanjung Selor Hilir, Bulungan, Kalimantan Utara" → area skor tertinggi desa BULUNGAN
    // (Tayu, Pati, Jateng) karena cocok persis dengan bagian "Bulungan", provinsi tidak dicek.
    if (!lokal && allAreas.length) {
      const bagianMentah = String(wilayahInput || '').split(',').map(x => x.trim()).filter(Boolean);
      const provDisebut = [...new Set(bagianMentah.map(kunciProvinsiPersis).filter(Boolean))];
      const bagianKota = bagianMentah.filter(x => /^(kota|kabupaten|kab\.?)\s+\S/i.test(x));
      const kotaDisebut = bagianKota.map(x => kotaPolos(x)).filter(x => x.length >= 3);
      let saring = allAreas;
      if (provDisebut.length === 1) {
        saring = saring.filter(a => provinsiCocok(provDisebut[0], kunciProvinsiArea(aProvince(a))));
      }
      if (kotaDisebut.length) {
        saring = saring.filter(a => kotaDisebut.includes(kotaPolos(aCity(a))));
        // "Kabupaten Bogor" vs "Kota Bogor": kalau data kurir membedakan, ambil yang jenisnya sama
        if (bagianKota.length === 1) {
          const mauKota = /^kota\s/i.test(bagianKota[0]);
          const sejenis = saring.filter(a => /^kota\s/i.test(aCity(a)) === mauKota);
          if (sejenis.length && saring.some(a => /^kota\s/i.test(aCity(a)))) saring = sejenis;
        }
      }
      if (saring.length !== allAreas.length) {
        console.log(`[hitungOngkir] saring provinsi=${provDisebut.join('/') || '-'} kota=${kotaDisebut.join('/') || '-'}: ${allAreas.length} → ${saring.length} area`);
        if (!saring.length) {
          console.warn(`[hitungOngkir] Tidak ada area Mengantar di provinsi/kota yang disebut untuk "${queryDisplay}" → null (bot tanya ulang, tidak menebak)`);
          _ongkirCache.set(cacheKey, { result: null, ts: Date.now() });
          return null;
        }
        allAreas.length = 0;
        allAreas.push(...saring);
      }
    }

    // ── Tahap 3: cadangan level kota — masih kosong sama sekali ──
    // Ambil area di kota yang sama (ongkir antar kecamatan dalam 1 kota umumnya sama/mirip)
    let fallbackKota = false;
    if (lokal && !allAreas.length && lokal.kabupaten) {
      const kabPolos = stripKab(lokal.kabupaten);
      console.log(`[hitungOngkir] coba cadangan kota: ${kabPolos}`);
      const areaKota = (await cariArea([kabPolos], 6000))
        .filter(a => kotaPolos(aCity(a)) && kotaPolos(aCity(a)) === kotaPolos(lokal.kabupaten));
      if (areaKota.length) { kumpulkan(areaKota); fallbackKota = true; }
    }

    if (!allAreas.length) {
      console.error(`[hitungOngkir] Semua search fallback gagal untuk "${queryDisplay}"`);
      // Cache null cuma kalau Mengantar memang menjawab "tidak ada"; error jaringan jangan di-cache
      if (adaRespons) _ongkirCache.set(cacheKey, { result: null, ts: Date.now() });
      return null;
    }

    // ── Pilih area terbaik — scoring ──
    const { best: bestArea, bestSkor: bestScore } = pilihTerbaik();
    if (fallbackKota) console.log(`[hitungOngkir] ⚠️ FALLBACK KOTA: pakai area di ${lokal.kabupaten} (kecamatan/kelurahan tidak ketemu di Mengantar)`);
    const areas = allAreas;

    const areaId  = bestArea._id || bestArea.id;
    const areaNama = aSubdistrict(bestArea) || bestArea.name || queryDisplay;
    console.log(`[hitungOngkir] best area: "${areaNama}" id=${areaId} score=${bestScore}`);
    if (!areaId) { console.error('[hitungOngkir] areaId null'); return null; }

    // Step 3c: Ambil estimasi tarif
    const weight = ((product?.berat_gram || 1000) / 1000) * qty;
    const originId = userMngOriginId || MENGANTAR_ORIGIN_ID;
    const ratesJson = await mengantarFetch(
      `order/allEstimatePublic?origin_id=${originId}&destination_id=${areaId}&weight=${weight}`,
      15000
    );
    if (!ratesJson) { console.error(`[hitungOngkir] allEstimatePublic null`); return null; }
    console.log(`[hitungOngkir] rates success=${ratesJson.success}`);
    if (!ratesJson.success) {
      console.error(`[hitungOngkir] allEstimatePublic gagal: ${JSON.stringify(ratesJson).slice(0,200)}`);
      return null;
    }

    const rawData = ratesJson.data || {};
    let rates = Object.entries(rawData)
      .filter(([name, info]) => !name.toLowerCase().includes('cargo') && !info.unsupported && (info.price || 0) > 0)
      .map(([name, info]) => ({ courier_name: name, price: info.price, cod_supported: !info.unsupported_cod }));
    if (!rates.length) return null;

    // Step 4: Filter whitelist
    let whitelist = [];
    if (product?.user_id) {
      whitelist = await sbGet('courier_whitelist',
        `?user_id=eq.${product.user_id}&aktif=eq.true`
      ).catch(e => { console.log(`[hitungOngkir] whitelist fetch error: ${e.message}`); return []; });
    } else {
      console.log(`[hitungOngkir] WARN: product.user_id kosong, skip whitelist filter`);
    }
    console.log(`[hitungOngkir] whitelist=${whitelist.map(w=>w.nama).join(',')} user_id=${product?.user_id || 'EMPTY'} rates=${rates.map(r=>`${r.courier_name}:${r.price}`).join(',')}`);
    if (whitelist.length) {
      const norm = s => s.toLowerCase().replace(/[^a-z0-9]/g, '');
      const filtered = rates.filter(r => {
        const rn = norm(r.courier_name);
        return whitelist.some(w => { const wn = norm(w.nama); return rn === wn || rn.startsWith(wn) || wn.startsWith(rn); });
      });
      if (filtered.length) {
        rates = filtered;
      } else {
        // Whitelist ada tapi ga ada kurir yg match → JANGAN fallback ke semua kurir
        console.log(`[hitungOngkir] ⚠️ Whitelist ${whitelist.map(w=>w.nama).join(',')} tapi ga ada match di rates — return null`);
        return null;
      }
    }

    // Step 5: Pilih termurah (Transfer) + termurah COD-capable
    rates.sort((a, b) => a.price - b.price);
    const best       = rates[0]; // termurah overall (untuk Transfer)
    const ekspedisi  = best.courier_name;
    const ongkirAsli = best.price;

    // Cari kurir termurah yang bisa COD (bisa beda dari best)
    const codRates   = rates.filter(r => r.cod_supported).sort((a, b) => a.price - b.price);
    const bestCod    = codRates[0] || null;
    const codAvailable = !!bestCod;
    // Kalau kurir termurah COD beda dari termurah overall, pakai ongkir COD-nya sendiri
    const codEkspedisi  = bestCod?.courier_name || ekspedisi;
    const codOngkirAsli = bestCod?.price || ongkirAsli;

    // Step 6: Diskon ongkir per qty (format: [{qty, diskon, tipe:'persen'|'rupiah'}])
    const diskonQtyItem = Array.isArray(product?.diskon_ongkir_per_qty)
      ? product.diskon_ongkir_per_qty.find(d => d.qty === qty)
      : null;

    function applyDiskon(ongkirRaw) {
      if (!diskonQtyItem) return ongkirRaw;
      const val = diskonQtyItem.diskon || 0;
      if (val <= 0) return ongkirRaw;
      if (diskonQtyItem.tipe === 'rupiah') return Math.max(0, ongkirRaw - val);
      // default persen (backward compat: kalau tipe belum diisi, anggap persen)
      if (val >= 100) return 0;
      return Math.round(ongkirRaw * (1 - val / 100));
    }

    let ongkirPromo = applyDiskon(ongkirAsli);

    // Hitung ongkir promo untuk kurir COD (bisa beda kalau kurir beda)
    const codOngkirPromo = codOngkirAsli !== ongkirAsli ? applyDiskon(codOngkirAsli) : ongkirPromo;

    const harga = resolveHargaBundling(product, qty);

    // Step 7: Hitung total — Transfer pakai kurir termurah, COD pakai kurir termurah yang bisa COD
    const totalTransferBulat = bulatkan(harga + ongkirPromo);
    const codFeeCOD          = codAvailable ? Math.ceil((harga + codOngkirPromo) * 0.03) : 0;
    const totalCODBulat      = codAvailable ? bulatkan(harga + codOngkirPromo + codFeeCOD) : 0;
    const feeCODBulat        = codAvailable ? totalCODBulat - harga - codOngkirPromo : 0;

    if (codAvailable && codEkspedisi !== ekspedisi) {
      console.log(`[hitungOngkir] Transfer: ${ekspedisi} Rp${ongkirAsli} | COD: ${codEkspedisi} Rp${codOngkirAsli} (kurir beda)`);
    }

    const allRates = rates.map(r => {
      const rPromo  = applyDiskon(r.price);
      const rFeeCOD = Math.ceil((harga + rPromo) * 0.03);
      return { nama: r.courier_name, ongkir: r.price, ongkirPromo: rPromo, totalTF: bulatkan(harga + rPromo), totalCOD: bulatkan(harga + rPromo + rFeeCOD), cod_supported: r.cod_supported };
    });

    const result = {
      ekspedisi, ongkirAsli, ongkirPromo,
      codEkspedisi, codOngkirAsli, codOngkirPromo,
      totalTransfer: totalTransferBulat,
      totalCOD: totalCODBulat,
      feeCOD: feeCODBulat,
      harga, allRates,
      _ongkirQty: qty,
      cod_available: codAvailable,
      ...(fallbackKota ? { area_perkiraan_kota: true } : {}),
      ...(lokal?.kelurahan_di_luar_db ? { kelurahan_di_luar_db: true } : {}),
      area: {
        // Desa tidak ada di wilayah_id (kunci sampai kecamatan): jangan isi desa lain dari Mengantar
        kelurahan: lokal?.kelurahan_di_luar_db ? (lokal.kelurahan || '') : (lokal?.kelurahan || bestArea.SUBDISTRICT_NAME || bestArea.subdistrict || ''),
        kecamatan: lokal?.kecamatan || bestArea.DISTRICT_NAME    || bestArea.district    || '',
        kota:      lokal?.kabupaten || bestArea.CITY_NAME        || bestArea.city        || bestArea.regency || '',
        provinsi:  lokal?.provinsi  || bestArea.PROVINCE_NAME    || bestArea.province    || '',
        kodePos:   bestArea.ZIP_CODE || bestArea.postal_code || bestArea.posCode || '',
      },
    };
    _ongkirCache.set(cacheKey, { result, ts: Date.now() });
    return result;
  } catch(e) {
    console.error('[hitungOngkir] error:', e.message);
    _ongkirCache.set(cacheKey, { result: null, ts: Date.now() });
    return null;
  }
}

/* ── GOOGLE MAPS URL → KOORDINAT ─────────────────────────── */
function extractGoogleMapsCoords(text) {
  // Format: /@-7.9316498,110.2715208, (paling umum)
  const m1 = text.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
  if (m1) return { lat: parseFloat(m1[1]), lng: parseFloat(m1[2]) };
  // Format: ?q=-7.93,110.27
  const m2 = text.match(/[?&]q=(-?\d+\.\d+),(-?\d+\.\d+)/);
  if (m2) return { lat: parseFloat(m2[1]), lng: parseFloat(m2[2]) };
  return null;
}

async function resolveGoogleMapsUrl(text) {
  // Cari URL Maps di teks (termasuk goo.gl shortlink)
  const urlMatch = text.match(/https?:\/\/(?:maps\.app\.goo\.gl|goo\.gl|maps\.google\.com|www\.google\.com\/maps)[^\s]*/);
  if (!urlMatch) return null;

  let url = urlMatch[0];

  // Kalau shortlink → resolve redirect untuk dapat URL panjang
  if (url.includes('goo.gl')) {
    try {
      const res = await fetchWithTimeout(url, { method: 'HEAD', redirect: 'follow' }, 8000);
      url = res.url; // URL final setelah redirect
      console.log(`Resolved goo.gl → ${url.slice(0, 100)}`);
    } catch(e) {
      console.error('Resolve goo.gl error:', e.message);
      return null;
    }
  }

  return extractGoogleMapsCoords(url);
}

async function reverseGeocode(lat, lng) {
  try {
    const res = await fetchWithTimeout(
      `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lng}&format=json&accept-language=id`,
      { headers: { 'User-Agent': 'BotWA-CS/1.0 (contact@adsy.id)' } },
      8000
    );
    const data = await res.json();
    const a = data.address || {};
    return {
      kelurahan: a.village || a.suburb || '',
      kecamatan: a.city_district || a.county || a.suburb || '',
      kota:      a.city || a.town || a.county || '',
      provinsi:  a.state || '',
    };
  } catch(e) {
    console.error('Nominatim error:', e.message);
    return null;
  }
}

/* ── CEK WILAYAH RISK dari kodepos_stats (Validasiorder) ─── */
async function cekWilayahRisk(kodepos) {
  if (!kodepos || !VALIDASI_URL || !VALIDASI_KEY) return null;
  try {
    const res = await fetch(
      `${VALIDASI_URL}/rest/v1/kodepos_stats?kodepos=eq.${encodeURIComponent(kodepos)}&limit=1`,
      { headers: { 'apikey': VALIDASI_KEY, 'Authorization': `Bearer ${VALIDASI_KEY}` } }
    );
    if (!res.ok) return null;
    const data = await res.json();
    if (!data.length) return null;
    const r = data[0];
    const pct   = r.pct ?? Math.round((r.retur / r.total) * 100);
    const level = pct >= 30 ? 'rawan' : pct >= 15 ? 'perhatian' : 'aman';
    const label = pct >= 30 ? `Rawan Tinggi (${pct}% RTS)` : pct >= 15 ? `Perlu Diperhatikan (${pct}% RTS)` : `Relatif Aman (${pct}% RTS)`;
    return { kodepos: String(kodepos), total: r.total, retur: r.retur, pct, level, label };
  } catch(e) {
    console.error('[cekWilayahRisk] error:', e.message);
    return null;
  }
}

/* ── EXPORTS ─────────────────────────────────────────────── */
module.exports = {
  terapkanBlacklistCOD,
  utamakanSamaPersis,
  // Promo & harga
  isDalamJawa,
  getPromoPotongan,
  resolveHargaBundling,
  formatPromoOngkir,
  // Normalisasi & validasi wilayah
  normalizeAngkaWilayah,
  validateWilayahDB,
  cariWilayah,
  isAlamatLengkap,
  isAlamatLengkapConv,
  sisaDetailAlamat,
  ALAMAT_DETAIL_RE,
  PATOKAN_RE,
  formatWilayah,
  formatWilayahMengantar,
  getKelurahanByKecamatan,
  cleanKelInput,
  // Konfirmasi
  isConfirmation,
  containsConfirmation,
  // Mengantar API & ongkir
  MENGANTAR_ORIGIN_ID,
  mengantarFetch,
  hitungOngkir,
  variasiNamaWilayah,
  kanonWilayah,
  samaNamaWilayah,
  // Google Maps & geocoding
  extractGoogleMapsCoords,
  resolveGoogleMapsUrl,
  reverseGeocode,
  // Risk
  cekWilayahRisk,
};
