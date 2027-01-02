-- Tes lokal jam kirim ikut jam paket sampai (jalan setelah tes CRM lain di DB yang sama).
do $$
declare
  t timestamptz; w time; d date := '2027-01-10';
  x record; n int; beda int; dup int;
begin
  -- jam tetap: persis seperti dulu
  t := crm_jadwal_waktu('2027-01-07 11:05+07', d, '10:00', 'tetap', '08:00', '20:00', 'k1');
  if t <> '2027-01-10 10:00+07' then raise exception 'jam tetap salah: %', t; end if;
  t := crm_jadwal_waktu('2027-01-07 11:05+07', d, '10:00', null, null, null, 'k1');
  if t <> '2027-01-10 10:00+07' then raise exception 'jam_mode kosong harus jam tetap: %', t; end if;

  -- ikut sampai, dalam jam kirim: 11:05 + acak 0-20 menit, di tanggal jadwal
  t := crm_jadwal_waktu('2027-01-07 11:05+07', d, '10:00', 'ikut_sampai', '08:00', '20:00', 'k1');
  if (t at time zone 'Asia/Jakarta')::date <> d then raise exception 'tanggal ikut sampai salah: %', t; end if;
  w := (t at time zone 'Asia/Jakarta')::time;
  if w < '11:05' or w > '11:25' then raise exception 'jam ikut sampai harus 11:05-11:25, dapat %', w; end if;
  -- acaknya tetap untuk kunci yang sama
  if t <> crm_jadwal_waktu('2027-01-07 11:05+07', d, '10:00', 'ikut_sampai', '08:00', '20:00', 'k1') then raise exception 'acak harus tetap'; end if;

  -- sampai 21:30, jam kirim sampai 20:00 -> besoknya 08:00-10:00
  t := crm_jadwal_waktu('2027-01-07 21:30+07', d, '10:00', 'ikut_sampai', '08:00', '20:00', 'k2');
  if (t at time zone 'Asia/Jakarta')::date <> d + 1 then raise exception 'lewat jam kirim harus besoknya: %', t; end if;
  w := (t at time zone 'Asia/Jakarta')::time;
  if w < '08:00' or w >= '10:00' then raise exception 'geser harus 08:00-10:00, dapat %', w; end if;

  -- sampai 05:10, sebelum jam kirim -> hari itu juga 08:00-10:00
  t := crm_jadwal_waktu('2027-01-07 05:10+07', d, '10:00', 'ikut_sampai', '08:00', '20:00', 'k3');
  if (t at time zone 'Asia/Jakarta')::date <> d then raise exception 'sebelum jam kirim harus hari itu: %', t; end if;
  w := (t at time zone 'Asia/Jakarta')::time;
  if w < '08:00' or w >= '10:00' then raise exception 'geser pagi harus 08:00-10:00, dapat %', w; end if;

  -- 50 paket sampai jam yang sama jam 21:00 -> tersebar, ga numpuk di satu menit
  select count(distinct crm_jadwal_waktu('2027-01-07 21:00+07', d, '10:00', 'ikut_sampai', '08:00', '20:00', 'o' || g)) into beda
  from generate_series(1, 50) g;
  if beda < 30 then raise exception '50 paket harus tersebar, cuma % waktu beda', beda; end if;

  -- jam kirim lewat tengah malam 20:00-02:00, sampai 15:00 -> hari itu 20:00-22:00
  t := crm_jadwal_waktu('2027-01-07 15:00+07', d, '10:00', 'ikut_sampai', '20:00', '02:00', 'k4');
  w := (t at time zone 'Asia/Jakarta')::time;
  if (t at time zone 'Asia/Jakarta')::date <> d or w < '20:00' or w >= '22:00' then raise exception 'jam malam salah: %', t; end if;

  -- lewat crm_refresh_jadwal: rule ikut sampai dapat jam dari sampai_at, rule tetap tetap 10:00
  update crm_fu_aturan set jam_mode = 'ikut_sampai' where id = 'bbbbbbbb-1111-0000-0000-000000000002';
  perform crm_refresh_jadwal('22222222-2222-2222-2222-222222222222');
  select count(*) into n from crm_fu_jadwal
   where aturan_id = 'bbbbbbbb-1111-0000-0000-000000000002' and status = 'menunggu'
     and (jadwal_at at time zone 'Asia/Jakarta')::time = '10:00';
  select count(*) into dup from crm_fu_jadwal where aturan_id = 'bbbbbbbb-1111-0000-0000-000000000002' and status = 'menunggu';
  if dup = 0 then raise exception 'rule ikut sampai harus punya jadwal'; end if;
  if n = dup then raise exception 'rule ikut sampai masih jam 10:00 semua'; end if;
  select count(*) into n from crm_fu_jadwal
   where aturan_id = 'bbbbbbbb-1111-0000-0000-000000000001' and status = 'menunggu'
     and (jadwal_at at time zone 'Asia/Jakarta')::time <> '10:00';
  if n <> 0 then raise exception 'rule jam tetap berubah jamnya'; end if;
  -- jalan lagi: tidak ada yang berubah (acak tetap)
  if (crm_refresh_jadwal('22222222-2222-2222-2222-222222222222')->>'diubah')::int <> 0 then raise exception 'refresh kedua harus 0 diubah'; end if;
  raise notice 'TES JAM IKUT SAMPAI LULUS';
end $$;
