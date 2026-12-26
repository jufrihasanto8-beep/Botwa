-- Closing Botwa → order ADSY (CAPI Purchase)
-- Tambah kolom status kirim di orders_new.
--
-- Urutannya penting:
--   1) kolom ditambah TANPA default → order lama tetap NULL (tidak pernah dikirim, ga ada backfill)
--   2) baru set DEFAULT 'antri' → semua order BARU dari jalur mana pun otomatis masuk antrean
-- Dua-duanya cuma ubah metadata tabel (cepat, tidak nulis ulang baris).

alter table public.orders_new
  add column if not exists orderadsy_status      text,
  add column if not exists orderadsy_attempts    integer not null default 0,
  add column if not exists orderadsy_last_try_at timestamptz,
  add column if not exists orderadsy_sent_at     timestamptz,
  add column if not exists orderadsy_note        text;

alter table public.orders_new
  alter column orderadsy_status set default 'antri';

-- Status: antri | mengirim | terkirim | tidak_ketemu | dilewati | gagal | gagal_permanen
comment on column public.orders_new.orderadsy_status is
  'Kirim closing ke order ADSY: antri, mengirim, terkirim, tidak_ketemu (lead ga ada di order ADSY), dilewati (CTWA / bukan ADSY / cancelled), gagal (dicoba lagi), gagal_permanen';

-- Index kecil khusus antrean (cuma baris yang masih perlu diproses) buat cron tiap 5 menit
create index if not exists orders_new_orderadsy_antrean_idx
  on public.orders_new (created_at)
  where orderadsy_status in ('antri', 'gagal', 'mengirim');

-- Cek setelah jalan:
--   select orderadsy_status, count(*) from orders_new where created_at > now() - interval '1 day' group by 1;
