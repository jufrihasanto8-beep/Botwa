'use strict';
/* Fungsi murni pengirim CRM (tanpa jaringan), biar gampang dites. */

const TZ_OFFSET_MS = 7 * 3600 * 1000; // WIB = UTC+7, tanpa DST

// Baca file .env sederhana (KEY=VALUE). Nilai tidak pernah dicetak.
function parseEnv(teks) {
  const out = {};
  for (const baris of String(teks || '').split(/\r?\n/)) {
    const m = baris.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    out[m[1]] = v;
  }
  return out;
}

// Jam WIB sekarang dalam menit sejak 00:00
function menitWIB(now = new Date()) {
  const d = new Date(now.getTime() + TZ_OFFSET_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}
function menitDariJam(jam) {
  const [h, m] = String(jam || '0:0').split(':').map(n => parseInt(n, 10) || 0);
  return h * 60 + m;
}
// Di dalam jam kirim? (mendukung rentang lewat tengah malam, mis. 20:00-02:00)
function dalamJamKirim(jamMulai, jamSelesai, now = new Date()) {
  const a = menitDariJam(jamMulai), b = menitDariJam(jamSelesai), x = menitWIB(now);
  if (a === b) return true;
  return a < b ? (x >= a && x < b) : (x >= a || x < b);
}
// Awal hari ini (00:00 WIB) dalam ISO UTC
function awalHariWIB(now = new Date()) {
  const d = new Date(now.getTime() + TZ_OFFSET_MS);
  d.setUTCHours(0, 0, 0, 0);
  return new Date(d.getTime() - TZ_OFFSET_MS).toISOString();
}

// Nomor tes: 0812.. / +62 812.. / 62812.. -> 62812..
function normalisasiNomor(n) {
  let d = String(n || '').replace(/[^0-9]/g, '');
  if (!d) return '';
  if (d.startsWith('0')) d = '62' + d.slice(1);
  else if (d.startsWith('8')) d = '62' + d;
  return d.length >= 10 && d.length <= 15 ? d : '';
}

function fmtTanggal(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Jakarta' });
}
function alamatTeks(a) {
  if (!a) return '';
  if (typeof a === 'string') return a;
  return [a.jalan, a.kelurahan, a.kecamatan, a.kabupaten || a.kota, a.provinsi, a.kodepos]
    .filter(Boolean).filter((v, i, arr) => arr.indexOf(v) === i).join(', ');
}
function hariSejak(iso, now = new Date()) {
  if (!iso) return '';
  const satu = 86400000;
  const a = Math.floor((new Date(iso).getTime() + TZ_OFFSET_MS) / satu);
  const b = Math.floor((now.getTime() + TZ_OFFSET_MS) / satu);
  return String(Math.max(0, b - a));
}
function perkiraanHabis(order, durasi) {
  if (!order?.sampai_at || !durasi) return '';
  const qty = Math.max(1, parseInt(order.qty, 10) || 1);
  return fmtTanggal(new Date(new Date(order.sampai_at).getTime() + durasi * qty * 86400000).toISOString());
}

// Ganti {variabel} di pesan. Variabel tanpa data diganti kosong.
function isiVariabel(teks, ctx, now = new Date()) {
  const o = ctx.order || {}, p = ctx.produk || {}, c = ctx.customer || {};
  const nama = (c.nama || o.customer_nama || '').trim() || 'Kak';
  const nilai = {
    nama,
    produk: p.nama || o.product_nama || '',
    qty: String(Math.max(1, parseInt(o.qty, 10) || 1)),
    hari: hariSejak(o.sampai_at, now),
    tgl_sampai: fmtTanggal(o.sampai_at),
    perkiraan_habis: perkiraanHabis(o, p.durasi_konsumsi_hari),
    resi: o.no_resi || '',
    ekspedisi: (o.ekspedisi || o.kurir || '').toUpperCase(),
    alamat: alamatTeks(o.alamat),
    hadiah: String(ctx.hadiah || '').trim(),
  };
  return String(teks || '')
    .replace(/\{(nama|produk|qty|hari|tgl_sampai|perkiraan_habis|resi|ekspedisi|alamat|hadiah)\}/g, (_, k) => nilai[k])
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function pilihVariasi(aturan, rnd = Math.random) {
  const vs = (Array.isArray(aturan?.variasi) ? aturan.variasi : []).map(v => String(v || '').trim()).filter(Boolean);
  if (!vs.length && aturan?.isi) vs.push(String(aturan.isi).trim());
  if (!vs.length) return '';
  return vs[Math.floor(rnd() * vs.length) % vs.length];
}

// Jeda acak antar kiriman (ms)
function jedaAcak(minDetik = 5, maxDetik = 15, rnd = Math.random) {
  return Math.round((minDetik + rnd() * (maxDetik - minDetik)) * 1000);
}

module.exports = {
  parseEnv, menitWIB, dalamJamKirim, awalHariWIB, normalisasiNomor,
  isiVariabel, pilihVariasi, jedaAcak, alamatTeks, hariSejak, perkiraanHabis,
};
