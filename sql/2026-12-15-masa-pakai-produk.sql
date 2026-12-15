-- Masa pakai 1 pcs produk (hari), dipakai modul customer lama / FU repeat order
-- untuk memperkirakan kapan barang habis: masa_pakai_hari × qty yang dibeli.
-- Kosong (NULL) → kode pakai cadangan 30 hari (env REPEAT_HARI_PER_BOX).
-- BELUM dijalankan di Supabase. Jalankan SEBELUM merge PR yang memakainya.

alter table public.products
  add column if not exists masa_pakai_hari integer
  check (masa_pakai_hari is null or (masa_pakai_hari between 1 and 365));

comment on column public.products.masa_pakai_hari is
  'Perkiraan 1 pcs habis berapa hari. Dipakai untuk menghitung kapan customer lama perlu repeat order.';

-- Contoh isi (BELUM dijalankan, angka 14 masih contoh dari Alam, pastikan dulu):
-- update public.products set masa_pakai_hari = 14
--  where aktif and nama ilike '%notel%';
