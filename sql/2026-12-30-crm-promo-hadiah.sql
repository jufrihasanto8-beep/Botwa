-- CRM: hadiah Promo CRM yang beneran dipotong pas repeat order.
-- Additive, aman dijalankan ulang. Tidak ada trigger, tidak menyentuh tabel lama.
-- crm_promo.hadiah memakai format nama hadiah spin wheel yang sudah dipahami pemotong voucher lama:
--   'Gratis Ongkir' | 'Potongan Ongkir Rp 10.000' | 'Potongan Ongkir 20%' | 'Diskon Produk 10%'
-- Saat pelanggan bilang mau order lagi lewat AI Pendampingan, api/_lib/crm-reply.js memasang hadiah
-- ini sebagai state.active_voucher di chat repeat (alur closing lama yang memotong harganya), lalu
-- menandai crm_promo_kirim.hadiah_dipasang_at supaya tidak dipakai dua kali.

alter table crm_promo add column if not exists hadiah text;
alter table crm_promo add column if not exists berlaku_hari integer not null default 14;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'crm_promo_berlaku_hari_check') then
    alter table crm_promo add constraint crm_promo_berlaku_hari_check check (berlaku_hari between 1 and 90);
  end if;
end $$;

alter table crm_promo_kirim add column if not exists hadiah_dipasang_at timestamptz;
alter table crm_promo_kirim add column if not exists hadiah_conversation_id uuid;
create index if not exists crm_promo_kirim_customer_idx on crm_promo_kirim (customer_id, status, sent_at);

notify pgrst, 'reload schema';
