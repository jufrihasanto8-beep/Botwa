-- Pencocok wilayah DB-first v3: baca teks alamat bebas (mis. dari form lead) dan cari
-- kelurahan/kecamatan/kabupaten di tabel wilayah_id pakai pg_trgm (tanpa AI).
-- Dites read-only ke 271 alamat form (11-12 Des 2026): 213 TERKUNCI, 0 kecamatan salah.
--
-- Hasil (jsonb):
--   status     TERKUNCI | TEBAKAN | KAB_SAJA | NGGAK_KETEMU
--   kecamatan  diisi kalau TERKUNCI/TEBAKAN (bot hanya boleh langsung pakai kalau TERKUNCI)
--   kabupaten, provinsi, desa (kelurahan; null kalau tidak yakin)
--   kec_kand   [{kecamatan,kabupaten}]  kandidat untuk langkah AI (maks 80)
--   kel_kand   [{kelurahan,kecamatan,kabupaten}] kandidat desa untuk langkah AI (maks 8)
--
-- Butuh extension pg_trgm (sudah terpasang) + index gin_trgm di wilayah_id (sudah ada).
-- Jalankan sekali di Supabase SQL editor. Aman dijalankan ulang (create or replace).

create or replace function public.cari_wilayah_teks(p_teks text)
returns jsonb
language sql
stable
set search_path = public
as $fn$
with input(conv, alamat) as (select 'x'::text, left(coalesce(p_teks,''), 400)),
alias(a, b) as (values
  ('loteng','lombok tengah'),('lotim','lombok timur'),('lobar','lombok barat'),('klu','lombok utara'),
  ('kltm','kutai timur'),('kutim','kutai timur'),('kukar','kutai kartanegara'),('kubar','kutai barat'),
  ('tapteng','tapanuli tengah'),('taput','tapanuli utara'),('tapsel','tapanuli selatan'),
  ('sumut','sumatera utara'),('sumbar','sumatera barat'),('sumsel','sumatera selatan'),
  ('kaltim','kalimantan timur'),('kalsel','kalimantan selatan'),('kalbar','kalimantan barat'),
  ('kalteng','kalimantan tengah'),('kaltara','kalimantan utara'),
  ('sulsel','sulawesi selatan'),('sulut','sulawesi utara'),('sulteng','sulawesi tengah'),
  ('sultra','sulawesi tenggara'),('sulbar','sulawesi barat'),
  ('ntb','nusa tenggara barat'),('ntt','nusa tenggara timur'),
  ('jabar','jawa barat'),('jateng','jawa tengah'),('jatim','jawa timur'),('jogja','yogyakarta'),('jogjakarta','yogyakarta'),
  ('jakbar','jakarta barat'),('jaktim','jakarta timur'),('jaksel','jakarta selatan'),('jakut','jakarta utara'),('jakpus','jakarta pusat'),
  ('gn','gunung'),('kecatan','kecamatan'),('kcmtn','kecamatan'),('kelurhan','kelurahan'),('kab','kabupaten'),
  ('kec','kecamatan'),('kel','kelurahan'),('ds','desa'),('dsn','dusun'),
  ('smg','semarang'),('sby','surabaya'),('pdg','padang'),('bdg','bandung'),('jkt','jakarta'),('mks','makassar'),
  ('plg','palembang'),('pku','pekanbaru'),('bpn','balikpapan'),('smd','samarinda'),('mdn','medan'),('tng','tangerang'),
  ('tangsel','tangerang selatan'),('jogya','yogyakarta'),('yogya','yogyakarta'),('sleman','sleman'),
  ('minsel','minahasa selatan'),('minut','minahasa utara'),('mitra','minahasa tenggara'),
  ('halsel','halmahera selatan'),('halut','halmahera utara'),('halbar','halmahera barat'),('haltim','halmahera timur'),('halteng','halmahera tengah'),
  ('kmpong','kampung'),('kmpung','kampung'),('kpg','kampung'),
  ('1','i'),('2','ii'),('3','iii'),('4','iv'),('satu','i'),('dua','ii'),('tiga','iii'),('empat','iv')
),
stopw(w) as (values
  ('jl'),('jln'),('jalan'),('no'),('nomor'),('rt'),('rw'),('gg'),('gang'),('blok'),
  ('kecamatan'),('kelurahan'),('kabupaten'),('kota'),('desa'),('dusun'),('provinsi'),('prov'),
  ('perum'),('perumahan'),('komplek'),('kompleks'),('lorong'),('samping'),('depan'),('belakang'),('dekat'),
  ('pt'),('cv'),('kos'),('kost'),('putri'),('warung'),('toko'),('alamat'),('alamatnya'),('raya'),('griya'),('indah'),
  ('gereja'),('masjid'),('dinas'),('kantor'),('dan'),('di'),('ke'),('klo'),('kalo'),('kalau'),('yg'),('yang'),
  ('arsip'),('perpustakaan'),('lines'),('etnik'),('rumah'),('sekolah'),('pasar')
),
n1 as (
  select conv, alamat,
    trim(regexp_replace(
      regexp_replace(
        regexp_replace(regexp_replace(lower(alamat), '\mhal\W*sel\M', ' halmahera selatan ', 'g'), '(kecamatan|kelurahan|kabupaten)', ' \1 ', 'g'),
        '\m(kab|kec|kel)\.?(?=[bcdfghjklmnpqrstvwxyz])', '\1 ', 'g'),
      '[^a-z0-9]+', ' ', 'g')) as t
  from input where coalesce(alamat,'') <> ''
),
-- alias per kata (alias bisa jadi beberapa kata), lalu pecah lagi
n2 as (
  select n1.conv, string_agg(coalesce(al.b, x.w), ' ' order by x.ord) t
  from n1, regexp_split_to_table(n1.t, '\s+') with ordinality x(w, ord)
  left join alias al on al.a = x.w
  group by n1.conv
),
tok as (
  select conv, ord, w, lag(w) over (partition by conv order by ord) prevw
  from (select n2.conv, x.ord, x.w
        from n2, regexp_split_to_table(n2.t, '\s+') with ordinality x(w, ord)) z
),
-- kata umum: kalau berdiri sendiri hanya dihitung kalau cocok persis
generic(w) as (values ('utara'),('selatan'),('timur'),('barat'),('tengah'),('baru'),('lama'),('atas'),('bawah'),
  ('hulu'),('hilir'),('ilir'),('ulu'),('dalam'),('luar'),('i'),('ii'),('iii'),('iv'),('sei'),('sungai'),('gunung'),
  ('pulau'),('kampung'),('bukit'),('air'),('batu'),('tanjung'),('muara'),('sari'),('jaya'),('makmur'),('kuala')),
-- kata yang dipakai + penanda dari kata sebelumnya ("kec tobadak" -> tobadak ditandai kecamatan)
ft as (
  select conv, row_number() over (partition by conv order by ord) i, w,
    case when prevw='kecamatan' then 'kec' when prevw in ('kelurahan','desa') then 'kel'
         when prevw in ('kabupaten','kota') then 'kab' when prevw in ('jl','jln','jalan') then 'jl' end mk
  from tok
  where w !~ '[0-9]'
    and (length(w) >= 3 or w in ('i','ii','iv'))
    and w not in (select w from stopw)
),
-- potongan 1-3 kata berurutan, simpan posisi supaya satu kata tidak dihitung dua kali
ng0 as (
  select a.conv, a.w g, a.mk, 1 nw, a.i p from ft a
  union all
  select a.conv, a.w||' '||b.w, a.mk, 2, a.i from ft a join ft b on b.conv=a.conv and b.i=a.i+1
  union all
  select a.conv, a.w||' '||b.w||' '||c.w, a.mk, 3, a.i from ft a join ft b on b.conv=a.conv and b.i=a.i+1 join ft c on c.conv=a.conv and c.i=a.i+2 and c.w <> a.w  -- "wanasaba lauk wanasaba" jangan dianggap sama dengan "Wanasaba Lauk"
),
-- semua posisi disimpan (nama yang muncul dua kali, mis. "Kel Pamenang, Kec Pamenang", dihitung di posisi masing-masing)
ng as (select conv, g, nw, p, p+nw-1 pe, mk from ng0),
kabs as (select distinct kabupaten, lower(regexp_replace(kabupaten, '^(Kabupaten|Kota)( Administrasi)? ', '')) core from wilayah_id),
kecs as (select distinct kabupaten, kecamatan, regexp_replace(regexp_replace(lower(kecamatan),'\msatu\M','i','g'),'\mdua\M','ii','g') core,
           lower(regexp_replace(kabupaten, '^(Kabupaten|Kota)( Administrasi)? ', '')) kc from wilayah_id),
provs as (select distinct provinsi, lower(provinsi) core from wilayah_id),
-- skor mirip = max(trigram biasa, trigram tanpa spasi)
mkab0 as (
  select n.conv, k.kabupaten, n.g, n.nw, n.p, n.pe, n.mk,
    greatest(similarity(n.g, k.core), similarity(replace(n.g,' ',''), replace(k.core,' ',''))) s
  from ng n join kabs k on k.core % n.g or replace(k.core,' ','') % replace(n.g,' ','')
),
-- kecamatan yang namanya mengandung nama kota ("Medan Belawan", "Samarinda Ilir"):
-- bandingkan sisanya saja ("belawan" vs "belawan"), biar kata kota tidak ikut menaikkan skor
mkec0 as (
  select n.conv, k.kabupaten, k.kecamatan, n.g, n.nw, n.p, n.pe, n.mk,
    (position(k.kc in k.core)>0 and k.core<>k.kc) kec_mengandung_kab,
    case when position(k.kc in k.core)>0 and k.core<>k.kc and position(k.kc in n.g)>0
         then similarity(trim(replace(n.g,k.kc,'')), trim(replace(k.core,k.kc,'')))
         else greatest(similarity(n.g, k.core), similarity(replace(n.g,' ',''), replace(k.core,' ',''))) end s
  from ng n join kecs k on k.core % n.g or replace(k.core,' ','') % replace(n.g,' ','')
),
mkel0 as (
  select n.conv, w.id, n.g, n.nw, n.p, n.pe, n.mk,
    greatest(similarity(n.g, kn), similarity(replace(n.g,' ',''), replace(kn,' ',''))) s
  from ng n join wilayah_id w on w.kelurahan % n.g
  cross join lateral (select regexp_replace(regexp_replace(regexp_replace(lower(w.kelurahan),'\msatu\M','i','g'),'\mdua\M','ii','g'),'\mtiga\M','iii','g') kn) z
),
mkab as (
  select distinct on (conv, kabupaten) *, s * (case when mk='kab' then 1.3 when mk='jl' then 0.6 else 1 end) e from mkab0
  where s >= 0.5 and not (nw=1 and g in (select w from generic) and s < 0.95)
  order by conv, kabupaten, s * (case when mk='kab' then 1.3 when mk='jl' then 0.6 else 1 end) desc
),
mkec as (
  select distinct on (conv, kabupaten, kecamatan) *, s * (case when s >= 0.95 then 1 + 0.05*(nw-1) else 1 end) * (case when mk='kec' then 1.3 when mk='jl' then 0.6 else 1 end) e from mkec0
  where s >= 0.5 and not (nw=1 and g in (select w from generic) and coalesce(mk,'') <> 'kec')
    -- kata sesudah "kota"/"kabupaten" itu nama kota, bukan kecamatan ("Kota Mataram" bukan Kec. Mataram)
    and (coalesce(mk,'') <> 'kab' or kec_mengandung_kab)
  order by conv, kabupaten, kecamatan, s * (case when s >= 0.95 then 1 + 0.05*(nw-1) else 1 end) * (case when mk='kec' then 1.3 when mk='jl' then 0.6 else 1 end) desc
),
mkel as (
  select distinct on (conv, id) *, s * (case when s >= 0.95 then 1 + 0.05*(nw-1) else 1 end) * (case when mk='kel' then 1.3 when mk='jl' then 0.6 else 1 end) e from mkel0
  where s >= 0.5 and not (nw=1 and g in (select w from generic) and coalesce(mk,'') <> 'kel') and coalesce(mk,'') <> 'kab'
  order by conv, id, s * (case when s >= 0.95 then 1 + 0.05*(nw-1) else 1 end) * (case when mk='kel' then 1.3 when mk='jl' then 0.6 else 1 end) desc
),
mprov as (
  select distinct on (n.conv, p.provinsi) n.conv, p.provinsi,
    greatest(similarity(n.g, p.core), similarity(replace(n.g,' ',''), replace(p.core,' ',''))) s
  from ng n join provs p on p.core % n.g
  order by n.conv, p.provinsi, 3 desc
),
cand as (
  select distinct x.conv, x.id from (
    select m.conv, w.id from mkab m join wilayah_id w on w.kabupaten=m.kabupaten
    union all
    select m.conv, w.id from mkec m join wilayah_id w on w.kabupaten=m.kabupaten and w.kecamatan=m.kecamatan
    union all
    select m.conv, m.id from mkel m
  ) x
),
raw as (
  select c.conv, w.id, w.kelurahan, w.kecamatan, w.kabupaten, w.provinsi,
    ka.s ka_s, ka.e ka_e, ka.g ka_g, ka.p ka_p, ka.pe ka_pe,
    ke.s ke_s, ke.e ke_e, ke.g ke_g, ke.p ke_p, ke.pe ke_pe, ke.nw ke_nw, ke.kec_mengandung_kab,
    kl.s kl_s, kl.mk kl_mk, kl.e kl_e, kl.g kl_g, kl.p kl_p, kl.pe kl_pe,
    coalesce(pr.s,0) prov_s
  from cand c
  join wilayah_id w on w.id=c.id
  left join mkab ka on ka.conv=c.conv and ka.kabupaten=w.kabupaten
  left join mkec ke on ke.conv=c.conv and ke.kabupaten=w.kabupaten and ke.kecamatan=w.kecamatan
  left join mkel kl on kl.conv=c.conv and kl.id=w.id
  left join mprov pr on pr.conv=c.conv and pr.provinsi=w.provinsi and pr.s>=0.5
),
flag as (
  select *,
    -- kec dihitung kalau tidak pakai kata yang sama dengan kab (kecuali nama kec memang memuat nama kota),
    -- dan kalau kab tidak ketemu, kec harus mirip >= 0.8
    (ke_s is not null
      and not exists (select 1 from mkec o where o.conv=raw.conv and o.kabupaten=raw.kabupaten and o.kecamatan<>raw.kecamatan
                      and o.s >= 0.95 and o.nw > raw.ke_nw and o.p <= raw.ke_p and o.pe >= raw.ke_pe)
      and (ka_s is null or kec_mengandung_kab or ke_pe < ka_p or ke_p > ka_pe)
      and not exists (select 1 from mprov q where q.conv=raw.conv and q.s >= 0.8 and position(ke_g in lower(q.provinsi)) > 0)
      and (ka_s is not null or ke_s >= 0.8)) kec_ok,
    (kl_s is not null and kl_s >= 0.75 and not (lower(kelurahan)=lower(kecamatan) and coalesce(kl_mk,'') <> 'kel')
      -- kata yang cuma potongan nama provinsi ("kalteng" -> desa "Kalimantan") tidak dihitung
      and not exists (select 1 from mprov q where q.conv=raw.conv and q.s >= 0.8 and position(kl_g in lower(q.provinsi)) > 0)
      and (ka_s is null or kl_pe < ka_p or kl_p > ka_pe)
      and (ke_s is null or kl_pe < ke_p or kl_p > ke_pe)
      and (ka_s is not null or kl_s >= 0.8)) kel_ok
  from raw
),
scored2 as (
  select conv, id, kelurahan, kecamatan, kabupaten, provinsi,
    coalesce(ka_s,0) kab_s, case when kec_ok then ke_s else 0 end kec_s, case when kel_ok then kl_s else 0 end kel_s,
    concat_ws(' / ', ka_g, case when kec_ok then ke_g end, case when kel_ok then kl_g end) kata,
    round((3*coalesce(ka_e,0) + 2.5*(case when kec_ok then ke_e else 0 end)
           + 1.5*(case when kel_ok then kl_e else 0 end) + 0.5*prov_s)::numeric, 2) skor
  from flag
),
-- level kecamatan: baris terbaik per (kab, kec)
kr as (
  select *, row_number() over (partition by conv order by skor desc, kec_s desc, kel_s desc) rk from (
    select distinct on (conv, kabupaten, kecamatan) * from scored2
    order by conv, kabupaten, kecamatan, skor desc, kel_s desc
  ) z
),
-- desa terbaik dalam kecamatan juara
kelrank as (
  select s.conv, s.kelurahan, s.kel_s, s.skor,
    row_number() over (partition by s.conv order by s.skor desc, s.kel_s desc) rk
  from scored2 s join kr on kr.conv=s.conv and kr.rk=1 and kr.kabupaten=s.kabupaten and kr.kecamatan=s.kecamatan
  where s.kel_s > 0
),
hasil as (
  select k1.conv, k1.kabupaten, k1.kecamatan, k1.provinsi, k1.skor s1, k2.skor s2, k1.kab_s, k1.kec_s, k1.kel_s, k1.kata,
    l1.kelurahan kel1, l1.kel_s kel1_s, l1.skor kel1_skor, l2.kelurahan kel2, l2.kel_s kel2_s, l2.skor kel2_skor,
    exists (select 1 from kr x where x.conv=k1.conv and x.kabupaten<>k1.kabupaten and x.kab_s=k1.kab_s and x.kec_s=0 and x.kel_s=0
              and lower(regexp_replace(x.kabupaten,'^(Kabupaten|Kota)( Administrasi)? ',''))=lower(regexp_replace(k1.kabupaten,'^(Kabupaten|Kota)( Administrasi)? ',''))) kab_kembar,
    case
      when (k1.kec_s > 0 or k1.kel_s > 0) and k1.skor - coalesce(k2.skor,0) >= 0.5
           and (k1.kab_s >= 0.5 or (k1.kec_s >= 0.8 and k1.kel_s >= 0.8)) then 'TERKUNCI'
      when (k1.kec_s > 0 or k1.kel_s > 0) then 'TEBAKAN'
      when k1.kab_s >= 0.5 then 'KAB_SAJA'
      else 'NGGAK_KETEMU'
    end status
  from kr k1
  left join kr k2 on k2.conv=k1.conv and k2.rk=2
  left join kelrank l1 on l1.conv=k1.conv and l1.rk=1
  left join kelrank l2 on l2.conv=k1.conv and l2.rk=2
  where k1.rk=1
),
-- kandidat kecamatan untuk langkah AI: 6 teratas + semua kecamatan di kabupaten juara (kalau kabupatennya ketemu)
kkand as (
  select kabupaten, kecamatan, min(urut) urut from (
    select kabupaten, kecamatan, rk urut from kr where rk <= 6
    union all
    select distinct w.kabupaten, w.kecamatan, 100 from kr join wilayah_id w on w.kabupaten = kr.kabupaten
    where kr.rk = 1 and kr.kab_s >= 0.5
  ) z group by kabupaten, kecamatan
),
-- kandidat desa: 8 kelurahan paling mirip, yang ada di kecamatan kandidat didahulukan
lkand as (
  select w.kelurahan, w.kecamatan, w.kabupaten, row_number() over (
           order by (exists (select 1 from kkand k where k.kabupaten = w.kabupaten and k.kecamatan = w.kecamatan)) desc,
                    m.e desc, w.kelurahan) urut
  from mkel m join wilayah_id w on w.id = m.id
  order by urut limit 8
)
select jsonb_build_object(
  'status', coalesce(h.status, 'NGGAK_KETEMU'),
  'kecamatan', case when h.status in ('TERKUNCI','TEBAKAN') then h.kecamatan end,
  'kabupaten', h.kabupaten,
  'provinsi', h.provinsi,
  'kab_kembar', coalesce(h.kab_kembar, false),
  'desa', case when h.kel1 is not null and h.kel1_s >= 0.75
         and (h.kel1_s - coalesce(h.kel2_s,0) >= 0.1 or h.kel1_skor - coalesce(h.kel2_skor,0) >= 0.05)
       then h.kel1 end,
  'skor', jsonb_build_array(h.s1, h.s2),
  'kec_kand', coalesce((select jsonb_agg(jsonb_build_object('kecamatan', kecamatan, 'kabupaten', kabupaten) order by urut, kecamatan)
                         from (select * from kkand order by urut, kecamatan limit 80) q), '[]'::jsonb),
  'kel_kand', coalesce((select jsonb_agg(jsonb_build_object('kelurahan', kelurahan, 'kecamatan', kecamatan, 'kabupaten', kabupaten) order by urut)
                         from lkand), '[]'::jsonb)
)
from input i left join hasil h on h.conv = i.conv
$fn$;

revoke all on function public.cari_wilayah_teks(text) from public, anon, authenticated;
grant execute on function public.cari_wilayah_teks(text) to service_role;

comment on function public.cari_wilayah_teks(text) is 'Pencocok alamat teks bebas ke wilayah_id (v3, tanpa AI). Dipakai api/_lib/wilayah-matcher.js';
