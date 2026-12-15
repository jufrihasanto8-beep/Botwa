-- FU repeat order: cegah pesan dobel kalau /api/followup terpanggil 2x bersamaan.
-- Kode insert baris followup_queue DULU, baru kirim WA. Index ini bikin insert kedua
-- (percakapan + stage + hari yang sama) gagal, jadi panggilan kedua tidak ikut kirim.
-- Hanya berlaku untuk stage repeat_*; FU lain tidak tersentuh.
-- BELUM dijalankan di Supabase. Jalankan sebelum FU repeat dinyalakan.

create unique index if not exists followup_queue_repeat_unik
  on public.followup_queue (conversation_id, fu_stage, fu_day)
  where fu_stage like 'repeat\_%';
