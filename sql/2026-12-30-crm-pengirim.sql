-- CRM tahap 3: pengaturan pengirim Follow up CRM + kolom status kirim di jadwal.
-- Additive, aman dijalankan ulang. Tidak mengubah trigger/alur order.
-- Pengirimnya proses VPS terpisah (vps/crm-sender, pm2 "crm-botwa").
-- Selama crm_pengaturan.kirim_aktif = false (default), TIDAK ADA pesan dikirim.

create table if not exists crm_pengaturan (
  user_id           uuid primary key,
  kirim_aktif       boolean not null default false,          -- saklar "Kirim CRM"
  nomor_tes         text,                                    -- diisi = semua kiriman CRM ke nomor ini saja
  jam_mulai         time not null default '08:00',           -- jam kirim WIB
  jam_selesai       time not null default '20:00',
  batas_per_nomor   integer not null default 20 check (batas_per_nomor between 1 and 200), -- per nomor CS per hari
  jeda_chat_jam     integer not null default 3 check (jeda_chat_jam between 0 and 72),     -- tunda kalau customer baru chat
  maks_coba         integer not null default 3 check (maks_coba between 1 and 10),
  pengirim_cek_at   timestamptz,                             -- diisi pengirim VPS tiap putaran
  updated_at        timestamptz not null default now()
);

alter table crm_fu_jadwal add column if not exists percobaan  integer not null default 0;
alter table crm_fu_jadwal add column if not exists error      text;
alter table crm_fu_jadwal add column if not exists wamid      text;
alter table crm_fu_jadwal add column if not exists pesan      text;
alter table crm_fu_jadwal add column if not exists dikirim_ke text;
alter table crm_fu_jadwal add column if not exists session_id text;
alter table crm_fu_jadwal add column if not exists tes_at     timestamptz;  -- terkirim ke nomor tes (jadwal asli tetap menunggu)

-- status baru 'mengirim' = sedang dikirim (dipegang pengirim, cegah kirim dobel)
alter table crm_fu_jadwal drop constraint if exists crm_fu_jadwal_status_check;
alter table crm_fu_jadwal add constraint crm_fu_jadwal_status_check
  check (status in ('menunggu', 'ditahan', 'lewat', 'batal', 'terkirim', 'gagal', 'mengirim'));

alter table crm_pengaturan disable row level security;

create index if not exists crm_fu_jadwal_kirim_idx on crm_fu_jadwal (status, jadwal_at);
create index if not exists crm_fu_jadwal_sesi_idx  on crm_fu_jadwal (session_id, sent_at);

notify pgrst, 'reload schema';
