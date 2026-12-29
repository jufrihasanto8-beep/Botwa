-- Instruksi khusus AI per produk (dashboard: Produk > AI & Konsultasi).
-- Teksnya ditempel di akhir system prompt dan menang dari aturan umum untuk produk itu saja.
-- Kosong/NULL = prompt sama persis seperti sebelumnya.
-- ⚠️ Jalankan SEBELUM PR di-merge: dashboard produk dan api/followup.js sudah baca/simpan kolom ini.
alter table public.products add column if not exists instruksi_khusus text;
