-- Bot Grup WA ADSY — jalankan SEKALI di Supabase (SQL Editor) sebelum/bersamaan deploy.
-- Aman: cuma bikin 2 tabel baru, tidak mengubah tabel yang sudah ada.

-- Grup WA yang boleh dijawab bot
create table if not exists public.group_bot_groups (
  group_jid   text primary key,                 -- contoh: 120363xxxxxxxx@g.us (lihat lewat Baileys /groups)
  nama        text,
  session_id  text,                             -- opsional: cuma nomor WA (wa_session_id) ini yang jawab
  allow_pii   boolean not null default false,   -- true = tampilkan nama/HP/alamat customer lengkap
  aktif       boolean not null default true,
  created_at  timestamptz not null default now()
);

-- Log tanya-jawab (juga dipakai buat dedup + batas per jam)
create table if not exists public.group_bot_logs (
  id          uuid primary key default gen_random_uuid(),
  msg_id      text unique,
  group_jid   text not null,
  session_id  text,
  sender      text,
  question    text,
  answer      text,
  tools       jsonb,
  error       text,
  duration_ms integer,
  created_at  timestamptz not null default now()
);
create index if not exists group_bot_logs_group_created_idx on public.group_bot_logs (group_jid, created_at desc);

-- Cuma server (service key) yang boleh akses
alter table public.group_bot_groups enable row level security;
alter table public.group_bot_logs  enable row level security;

-- Daftarkan grup (ganti JID & nama):
-- insert into public.group_bot_groups (group_jid, nama) values ('120363xxxxxxxx@g.us', 'Tim ADSY');
