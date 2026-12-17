-- Sudah dijalankan di Supabase BotWa (17 Des 2026). Disimpan untuk catatan.
create table if not exists public.wa_gagal_kirim (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  user_id uuid,
  session_id text,
  cs_nama text,
  cs_phone text,
  group_jid text not null,
  route text,
  status int,
  alasan text,
  pesan_awal text,
  dilaporkan_at timestamptz
);
create index if not exists wa_gagal_kirim_created_idx on public.wa_gagal_kirim (created_at desc);
alter table public.wa_gagal_kirim enable row level security;
