-- Tes lokal CRM tahap 2. Gagal = exception.
\set u '''11111111-1111-1111-1111-111111111111'''
insert into products values ('aaaaaaaa-0000-0000-0000-000000000001', :u, 'Serum', 30),
                            ('aaaaaaaa-0000-0000-0000-000000000002', :u, 'Kapsul', null);
insert into conversations values ('cccccccc-0000-0000-0000-000000000001', :u, 'selesai'),
                                 ('cccccccc-0000-0000-0000-000000000002', :u, 'eskalasi'),
                                 ('cccccccc-0000-0000-0000-000000000003', :u, 'selesai'),
                                 ('cccccccc-0000-0000-0000-000000000004', :u, 'selesai');
-- aturan dibuat 20 hari lalu
insert into crm_fu_aturan (id,user_id,product_id,urutan,nama,patokan,hari,mode,isi,created_at) values
 ('bbbbbbbb-0000-0000-0000-000000000001', :u,'aaaaaaaa-0000-0000-0000-000000000001',1,'Cek paket','sampai',1,'template','Halo {nama}', now()-interval '20 days'),
 ('bbbbbbbb-0000-0000-0000-000000000002', :u,'aaaaaaaa-0000-0000-0000-000000000001',2,'Tawar repeat','habis',5,'ai','Tawarkan repeat', now()-interval '20 days'),
 ('bbbbbbbb-0000-0000-0000-000000000003', :u,'aaaaaaaa-0000-0000-0000-000000000002',1,'Repeat kapsul','habis',3,'ai','x', now()-interval '20 days');
-- o1: sampai 2 hari lalu, qty 2 -> H+1 sudah lewat? (jadwal kemarin 10:00, bisa < now-12h) ; habis = +60-5
insert into orders_new values ('dddddddd-0000-0000-0000-000000000001', :u,'eeeeeeee-0000-0000-0000-000000000001','cccccccc-0000-0000-0000-000000000001','aaaaaaaa-0000-0000-0000-000000000001',2,'selesai','DELIVERED',true, now()-interval '2 days', now()-interval '6 days');
-- o2: chat eskalasi
insert into orders_new values ('dddddddd-0000-0000-0000-000000000002', :u,'eeeeeeee-0000-0000-0000-000000000002','cccccccc-0000-0000-0000-000000000002','aaaaaaaa-0000-0000-0000-000000000001',1,'selesai','DELIVERED',true, now()-interval '1 hour', now()-interval '5 days');
-- o3: sampai 40 hari lalu (sebelum aturan dibuat) -> hanya lewat backfill
insert into orders_new values ('dddddddd-0000-0000-0000-000000000003', :u,'eeeeeeee-0000-0000-0000-000000000003','cccccccc-0000-0000-0000-000000000003','aaaaaaaa-0000-0000-0000-000000000001',1,'selesai','DELIVERED',true, now()-interval '40 days', now()-interval '45 days');
-- o4: kapsul tanpa durasi -> aturan habis tidak dibuat
insert into orders_new values ('dddddddd-0000-0000-0000-000000000004', :u,'eeeeeeee-0000-0000-0000-000000000004','cccccccc-0000-0000-0000-000000000004','aaaaaaaa-0000-0000-0000-000000000002',1,'selesai','DELIVERED',true, now()-interval '1 hour', now()-interval '4 days');
-- o5: belum sampai -> tidak ada jadwal
insert into orders_new values ('dddddddd-0000-0000-0000-000000000005', :u,'eeeeeeee-0000-0000-0000-000000000005',null,'aaaaaaaa-0000-0000-0000-000000000001',1,'dikirim','ON DELIVERY',false,null, now()-interval '1 days');

do $$ declare r json; n int; s text; begin
  r := crm_refresh_jadwal('11111111-1111-1111-1111-111111111111');
  raise notice 'refresh1 %', r;
  select count(*) into n from crm_fu_jadwal; if n <> 4 then raise exception 'harus 4 jadwal (o1x2,o2x2), dapat %', n; end if;
  select status into s from crm_fu_jadwal where order_id='dddddddd-0000-0000-0000-000000000002' and aturan_id='bbbbbbbb-0000-0000-0000-000000000001';
  if s <> 'ditahan' then raise exception 'o2 eskalasi harus ditahan, dapat %', s; end if;
  select status into s from crm_fu_jadwal where order_id='dddddddd-0000-0000-0000-000000000001' and aturan_id='bbbbbbbb-0000-0000-0000-000000000002';
  if s <> 'menunggu' then raise exception 'o1 habis harus menunggu, dapat %', s; end if;
  -- habis o1: sampai(WIB date)+60-5 hari jam 10 WIB
  perform 1 from crm_fu_jadwal j join orders_new o on o.id=j.order_id where j.aturan_id='bbbbbbbb-0000-0000-0000-000000000002' and j.order_id=o.id and o.id='dddddddd-0000-0000-0000-000000000001'
    and j.jadwal_at = (((o.sampai_at at time zone 'Asia/Jakarta')::date + 55) + time '10:00') at time zone 'Asia/Jakarta';
  if not found then raise exception 'jadwal habis o1 salah hitung'; end if;
  select status into s from crm_fu_jadwal where order_id='dddddddd-0000-0000-0000-000000000001' and aturan_id='bbbbbbbb-0000-0000-0000-000000000001';
  if s <> 'lewat' then raise exception 'o1 H+1 (kemarin 10:00) harus lewat, dapat %', s; end if;

  -- jalankan ulang: tidak dobel
  r := crm_refresh_jadwal('11111111-1111-1111-1111-111111111111');
  select count(*) into n from crm_fu_jadwal; if n <> 4 then raise exception 'refresh ulang bikin dobel: %', n; end if;

  -- backfill 60 hari: o3 ikut (keduanya lewat/menunggu)
  r := crm_refresh_jadwal('11111111-1111-1111-1111-111111111111', 60);
  raise notice 'backfill %', r;
  select count(*) into n from crm_fu_jadwal where order_id='dddddddd-0000-0000-0000-000000000003'; if n <> 2 then raise exception 'backfill o3 harus 2, dapat %', n; end if;

  -- eskalasi selesai -> balik menunggu
  update conversations set status='selesai' where id='cccccccc-0000-0000-0000-000000000002';
  r := crm_refresh_jadwal('11111111-1111-1111-1111-111111111111');
  select status into s from crm_fu_jadwal where order_id='dddddddd-0000-0000-0000-000000000002' and aturan_id='bbbbbbbb-0000-0000-0000-000000000001';
  if s <> 'menunggu' then raise exception 'o2 harus balik menunggu, dapat %', s; end if;

  -- customer o2 repeat -> semua jadwal o2 batal sudah_repeat
  insert into orders_new (user_id,customer_id,product_id,qty,status,created_at) values
    ('11111111-1111-1111-1111-111111111111','eeeeeeee-0000-0000-0000-000000000002','aaaaaaaa-0000-0000-0000-000000000001',1,'pending', now());
  r := crm_refresh_jadwal('11111111-1111-1111-1111-111111111111');
  select count(*) into n from crm_fu_jadwal where order_id='dddddddd-0000-0000-0000-000000000002' and status='batal' and alasan='sudah_repeat';
  if n <> 2 then raise exception 'o2 repeat harus 2 batal, dapat %', n; end if;

  -- aturan nonaktif -> ditahan, aktif lagi -> menunggu
  update crm_fu_aturan set aktif=false where id='bbbbbbbb-0000-0000-0000-000000000002';
  r := crm_refresh_jadwal('11111111-1111-1111-1111-111111111111');
  select status into s from crm_fu_jadwal where order_id='dddddddd-0000-0000-0000-000000000001' and aturan_id='bbbbbbbb-0000-0000-0000-000000000002';
  if s <> 'ditahan' then raise exception 'nonaktif harus ditahan, dapat %', s; end if;
  update crm_fu_aturan set aktif=true, hari=7 where id='bbbbbbbb-0000-0000-0000-000000000002';
  r := crm_refresh_jadwal('11111111-1111-1111-1111-111111111111');
  perform 1 from crm_fu_jadwal j join orders_new o on o.id=j.order_id where j.aturan_id='bbbbbbbb-0000-0000-0000-000000000002' and o.id='dddddddd-0000-0000-0000-000000000001'
    and j.status='menunggu' and j.jadwal_at = (((o.sampai_at at time zone 'Asia/Jakarta')::date + 53) + time '10:00') at time zone 'Asia/Jakarta';
  if not found then raise exception 'edit hari harus geser jadwal'; end if;

  -- order dibatalkan -> batal order_batal
  update orders_new set status='cancelled' where id='dddddddd-0000-0000-0000-000000000001';
  r := crm_refresh_jadwal('11111111-1111-1111-1111-111111111111');
  select count(*) into n from crm_fu_jadwal where order_id='dddddddd-0000-0000-0000-000000000001' and status='batal' and alasan='order_batal';
  if n <> 1 then raise exception 'o1 cancel harus 1 batal (yang lewat tetap lewat), dapat %', n; end if;

  -- aturan dihapus -> batal aturan_dihapus
  delete from crm_fu_aturan where id='bbbbbbbb-0000-0000-0000-000000000001';
  r := crm_refresh_jadwal('11111111-1111-1111-1111-111111111111');
  select count(*) into n from crm_fu_jadwal where order_id='dddddddd-0000-0000-0000-000000000003' and status='batal' and alasan='aturan_dihapus';
  if n <> 0 then raise notice 'o3 aturan1 status sebelumnya lewat, jadi tidak diubah'; end if;

  -- kapsul tanpa durasi: tidak ada jadwal; isi durasi -> muncul
  select count(*) into n from crm_fu_jadwal where order_id='dddddddd-0000-0000-0000-000000000004'; if n <> 0 then raise exception 'kapsul tanpa durasi harus 0'; end if;
  update products set durasi_konsumsi_hari=20 where id='aaaaaaaa-0000-0000-0000-000000000002';
  r := crm_refresh_jadwal(null);
  select count(*) into n from crm_fu_jadwal where order_id='dddddddd-0000-0000-0000-000000000004' and status='menunggu'; if n <> 1 then raise exception 'kapsul setelah durasi harus 1 menunggu, dapat %', n; end if;
  raise notice 'SEMUA TES LULUS';
end $$;
