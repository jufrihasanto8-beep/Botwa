-- Tes lokal CRM tahap 3 (jalan setelah crm-rule-multi-test.sql di DB yang sama).
do $$ declare n int; s text; begin
  -- default pengaturan: kirim mati
  insert into crm_pengaturan (user_id) values ('22222222-2222-2222-2222-222222222222');
  select case when kirim_aktif then 'on' else 'off' end||'/'||jam_mulai||'/'||jam_selesai||'/'||batas_per_nomor into s
    from crm_pengaturan where user_id='22222222-2222-2222-2222-222222222222';
  if s <> 'off/08:00:00/20:00:00/20' then raise exception 'default pengaturan salah: %', s; end if;
  -- jadwal yang sedang 'mengirim' tidak boleh disentuh refresh
  update crm_fu_jadwal set status='mengirim', percobaan=1
   where aturan_id='bbbbbbbb-1111-0000-0000-000000000001' and order_id='dddddddd-1111-0000-0000-000000000001';
  perform crm_refresh_jadwal('22222222-2222-2222-2222-222222222222');
  select status into s from crm_fu_jadwal where aturan_id='bbbbbbbb-1111-0000-0000-000000000001' and order_id='dddddddd-1111-0000-0000-000000000001';
  if s <> 'mengirim' then raise exception 'mengirim harus tetap mengirim, dapat %', s; end if;
  -- status asing tetap ditolak
  begin
    update crm_fu_jadwal set status='ngawur' where order_id='dddddddd-1111-0000-0000-000000000001';
    raise exception 'status ngawur harusnya ditolak';
  exception when check_violation then null; end;
  raise notice 'TES PENGIRIM LULUS';
end $$;
