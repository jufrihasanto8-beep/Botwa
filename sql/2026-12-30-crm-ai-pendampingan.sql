-- CRM tahap 4: saklar "AI Pendampingan CRM" per produk. Default MATI.
-- Additive, aman dijalankan ulang. Selama mati, webhook jalan persis seperti sebelumnya.
-- Nyala = chat pelanggan yang paket terakhirnya sudah sampai dibalas mode pendampingan
-- (api/_lib/crm-reply.js). Mau order lagi -> dibuatkan chat baru, closing pakai alur lama.

alter table products add column if not exists crm_ai_pendampingan boolean not null default false;

notify pgrst, 'reload schema';
