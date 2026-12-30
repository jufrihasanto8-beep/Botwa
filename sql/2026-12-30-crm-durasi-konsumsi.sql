-- CRM tahap 1: durasi konsumsi per produk.
-- Satu kolom baru, boleh kosong. Tidak mengubah data lama, tidak dipakai webhook/AI.
--   durasi_konsumsi_hari = berapa hari 1 box habis dipakai customer.
--   Perkiraan habis di halaman CRM = tanggal sampai + durasi x qty box.
-- Aman dijalankan ulang. Halaman produk baru bisa menyimpan field ini
-- setelah kolom ada; sebelum itu field-nya tampil terkunci.

alter table products
  add column if not exists durasi_konsumsi_hari integer;

alter table products
  drop constraint if exists products_durasi_konsumsi_hari_check;
alter table products
  add constraint products_durasi_konsumsi_hari_check
  check (durasi_konsumsi_hari is null or (durasi_konsumsi_hari between 1 and 365));
