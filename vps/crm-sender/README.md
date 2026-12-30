# crm-botwa: pengirim Follow up CRM (tahap 3)

Proses pm2 sendiri di VPS, terpisah dari worker WA dan gateway. Tidak mengubah
`worker.js`, gateway, atau proses lain, dan tidak butuh restart worker.
Pengirim CRM lama (`crm-scripts/followup-sender.js`) tidak dipakai dan tidak disentuh.

## Cara kerja

Tiap 5 menit (menit 4, 9, 14, … biar ga tabrakan cron lain):

1. Panggil `crm_refresh_jadwal()` di Supabase BotWa: bikin jadwal dari paket yang baru
   sampai + terapkan aturan berhenti (sudah repeat, batal/RTS, eskalasi, rule mati).
2. Untuk tiap user yang saklar **Kirim CRM** ON (halaman Follow up CRM) dan sedang
   dalam jam kirim: ambil jadwal `menunggu` yang sudah waktunya (maks 12 jam lewat).
3. Tepat sebelum kirim dicek lagi: rule masih aktif dan masih mencakup produknya,
   order tidak batal/RTS, customer belum repeat, tidak opt-out, chat tidak eskalasi,
   customer tidak chat dalam X jam terakhir (ditunda), WA nomor CS terhubung,
   batas kirim per nomor CS per hari belum penuh.
4. Pilih variasi pesan acak, isi variabel, kirim lewat gateway `POST /send`
   satu per satu dengan jeda acak 5–15 detik. Gambar ikut kalau rule punya gambar.
5. Catat ke jadwal (terkirim / gagal + alasan, wamid, pesan) dan ke `conv_messages`
   (role `ai`, diawali `[CRM: nama rule]`) supaya muncul di Percakapan.

Promo CRM (tahap 5), di putaran yang sama setelah follow up:
- Kampanye `crm_promo` berstatus `terjadwal` yang `kirim_at`-nya sudah lewat: penerimanya
  (`crm_promo_kirim`, dikunci saat dijadwalkan di halaman Promo CRM) dikirim satu per satu.
- Dicek lagi sebelum kirim: tidak opt-out promo, belum order lagi (untuk segmen akan habis /
  sudah habis / masih pakai / belum repeat), chat tidak eskalasi, tidak baru chat.
- Ikut saklar Kirim CRM, nomor tes, jam kirim, dan batas per nomor CS per hari (dibagi dengan follow up).
- Penerima yang belum terkirim 7 hari setelah `kirim_at` dibatalkan, kampanye jadi `selesai`.
- Tabel promo belum ada (SQL tahap 5 belum jalan) = bagian promo dilewati.
- Variabel `{hadiah}` di pesan promo diisi hadiah kampanye (mis. "Gratis Ongkir"). Potongannya sendiri dipasang
  oleh `api/_lib/crm-reply.js` (Vercel) saat pelanggan bilang mau order lagi, bukan oleh pengirim ini.

Pengaman:
- Saklar **Kirim CRM** default OFF. OFF = tidak ada yang dikirim.
- **Nomor tes** diisi = SEMUA kiriman ke nomor itu (maks 10/hari), jadwal asli tetap
  menunggu dan tidak dicatat ke chat customer. Nomor tes tidak valid = tidak kirim sama sekali.
- Jadwal dipegang dulu (`mengirim`) sebelum dikirim, jadi tidak bisa terkirim dobel.
  Kalau gateway tidak menjawab (timeout), jadwal ditandai gagal `tidak_pasti` dan
  tidak diulang otomatis. Error lain diulang sampai `maks_coba` (default 3).
- Maks 40 kiriman per putaran.

## Pasang di VPS (vmi3368645)

Butuh: SQL `sql/2026-12-30-crm-pengirim.sql` sudah dijalankan di Supabase BotWa, Node 18+.

```bash
# 1. Salin kode (dari repo Botwa, branch main)
mkdir -p /root/crm-botwa
cd /root && rm -rf /tmp/botwa-crm && git clone --depth 1 https://github.com/jufrihasanto8-beep/Botwa.git /tmp/botwa-crm
cp /tmp/botwa-crm/vps/crm-sender/*.js /tmp/botwa-crm/vps/crm-sender/package.json /tmp/botwa-crm/vps/crm-sender/README.md /root/crm-botwa/
rm -rf /tmp/botwa-crm
cd /root/crm-botwa

# 2. Tes lokal (tanpa jaringan) dan cek env (hanya nama, nilai tidak dicetak)
node --version          # harus 18+
node test.js
grep -oE '^(SUPABASE_URL|SUPABASE_SERVICE_KEY|WEBHOOK_SECRET)=' /root/baileys-botwa/.env

# 3. Satu putaran mode cek: TIDAK kirim, TIDAK ubah data, cuma log apa yang akan dikirim
node index.js --cek

# 4. Jalankan sebagai proses pm2 baru (tidak restart proses lain)
pm2 start ecosystem.config.js
pm2 save
pm2 logs crm-botwa --lines 30 --nostream
```

Tidak ada dependency npm, jadi tidak perlu `npm install`.

## Operasional

- Matikan sementara: saklar **Kirim CRM** OFF di dashboard (proses tetap jalan, tidak kirim).
- Matikan total: `pm2 stop crm-botwa`
- Update kode: ulangi langkah 1 lalu `node test.js` dan `node index.js --cek`, baru `pm2 restart crm-botwa` (hanya proses ini).
- Satu putaran manual: `node index.js --sekali`
- Halaman Follow up CRM menampilkan kapan pengirim terakhir jalan (`crm_pengaturan.pengirim_cek_at`).

## Env

Dibaca dari `process.env`, lalu file `CRM_ENV_FILE` (default `/root/baileys-botwa/.env`):
`SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `WEBHOOK_SECRET`, opsional `CRM_GATEWAY_URL`
(default `http://127.0.0.1:3003`). Tidak ada secret di repo.
