-- Kolom baru: sumber lead per produk (tab Info produk).
--   'form' = semua chat baru produk ini dilabel form (state.is_form_lead = true),
--            walau token order ADSY tidak datang. Chat dari klik iklan (referral) tetap ctwa.
--   'ctwa' / null = perilaku lama (chat tanpa referral = inbound).
-- Jalankan SEBELUM merge PR, karena halaman produk ikut menyimpan kolom ini.

alter table products
  add column if not exists sumber_lead text;

alter table products
  drop constraint if exists products_sumber_lead_check;
alter table products
  add constraint products_sumber_lead_check check (sumber_lead in ('form', 'ctwa'));

-- Isi awal (Alam, 28 Des): semua produk CS ADSY jadi Form, kecuali 2 produk yang
-- beneran jalan iklan CTWA:
--   cae72716-... Herbapil (CS Riska, advertiser Fajar)
--   6cb60e86-... PRIMAGOLD AKMAL (CS Inggrid, advertiser Akmal)
-- Hanya yang belum diset, jadi aman dijalankan ulang.
-- Produk Idola Group (34189be4..., cebe7614...) dibiarkan kosong = perilaku lama.
update products
set sumber_lead = case
      when id in ('cae72716-4ddd-49f3-9d71-52990d52da8d', '6cb60e86-ecd1-4f19-9d45-b3c638d481ca') then 'ctwa'
      else 'form'
    end
where sumber_lead is null
  and user_id not in ('34189be4-30b2-440c-b3b2-642c5d8979db', 'cebe7614-87dd-406a-a6ca-3319bc64634f');
