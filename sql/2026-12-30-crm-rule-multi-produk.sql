-- CRM: rule Follow up CRM bisa untuk beberapa produk sekaligus + variasi pesan + gambar.
-- Lanjutan dari 2026-12-30-crm-jadwal-fu.sql (jalankan setelah file itu). Aman dijalankan ulang.
-- Tetap TIDAK ADA YANG DIKIRIM; pengirim = tahap 3.
--
--   product_ids : daftar produk rule ini. Kosong / null = berlaku semua produk milik CS itu.
--                 Kolom lama product_id tetap ada (diisi produk pertama, boleh kosong).
--   variasi     : beberapa variasi template pesan; pengirim (tahap 3) pilih salah satu acak.
--                 Kolom lama isi = variasi pertama.
--   gambar_url  : gambar opsional (bucket followup-media, sama seperti Follow-up biasa).

alter table crm_fu_aturan alter column product_id drop not null;
alter table crm_fu_aturan add column if not exists product_ids uuid[];
alter table crm_fu_aturan add column if not exists variasi text[];
alter table crm_fu_aturan add column if not exists gambar_url text;

update crm_fu_aturan set product_ids = array[product_id]
where product_ids is null and product_id is not null;
update crm_fu_aturan set variasi = array[isi]
where variasi is null and coalesce(isi, '') <> '';

create or replace function crm_refresh_jadwal(p_user_id uuid default null, p_sejak_hari integer default null)
returns json
language plpgsql
as $$
declare
  v_dibuat  integer := 0;
  v_ubah    integer := 0;
begin
  -- 1) Bikin jadwal yang belum ada: order terakhir yang sampai per customer+produk,
  --    belum ada order produk sama sesudahnya, punya rule aktif untuk produk itu
  --    (product_ids kosong = semua produk).
  with o as (
    select o.*
    from orders_new o
    where o.sampai and o.sampai_at is not null
      and o.status is distinct from 'cancelled'
      and (p_user_id is null or o.user_id = p_user_id)
      and not exists (
        select 1 from orders_new n
        where n.product_id = o.product_id and n.customer_id = o.customer_id
          and n.id <> o.id and n.status is distinct from 'cancelled'
          and n.created_at > o.sampai_at)
  ), calon as (
    select o.user_id, o.product_id, o.id as order_id, o.customer_id, o.conversation_id, a.id as aturan_id,
      ((case when a.patokan = 'sampai'
              then (o.sampai_at at time zone 'Asia/Jakarta')::date + a.hari
              else (o.sampai_at at time zone 'Asia/Jakarta')::date
                   + p.durasi_konsumsi_hari * greatest(coalesce(o.qty, 1), 1) - a.hari
         end) + a.jam) at time zone 'Asia/Jakarta' as jadwal_at
    from o
    join crm_fu_aturan a on a.user_id = o.user_id and a.aktif
      and (coalesce(cardinality(a.product_ids), 0) = 0 or o.product_id = any(a.product_ids))
    join products p on p.id = o.product_id
    where (a.patokan = 'sampai' or p.durasi_konsumsi_hari is not null)
      and (case when p_sejak_hari is not null and p_user_id is not null
                then o.sampai_at >= now() - make_interval(days => p_sejak_hari)
                else o.sampai_at >= a.created_at end)
  ), ins as (
    insert into crm_fu_jadwal (user_id, product_id, order_id, customer_id, conversation_id, aturan_id, jadwal_at, status, alasan)
    select user_id, product_id, order_id, customer_id, conversation_id, aturan_id, jadwal_at,
           case when jadwal_at < now() - interval '12 hours' then 'lewat' else 'menunggu' end,
           case when jadwal_at < now() - interval '12 hours' then 'waktu_lewat' end
    from calon
    on conflict (order_id, aturan_id) do nothing
    returning 1
  )
  select count(*) into v_dibuat from ins;

  -- 2) Hitung ulang jadwal yang belum dikirim (rule bisa diedit) + aturan berhenti.
  with j as (
    select j.id, j.status, j.alasan, j.jadwal_at,
      a.id as a_id, a.aktif, a.patokan,
      (a.id is not null and coalesce(cardinality(a.product_ids), 0) > 0
        and not (o.product_id = any(a.product_ids))) as produk_dikeluarkan,
      p.durasi_konsumsi_hari as durasi,
      o.status as o_status, o.status_tracking,
      c.status as c_status,
      exists (
        select 1 from orders_new n
        where n.product_id = o.product_id and n.customer_id = o.customer_id
          and n.id <> o.id and n.status is distinct from 'cancelled'
          and n.created_at > o.sampai_at) as sudah_repeat,
      case
        when a.id is null then null
        when a.patokan = 'sampai'
          then (((o.sampai_at at time zone 'Asia/Jakarta')::date + a.hari) + a.jam) at time zone 'Asia/Jakarta'
        when p.durasi_konsumsi_hari is not null
          then (((o.sampai_at at time zone 'Asia/Jakarta')::date
                 + p.durasi_konsumsi_hari * greatest(coalesce(o.qty, 1), 1) - a.hari) + a.jam) at time zone 'Asia/Jakarta'
      end as jadwal_baru
    from crm_fu_jadwal j
    join orders_new o on o.id = j.order_id
    left join crm_fu_aturan a on a.id = j.aturan_id
    left join products p on p.id = j.product_id
    left join conversations c on c.id = j.conversation_id
    where j.status in ('menunggu', 'ditahan')
      and (p_user_id is null or j.user_id = p_user_id)
  ), hasil as (
    select id,
      coalesce(jadwal_baru, jadwal_at) as jadwal_at,
      case
        when a_id is null then 'batal'
        when produk_dikeluarkan then 'batal'
        when o_status = 'cancelled' or upper(coalesce(status_tracking, '')) in ('RTS', 'RETURN TO SHIPPER') then 'batal'
        when sudah_repeat then 'batal'
        when not aktif then 'ditahan'
        when patokan = 'habis' and durasi is null then 'ditahan'
        when c_status = 'eskalasi' then 'ditahan'
        when coalesce(jadwal_baru, jadwal_at) < now() - interval '12 hours' then 'lewat'
        else 'menunggu'
      end as st,
      case
        when a_id is null then 'aturan_dihapus'
        when produk_dikeluarkan then 'produk_dikeluarkan'
        when o_status = 'cancelled' or upper(coalesce(status_tracking, '')) in ('RTS', 'RETURN TO SHIPPER') then 'order_batal'
        when sudah_repeat then 'sudah_repeat'
        when not aktif then 'aturan_nonaktif'
        when patokan = 'habis' and durasi is null then 'durasi_kosong'
        when c_status = 'eskalasi' then 'komplain'
        when coalesce(jadwal_baru, jadwal_at) < now() - interval '12 hours' then 'waktu_lewat'
      end as al
    from j
  ), upd as (
    update crm_fu_jadwal t
    set status = h.st, alasan = h.al, jadwal_at = h.jadwal_at, updated_at = now()
    from hasil h
    where t.id = h.id
      and (t.status, coalesce(t.alasan, ''), t.jadwal_at) is distinct from (h.st, coalesce(h.al, ''), h.jadwal_at)
    returning 1
  )
  select count(*) into v_ubah from upd;

  return json_build_object('dibuat', v_dibuat, 'diubah', v_ubah);
end;
$$;
