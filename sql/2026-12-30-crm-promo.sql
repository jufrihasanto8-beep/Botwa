-- CRM tahap 5: Promo CRM (kampanye promo ke pelanggan lama).
-- Additive, aman dijalankan ulang. Tidak ada trigger, tidak menyentuh tabel lama.
-- Kampanye dibuat di halaman Promo CRM (status 'draft'). Saat dijadwalkan, halaman mengisi
-- daftar penerima (crm_promo_kirim) dari pelanggan yang paketnya sudah sampai sesuai segmen,
-- lalu status kampanye jadi 'terjadwal'. Pengirimnya crm-botwa (vps/crm-sender) yang sudah ada:
-- ikut saklar Kirim CRM, nomor tes, jam kirim, dan batas per nomor CS per hari.

create table if not exists crm_promo (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null,
  nama          text not null default '',
  product_ids   uuid[],                                   -- kosong = semua produk
  segmen        text not null default 'akan_habis'
                check (segmen in ('semua', 'akan_habis', 'sudah_habis', 'masih_pakai', 'belum_repeat', 'sudah_repeat')),
  hari_habis    integer not null default 7 check (hari_habis between 0 and 90),   -- untuk segmen akan_habis
  variasi       text[],
  gambar_url    text,
  kirim_at      timestamptz,                              -- mulai dikirim (WIB di halaman)
  status        text not null default 'draft'
                check (status in ('draft', 'terjadwal', 'selesai', 'batal')),
  jumlah_target integer not null default 0,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists crm_promo_user_idx on crm_promo (user_id, status);

create table if not exists crm_promo_kirim (
  id              uuid primary key default gen_random_uuid(),
  promo_id        uuid not null references crm_promo(id) on delete cascade,
  user_id         uuid not null,
  customer_id     uuid,
  conversation_id uuid,
  order_id        uuid,                                   -- order acuan (paket terakhir yang sampai)
  product_id      uuid,
  status          text not null default 'menunggu'
                  check (status in ('menunggu', 'mengirim', 'terkirim', 'gagal', 'batal')),
  alasan          text,
  error           text,
  percobaan       integer not null default 0,
  pesan           text,
  dikirim_ke      text,
  session_id      text,
  wamid           text,
  tes_at          timestamptz,
  sent_at         timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (promo_id, customer_id, product_id)
);
create index if not exists crm_promo_kirim_status_idx on crm_promo_kirim (status, promo_id);
create index if not exists crm_promo_kirim_sesi_idx   on crm_promo_kirim (session_id, sent_at);

alter table crm_promo       disable row level security;
alter table crm_promo_kirim disable row level security;

notify pgrst, 'reload schema';
