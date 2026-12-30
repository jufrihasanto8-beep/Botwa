-- Tes lokal rule multi produk (jalan setelah crm-jadwal-test.sql di DB yang sama).
\set u '''22222222-2222-2222-2222-222222222222'''
insert into products values ('aaaaaaaa-1111-0000-0000-000000000001', :u, 'Serum A', 30),
                            ('aaaaaaaa-1111-0000-0000-000000000002', :u, 'Serum B', 30),
                            ('aaaaaaaa-1111-0000-0000-000000000003', :u, 'Kapsul', 30);
insert into orders_new (id,user_id,customer_id,product_id,qty,status,status_tracking,sampai,sampai_at,created_at) values
 ('dddddddd-1111-0000-0000-000000000001', :u, 'eeeeeeee-1111-0000-0000-000000000001','aaaaaaaa-1111-0000-0000-000000000001',1,'selesai','DELIVERED',true, now()-interval '1 hour', now()-interval '3 days'),
 ('dddddddd-1111-0000-0000-000000000002', :u, 'eeeeeeee-1111-0000-0000-000000000002','aaaaaaaa-1111-0000-0000-000000000002',1,'selesai','DELIVERED',true, now()-interval '1 hour', now()-interval '3 days'),
 ('dddddddd-1111-0000-0000-000000000003', :u, 'eeeeeeee-1111-0000-0000-000000000003','aaaaaaaa-1111-0000-0000-000000000003',1,'selesai','DELIVERED',true, now()-interval '1 hour', now()-interval '3 days');
-- rule untuk Serum A + Serum B, dan rule tanpa produk (= semua)
insert into crm_fu_aturan (id,user_id,product_id,product_ids,nama,patokan,hari,isi,variasi,created_at) values
 ('bbbbbbbb-1111-0000-0000-000000000001', :u, null, array['aaaaaaaa-1111-0000-0000-000000000001','aaaaaaaa-1111-0000-0000-000000000002']::uuid[], 'Serum D+3','sampai',3,'a',array['a','b'], now()-interval '1 day'),
 ('bbbbbbbb-1111-0000-0000-000000000002', :u, null, null, 'Semua D+7','sampai',7,'c',array['c'], now()-interval '1 day');
do $$ declare n int; s text; begin
  perform crm_refresh_jadwal('22222222-2222-2222-2222-222222222222');
  select count(*) into n from crm_fu_jadwal where aturan_id='bbbbbbbb-1111-0000-0000-000000000001'; if n <> 2 then raise exception 'rule 2 produk harus 2 jadwal, dapat %', n; end if;
  select count(*) into n from crm_fu_jadwal where aturan_id='bbbbbbbb-1111-0000-0000-000000000002'; if n <> 3 then raise exception 'rule semua produk harus 3 jadwal, dapat %', n; end if;
  -- Serum B dikeluarkan dari rule -> jadwal B batal produk_dikeluarkan
  update crm_fu_aturan set product_ids = array['aaaaaaaa-1111-0000-0000-000000000001']::uuid[] where id='bbbbbbbb-1111-0000-0000-000000000001';
  perform crm_refresh_jadwal('22222222-2222-2222-2222-222222222222');
  select status||'/'||alasan into s from crm_fu_jadwal where aturan_id='bbbbbbbb-1111-0000-0000-000000000001' and order_id='dddddddd-1111-0000-0000-000000000002';
  if s <> 'batal/produk_dikeluarkan' then raise exception 'B harus batal/produk_dikeluarkan, dapat %', s; end if;
  select status into s from crm_fu_jadwal where aturan_id='bbbbbbbb-1111-0000-0000-000000000001' and order_id='dddddddd-1111-0000-0000-000000000001';
  if s <> 'menunggu' then raise exception 'A harus tetap menunggu, dapat %', s; end if;
  raise notice 'TES MULTI PRODUK LULUS';
end $$;
