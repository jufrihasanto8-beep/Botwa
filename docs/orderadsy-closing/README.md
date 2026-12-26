# Closing Botwa → order ADSY (buat CAPI Purchase)

Tiap ada order baru di Botwa (closing bot, closing manual CS, TF yang di-ACC, atau insert dari mana pun),
Botwa ngirim data closing ke order ADSY. Order ADSY ngubah lead-nya jadi **closing** persis kayak tombol
"Konfirmasi Closing", lalu kirim event **Purchase** ke Meta CAPI.

- Lead **CTWA dilewati** (ga lewat form, ga ada di order ADSY).
- Dihitung closing **saat order dibuat** di Botwa (bukan nunggu paket sampai).
- Cuma user perusahaan **Adsy** (tabel `companies`), user lain dilewati.

## Bagian Botwa (sudah di PR ini)

| File | Isi |
|---|---|
| `sql/2026-12-26-orderadsy-closing.sql` | Kolom `orderadsy_*` di `orders_new`. Default `'antri'` cuma untuk order baru. |
| `api/_lib/orderadsy.js` | Klaim order (anti dobel) → cek ADSY/CTWA → kirim → catat status, retry max 6x. |
| `api/orderadsy-closing.js` | Dipanggil crontab VPS tiap 5 menit buat nyapu antrean + retry. POST `{order_id, ulang}` buat kirim ulang manual. |
| `api/_lib/order.js`, `api/save-settings.js`, `api/qc-transfer.js` | Habis insert `orders_new` langsung kirim di belakang (tidak blok bot). |
| `api/gmail.js` | Order ID dari email form order ADSY disimpan di `conversations.state.form_order_id` (dulu dibuang). POST form_token juga terima `order_id`. |

### Env Vercel project botwa

| Env | Isi |
|---|---|
| `ORDERADSY_CLOSING_URL` | URL endpoint di order ADSY, mis. `https://<domain-order-adsy>/api/closing-dari-botwa` |
| `ORDERADSY_CLOSING_SECRET` | String acak panjang, sama persis dengan env di order ADSY |
| `ORDERADSY_CLOSING_SINCE` | (opsional) waktu ISO mulai aktif, mis. `2026-12-27T00:00:00+07:00`. Order sebelum ini tidak pernah dikirim. |
| `ORDERADSY_COMPANY` | (opsional) nama perusahaan di tabel `companies`, default `Adsy` |
| `CRON_SECRET` | sudah ada, dipakai crontab VPS |

Selama `ORDERADSY_CLOSING_URL` / `ORDERADSY_CLOSING_SECRET` kosong, **tidak ada yang jalan** (aman di-merge duluan).
Cron cuma nyapu order 24 jam terakhir, jadi ga ada backfill order lama.

### Crontab VPS (sapu antrean + retry tiap 5 menit)

Pengiriman utama tidak butuh cron (tiap closing langsung dikirim). Cron ini cuma buat order yang gagal
atau masuk dari jalur lain. Tidak pakai cron Vercel biar ga kena limit cron. Tambahkan di `crontab -e` VPS,
sama kayak cron follow-up yang sudah ada (ganti `ISI_CRON_SECRET` dengan nilai CRON_SECRET di Vercel botwa):

```cron
*/5 * * * * curl -s -m 55 -H "Authorization: Bearer ISI_CRON_SECRET" https://csadsy.vercel.app/api/orderadsy-closing > /dev/null 2>&1
```

Selama env order ADSY belum diisi, panggilan ini langsung selesai tanpa query database.

### Status di `orders_new.orderadsy_status`

`antri` → `mengirim` → `terkirim` | `tidak_ketemu` (lead ga ada di order ADSY, final) | `dilewati` (CTWA / bukan ADSY / cancelled / tanpa WA) | `gagal` (dicoba lagi tiap ≥10 menit) | `gagal_permanen` (6x gagal).

Kirim ulang manual satu order:
```bash
curl -X POST https://csadsy.vercel.app/api/orderadsy-closing \
  -H "x-cron-secret: $CRON_SECRET" -H "Content-Type: application/json" \
  -d '{"order_id":"<uuid orders_new>","ulang":true}'
```

## Yang dikirim Botwa

`POST ORDERADSY_CLOSING_URL`, header `x-orderadsy-secret: <ORDERADSY_CLOSING_SECRET>`, body JSON:

```json
{
  "event": "closing",
  "botwa_order_id": "3f6c...-uuid",
  "event_id": "3f6c...-uuid",
  "orderadsy_order_id": "b1e2...-uuid atau null",
  "wa": "6281234567890",
  "nama": "Bu Siti",
  "kode_produk": "NSR",
  "produk_nama": "Notelli Serum",
  "produk_laporan": "Notelli",
  "advertiser": "Zaki",
  "qty": 2,
  "harga_produk": 139000,
  "ongkir": 63750,
  "fee_cod": 6083,
  "total": 208833,
  "metode": "cod",
  "sumber": "form",
  "kota": "Kota Semarang",
  "provinsi": "Jawa Tengah",
  "closing_at": "2026-12-26T10:50:00.000Z"
}
```

- `orderadsy_order_id` = Order ID yang ada di email notif form order ADSY. Kalau ada, ini cara nyocokin paling pasti.
  Isinya kosong untuk lead yang masuk sebelum PR ini, atau kalau email-nya ga ada baris "Order ID".
- `kode_produk` = SKU produk di Botwa (NSR, PG, ONR, HRB, JWR, NRA, KOI, ORI, TBY, BST). Kalau kode di order ADSY beda, petakan di sana.
- `harga_produk` = harga paket untuk semua qty (bukan harga satuan). `total` = yang dibayar customer (produk + ongkir + fee COD).
- `event_id` = `botwa_order_id`. Pakai ini sebagai `event_id` CAPI.

## Yang perlu dibikin di order ADSY

Satu endpoint, mis. `api/closing-dari-botwa.js`:

1. **Cek secret**: header `x-orderadsy-secret` harus sama dengan env `BOTWA_CLOSING_SECRET`. Kalau beda → `401`.
2. **Cari lead**:
   - Kalau `orderadsy_order_id` ada → cari lead dengan id itu.
   - Kalau tidak ketemu → cari lead terbaru dengan nomor WA sama (samakan format 62/08) + produk sama (`kode_produk`),
     dibuat maksimal 14 hari terakhir, yang statusnya belum closing/batal.
   - Kalau tetap tidak ketemu → balas `404 {"ok":false,"status":"not_found"}`. Ini normal (lead inbound, bukan dari form). Botwa catat `tidak_ketemu` dan berhenti.
3. **Sudah closing?** Kalau lead sudah closing (CS klik manual duluan) → balas `200 {"ok":true,"status":"already"}` dan **jangan** kirim CAPI lagi.
4. **Ubah jadi closing** dengan qty, harga, total, metode dari Botwa, sama persis kayak yang dilakukan tombol "Konfirmasi Closing".
   Simpan juga `botwa_order_id` di lead (buat jejak + dedup).
5. **Kirim CAPI Purchase** pakai data lead dari form: fbp, fbc, IP, user agent, URL form. `event_id = botwa_order_id`.
   Kalau tombol manual juga kirim Purchase, samakan `event_id`-nya (pakai id lead/order yang sama di dua jalur), biar Meta dedup.
6. Balas `200 {"ok":true,"status":"closing"}`.

Kalau CAPI gagal, tetap balas `200` (lead sudah closing) dan catat error-nya di order ADSY. Kalau balas 5xx, Botwa akan kirim ulang,
dan langkah 3 yang jaga biar ga dobel.

### Contoh kode (Vercel + Supabase, sesuaikan nama tabel/kolom)

Lihat `contoh-endpoint-order-adsy.js` di folder ini. Nama tabel `leads` dan kolom-kolomnya cuma contoh,
ganti sesuai skema order ADSY.
