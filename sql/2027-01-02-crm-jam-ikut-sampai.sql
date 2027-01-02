-- CRM Follow up: jam kirim bisa ikut jam paket sampai (biar kiriman tersebar, ga numpuk di satu jam).
-- Additive, aman dijalankan ulang. Tidak ada trigger, tidak menyentuh tabel lama.
-- crm_fu_aturan.jam_mode:
--   'tetap'       = seperti sebelumnya: tanggal jadwal + jam di rule (default, rule lama tidak berubah)
--   'ikut_sampai' = tanggal jadwal + jam paket sampai (WIB) + acak 0–20 menit.
--                   Kalau jatuh di luar jam kirim (crm_pengaturan jam_mulai–jam_selesai, default 08:00–20:00),
--                   digeser ke awal jam kirim berikutnya + acak 0–120 menit supaya tidak numpuk di jam buka.
-- Acaknya tetap (dari id order + id rule), jadi jadwal tidak berubah-ubah tiap crm_refresh_jadwal jalan.
-- crm-botwa di VPS memanggil crm_refresh_jadwal tiap putaran, jadi tidak perlu diupdate.

alter table crm_fu_aturan add column if not exists jam_mode text not null default 'tetap';
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'crm_fu_aturan_jam_mode_check') then
    alter table crm_fu_aturan add constraint crm_fu_aturan_jam_mode_check check (jam_mode in ('tetap', 'ikut_sampai'));
  end if;
end $$;

create or replace function crm_jadwal_waktu(
  p_sampai timestamptz, p_tanggal date, p_jam time, p_jam_mode text,
  p_mulai time, p_selesai time, p_kunci text)
returns timestamptz
language plpgsql
stable
as $$
declare
  v_mulai   integer := extract(hour from coalesce(p_mulai, '08:00'::time))::int * 60 + extract(minute from coalesce(p_mulai, '08:00'::time))::int;
  v_selesai integer := extract(hour from coalesce(p_selesai, '20:00'::time))::int * 60 + extract(minute from coalesce(p_selesai, '20:00'::time))::int;
  v_acak    integer := abs(('x' || substr(md5(coalesce(p_kunci, '') || ':menit'), 1, 7))::bit(28)::int) % 21;
  v_sebar   integer;
  v_panjang integer;
  v_tgl     date := p_tanggal;
  v_menit   integer;
  v_dalam   boolean;
begin
  if p_tanggal is null then return null; end if;
  if coalesce(p_jam_mode, 'tetap') <> 'ikut_sampai' or p_sampai is null then
    return (p_tanggal + coalesce(p_jam, '10:00'::time)) at time zone 'Asia/Jakarta';
  end if;

  v_menit := extract(hour from (p_sampai at time zone 'Asia/Jakarta'))::int * 60
           + extract(minute from (p_sampai at time zone 'Asia/Jakarta'))::int + v_acak;
  if v_menit >= 1440 then v_tgl := v_tgl + 1; v_menit := v_menit - 1440; end if;

  if v_selesai = v_mulai then                       -- jam kirim 24 jam
    v_dalam := true; v_panjang := 1440;
  elsif v_selesai > v_mulai then
    v_dalam := v_menit >= v_mulai and v_menit < v_selesai; v_panjang := v_selesai - v_mulai;
  else                                              -- jam kirim lewat tengah malam (mis. 20:00–02:00)
    v_dalam := v_menit >= v_mulai or v_menit < v_selesai; v_panjang := 1440 - v_mulai + v_selesai;
  end if;

  if not v_dalam then
    v_sebar := abs(('x' || substr(md5(coalesce(p_kunci, '') || ':sebar'), 1, 7))::bit(28)::int)
             % greatest(1, least(120, v_panjang - 1));
    if v_selesai > v_mulai and v_menit >= v_selesai then v_tgl := v_tgl + 1; end if;
    v_menit := v_mulai + v_sebar;
    if v_menit >= 1440 then v_tgl := v_tgl + 1; v_menit := v_menit - 1440; end if;
  end if;

  return (v_tgl + make_interval(mins => v_menit)) at time zone 'Asia/Jakarta';
end;
$$;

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
      crm_jadwal_waktu(
        o.sampai_at,
        case when a.patokan = 'sampai'
             then (o.sampai_at at time zone 'Asia/Jakarta')::date + a.hari
             else (o.sampai_at at time zone 'Asia/Jakarta')::date
                  + p.durasi_konsumsi_hari * greatest(coalesce(o.qty, 1), 1) - a.hari
        end,
        a.jam, a.jam_mode, pg.jam_mulai, pg.jam_selesai, o.id::text || a.id::text) as jadwal_at
    from o
    join crm_fu_aturan a on a.user_id = o.user_id and a.aktif
      and (coalesce(cardinality(a.product_ids), 0) = 0 or o.product_id = any(a.product_ids))
    join products p on p.id = o.product_id
    left join crm_pengaturan pg on pg.user_id = o.user_id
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
          then crm_jadwal_waktu(o.sampai_at, (o.sampai_at at time zone 'Asia/Jakarta')::date + a.hari,
                                a.jam, a.jam_mode, pg.jam_mulai, pg.jam_selesai, o.id::text || a.id::text)
        when p.durasi_konsumsi_hari is not null
          then crm_jadwal_waktu(o.sampai_at, (o.sampai_at at time zone 'Asia/Jakarta')::date
                                + p.durasi_konsumsi_hari * greatest(coalesce(o.qty, 1), 1) - a.hari,
                                a.jam, a.jam_mode, pg.jam_mulai, pg.jam_selesai, o.id::text || a.id::text)
      end as jadwal_baru
    from crm_fu_jadwal j
    join orders_new o on o.id = j.order_id
    left join crm_fu_aturan a on a.id = j.aturan_id
    left join products p on p.id = j.product_id
    left join conversations c on c.id = j.conversation_id
    left join crm_pengaturan pg on pg.user_id = j.user_id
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

notify pgrst, 'reload schema';
