-- CRM tahap 2: aturan Follow up CRM per produk + tabel jadwal.
-- TIDAK ADA YANG DIKIRIM. Tabel ini cuma menyimpan jadwal; pengirim (tahap 3, VPS)
-- belum ada. Tidak ada trigger di orders_new, jadi alur order/tracking tidak tersentuh.
-- Aman dijalankan ulang.
--
-- Cara kerja:
--   crm_fu_aturan  = baris aturan per produk, diatur di halaman Follow up CRM.
--                    patokan 'sampai' : H+N setelah paket sampai
--                    patokan 'habis'  : N hari sebelum perkiraan habis
--                                       (sampai + durasi_konsumsi_hari x qty box)
--                    mode 'template'  : isi dikirim apa adanya ({nama}, {produk} diganti)
--                    mode 'ai'        : isi = instruksi buat AI menulis pesannya (tahap 3/4)
--   crm_fu_jadwal  = satu baris per order yang sudah sampai x aturan.
--   crm_refresh_jadwal(user, sejak_hari) = bikin jadwal yang belum ada + cek aturan berhenti.
--     Tanpa sejak_hari: hanya order yang sampai SETELAH aturannya dibuat (order baru).
--     Dengan sejak_hari: ikut order yang sampai N hari terakhir (backfill).
--     Jadwal yang waktunya sudah lewat > 12 jam ditandai 'lewat' (tidak akan dikirim).
--   Aturan berhenti (dicek tiap refresh, untuk jadwal 'menunggu'/'ditahan'):
--     batal  : sudah_repeat (ada order produk sama setelah paket sampai),
--              order_batal (order cancelled / RTS), aturan_dihapus
--     ditahan: komplain (chat sedang eskalasi), aturan_nonaktif, durasi_kosong
--              -> balik ke 'menunggu' sendiri kalau penyebabnya hilang

create table if not exists crm_fu_aturan (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null,
  product_id  uuid not null references products(id) on delete cascade,
  urutan      integer not null default 1,
  nama        text not null default '',
  patokan     text not null default 'sampai' check (patokan in ('sampai', 'habis')),
  hari        integer not null default 1 check (hari between 0 and 365),
  jam         time not null default '10:00',
  mode        text not null default 'template' check (mode in ('template', 'ai')),
  isi         text not null default '',
  aktif       boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists crm_fu_aturan_produk_idx on crm_fu_aturan (product_id);
create index if not exists crm_fu_aturan_user_idx on crm_fu_aturan (user_id);

create table if not exists crm_fu_jadwal (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null,
  product_id      uuid not null,
  order_id        uuid not null references orders_new(id) on delete cascade,
  customer_id     uuid,
  conversation_id uuid,
  aturan_id       uuid references crm_fu_aturan(id) on delete set null,
  jadwal_at       timestamptz not null,
  status          text not null default 'menunggu'
                  check (status in ('menunggu', 'ditahan', 'lewat', 'batal', 'terkirim', 'gagal')),
  alasan          text,
  sent_at         timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (order_id, aturan_id)
);
create index if not exists crm_fu_jadwal_user_status_idx on crm_fu_jadwal (user_id, status, jadwal_at);
create index if not exists crm_fu_jadwal_order_idx on crm_fu_jadwal (order_id);

-- Sama seperti products / orders_new: dibaca-tulis langsung dari dashboard (anon key).
alter table crm_fu_aturan disable row level security;
alter table crm_fu_jadwal disable row level security;

create or replace function crm_refresh_jadwal(p_user_id uuid default null, p_sejak_hari integer default null)
returns json
language plpgsql
as $$
declare
  v_dibuat  integer := 0;
  v_ubah    integer := 0;
begin
  -- 1) Bikin jadwal yang belum ada: order terakhir yang sampai per customer+produk,
  --    belum ada order produk sama sesudahnya, punya aturan aktif.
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
    join crm_fu_aturan a on a.product_id = o.product_id and a.user_id = o.user_id and a.aktif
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

  -- 2) Hitung ulang jadwal yang belum dikirim (aturan bisa diedit) + aturan berhenti.
  with j as (
    select j.id, j.status, j.alasan, j.jadwal_at,
      a.id as a_id, a.aktif, a.patokan,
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
