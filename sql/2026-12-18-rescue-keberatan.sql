-- Jawaban penyelamat per kelompok keberatan (mahal / COD ditolak / tunda / ragu)
-- Jalankan SEKALI di Supabase SQL editor (project BotWa) sebelum / bersamaan dengan deploy PR ini.
-- Kode bot aman walau SQL ini belum dijalankan: saklar dianggap mati.

-- 1) Saklar per produk. Default mati → produk lain tidak berubah.
alter table public.products
  add column if not exists rescue_keberatan boolean not null default false;

comment on column public.products.rescue_keberatan is
  'Jawaban penyelamat untuk customer yang bilang mahal / minta COD di wilayah tanpa COD / nunda / ragu. Default mati.';

-- 2) Laporan closing per kelompok, untuk dibandingkan sebelum vs sesudah saklar dinyalakan.
--    Kelompok dihitung dari isi pesan customer (regex sama dengan api/_lib/keberatan.js), jadi periode
--    sebelum saklar ada juga bisa dihitung dengan cara yang sama.
--    Satu chat bisa masuk lebih dari satu kelompok. Closing = ada baris di orders_new untuk chat itu.
--    p_min_pesan: minimal pesan customer supaya chat dihitung (default 3, sama seperti uji teman gan).
create or replace function public.laporan_keberatan(
  p_product_ids uuid[],
  p_mulai timestamptz,
  p_akhir timestamptz,
  p_min_pesan int default 3
)
returns table (kelompok text, chat int, closing int, cr_persen numeric)
language sql
stable
as $$
  with c as (
    select cv.id, cv.state,
           exists (select 1 from orders_new o where o.conversation_id = cv.id) as closed
    from conversations cv
    where cv.product_id = any (p_product_ids)
      and cv.created_at >= p_mulai and cv.created_at < p_akhir
  ),
  m as (
    select c.id, c.closed,
      count(cm.id) as n_pesan,
      ((c.state -> 'ongkir' ->> 'cod_available') = 'false'
        and bool_or(cm.isi ~* '\ycod\y')) as cod_ditolak,
      bool_or(cm.isi ~* '(mahal|kemahalan|ongkir.{0,15}(gede|besar|tinggi|banyak|lebih)|ga ada (diskon|potongan)|bisa kurang|\ynego|murahin|kurangin)') as mahal,
      bool_or(cm.isi ~* '(nanti (dulu|aja|saja|kabari|kabarin|kalau|klo)|besok aja|pikir.?pikir|gajian|(belum|blm|ga|gak|lagi ga) (ada|punya) (uang|dana|duit)|tanggal muda|ditunda|nunggu (gajian|uang|duit)|lain kali)') as tunda,
      bool_or(cm.isi ~* '(\yasli\y.{0,10}(ga|gak|nggak|tidak|ngga|kah|\?)|palsu|bpom|beneran (ampuh|manjur|berhasil)|ampuh (ga|gak|nggak|kah)|manjur|efek samping|tipu|aman (ga|gak|nggak|kah))') as ragu
    from c
    left join conv_messages cm on cm.conversation_id = c.id and cm.role = 'customer'
    group by c.id, c.closed, c.state
  ),
  g as (
    select 'semua chat'::text as k, closed from m
    union all select 'cod_ditolak', closed from m where cod_ditolak and n_pesan >= p_min_pesan
    union all select 'mahal',       closed from m where mahal       and n_pesan >= p_min_pesan
    union all select 'tunda',       closed from m where tunda       and n_pesan >= p_min_pesan
    union all select 'ragu',        closed from m where ragu        and n_pesan >= p_min_pesan
  )
  select k, count(*)::int, sum(closed::int)::int,
         round(100.0 * sum(closed::int) / nullif(count(*), 0), 1)
  from g
  group by k
  order by case k when 'semua chat' then 0 when 'cod_ditolak' then 1 when 'mahal' then 2 when 'tunda' then 3 else 4 end;
$$;

-- Contoh pakai (cs mara = Serumm notelli + Serum Notellii). Ganti tanggal nyala dengan tanggal saklar dinyalakan.
--   Sebelum : select * from laporan_keberatan(array['d0746d66-a5e1-4d2d-ada8-390656576a28','12b07f1e-6724-4e1b-883c-39977c945566']::uuid[], '2026-11-18', '2026-12-19');
--   Sesudah : select * from laporan_keberatan(array['d0746d66-a5e1-4d2d-ada8-390656576a28','12b07f1e-6724-4e1b-883c-39977c945566']::uuid[], '2026-12-19', now());
--   Pembanding (Notelli Ningsih, Ambar, saklar mati), periode sama dengan "Sesudah":
--     select * from laporan_keberatan(array['d9fa6306-1057-4ad4-9c16-3fe6e0ab62a8','6419606e-7d46-4e73-b922-b4d3ec855166']::uuid[], '2026-12-19', now());
-- Baris "semua chat" untuk cek efek musim: kalau CR semua chat ikut naik sama besar, kenaikan bukan dari saklar.

-- 3) Cek cepat dari tag yang disimpan bot (state.keberatan, mulai terisi setelah PR ini live).
--    rescue=true artinya chat itu dapat jawaban penyelamat (saklar nyala waktu tag pertama dibuat).
--   select k.key as kelompok, (cv.state->'keberatan'->>'rescue')::boolean as rescue,
--          count(*) as chat, count(o.id) as closing
--   from conversations cv
--   cross join lateral jsonb_object_keys(case when jsonb_typeof(cv.state->'keberatan')='object' then cv.state->'keberatan' else '{}'::jsonb end) as k(key)
--   left join lateral (select id from orders_new where conversation_id = cv.id limit 1) o on true
--   where k.key <> 'rescue' and cv.created_at >= '2026-12-19'
--   group by 1, 2 order by 1, 2;
