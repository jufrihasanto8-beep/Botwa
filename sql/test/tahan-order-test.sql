-- Tes skenario tahan order + blacklist COD (dijalankan oleh run-tahan-order.sh di DB tes lokal)
\set ON_ERROR_STOP 1

CREATE OR REPLACE FUNCTION cek(kondisi boolean, pesan text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF kondisi IS NOT TRUE THEN RAISE EXCEPTION 'GAGAL: %', pesan; END IF;
  RAISE NOTICE 'ok: %', pesan;
END $$;

-- 0) Isi awal migration (data di seed-sebelum-migration.sql)
SELECT cek((SELECT ditahan AND ditahan_tahap = 'tunggu_paket_lama' FROM orders_new WHERE id = '40000000-0000-0000-0000-000000000002'),
           'isi awal: order kedua pending ditahan');
SELECT cek(EXISTS (SELECT 1 FROM cod_blacklist WHERE nomor = '81190000002'), 'isi awal: nomor RTS ADSY diblacklist');
SELECT cek(NOT EXISTS (SELECT 1 FROM cod_blacklist WHERE nomor = '81190000003'), 'isi awal: nomor RTS Idola tidak disentuh');

CREATE TEMP TABLE id_tes (k text PRIMARY KEY, id uuid);
CREATE OR REPLACE FUNCTION tes_order(k text, u text, prod text, phone text, metode text,
  status text DEFAULT 'pending', tracking text DEFAULT NULL, resi text DEFAULT NULL,
  dibuat timestamptz DEFAULT now()) RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE v uuid;
BEGIN
  INSERT INTO orders_new (user_id, product_id, customer_phone, metode, status, status_tracking, no_resi,
                          mengantar_status, created_at, customer_nama)
  VALUES (('00000000-0000-0000-0000-00000000000' || u)::uuid, ('10000000-0000-0000-0000-0000000000' || prod)::uuid,
          phone, metode, status, tracking, resi, CASE WHEN resi IS NULL THEN 'pending' ELSE 'sent' END, dibuat, k)
  RETURNING id INTO v;
  INSERT INTO id_tes VALUES (k, v);
  RETURN v;
END $$;
CREATE OR REPLACE FUNCTION o(k text) RETURNS orders_new LANGUAGE sql AS $$
  SELECT x.* FROM orders_new x JOIN id_tes t ON t.id = x.id WHERE t.k = $1 $$;

-- 1) Paket lama masih jalan di CS A → order baru SKU sama di CS B (format nomor beda) ditahan
SELECT tes_order('lama1', 'a', '0a', '081234567890', 'cod', 'dikirim', 'ON DELIVERY', 'JNE111', now() - interval '3 days');
SELECT tes_order('baru1', 'b', '0b', '+62 812-3456-7890', 'cod');
SELECT cek((o('baru1')).ditahan AND (o('baru1')).ditahan_tahap = 'tunggu_paket_lama'
           AND (o('baru1')).ditahan_karena_order_id = (o('lama1')).id, 'order kedua lintas CS ditahan');
SELECT cek(NOT (o('lama1')).ditahan, 'order lama tidak ditahan');

-- 2) Company lain & SKU lain tidak ditahan
SELECT tes_order('idola1', 'c', '0c', '081234567890', 'cod');
SELECT cek(NOT (o('idola1')).ditahan, 'company lain tidak ditahan');
SELECT tes_order('skulain1', 'a', 'a2', '081234567890', 'cod');
SELECT cek(NOT (o('skulain1')).ditahan, 'SKU lain tidak ditahan');

-- 3) Order ditahan tidak bisa dapat resi / dikirim / dilepas dari luar
DO $$ BEGIN
  UPDATE orders_new SET no_resi = 'JNE999' WHERE id = (o('baru1')).id;
  RAISE EXCEPTION 'GAGAL: resi untuk order ditahan harus ditolak';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM NOT LIKE 'ORDER_DITAHAN%' THEN RAISE; END IF;
  RAISE NOTICE 'ok: resi ditolak (%)', SQLERRM;
END $$;
DO $$ BEGIN
  UPDATE orders_new SET status = 'dikirim' WHERE id = (o('baru1')).id;
  RAISE EXCEPTION 'GAGAL: status dikirim untuk order ditahan harus ditolak';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM NOT LIKE 'ORDER_DITAHAN%' THEN RAISE; END IF;
  RAISE NOTICE 'ok: status dikirim ditolak';
END $$;
UPDATE orders_new SET ditahan = false, ditahan_hasil = 'paksa' WHERE id = (o('baru1')).id;
SELECT cek((o('baru1')).ditahan, 'ditahan tidak bisa dimatikan lewat update biasa');
UPDATE orders_new SET ditahan = true WHERE id = (o('skulain1')).id;
SELECT cek(NOT (o('skulain1')).ditahan, 'ditahan tidak bisa dinyalakan lewat update biasa');

-- 4) Paket lama sampai → order kedua pindah ke tanya pembeli
UPDATE orders_new SET status = 'selesai', status_tracking = 'DELIVERED' WHERE id = (o('lama1')).id;
SELECT cek((o('baru1')).ditahan AND (o('baru1')).ditahan_tahap = 'tanya_pembeli', 'paket lama sampai → tanya pembeli');

-- 5) Pembeli jawab ya → dilepas, lalu boleh dapat resi
SELECT id FROM botwa_lepas_tahan((o('baru1')).id, 'dilepas_pembeli_ya');
SELECT cek(NOT (o('baru1')).ditahan AND (o('baru1')).ditahan_hasil = 'dilepas_pembeli_ya', 'dilepas lewat fungsi');
UPDATE orders_new SET no_resi = 'JNE222', status = 'dikirim' WHERE id = (o('baru1')).id;
SELECT cek((o('baru1')).no_resi = 'JNE222', 'setelah dilepas boleh dapat resi');

-- 6) Paket lama RTS → order yang menunggu dibatalkan, nomor diblacklist COD semua SKU
INSERT INTO customers (id, user_id, wa_number, nama) VALUES
  ('20000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000b', '6285700001111', 'Pembeli RTS'),
  ('20000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-00000000000c', '6285700001111', 'Pembeli RTS di Idola');
INSERT INTO conversations (id, user_id, customer_id, state) VALUES
  ('30000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-00000000000b', '20000000-0000-0000-0000-000000000001',
   '{"ongkir": {"cod_available": true, "totalCOD": 150000, "totalTransfer": 140000}}');
SELECT tes_order('rts_lama', 'a', '0a', '085700001111', 'cod', 'dikirim', 'UNDELIVERED', 'JNE333', now() - interval '5 days');
SELECT tes_order('rts_tunggu', 'b', '0b', '085700001111', 'transfer');
SELECT tes_order('rts_cod_lain', 'a', 'a2', '085700001111', 'cod');
SELECT cek((o('rts_tunggu')).ditahan AND NOT (o('rts_cod_lain')).ditahan, 'sebelum RTS: hanya SKU sama yang ditahan');
UPDATE orders_new SET status_tracking = 'RTS' WHERE id = (o('rts_lama')).id;
SELECT cek((o('rts_lama')).rts_at IS NOT NULL, 'rts_at terisi');
SELECT cek((o('rts_tunggu')).status = 'cancelled' AND NOT (o('rts_tunggu')).ditahan
           AND (o('rts_tunggu')).ditahan_hasil = 'batal_rts', 'order yang menunggu paket RTS dibatalkan');
SELECT cek(EXISTS (SELECT 1 FROM cod_blacklist WHERE nomor = '85700001111'), 'nomor masuk blacklist');
SELECT cek((o('rts_cod_lain')).ditahan AND (o('rts_cod_lain')).ditahan_tahap = 'ganti_transfer', 'order COD SKU lain ditahan ganti transfer');
SELECT cek((SELECT state->>'cod_blacklist' = 'true' AND (state->'ongkir'->>'cod_available') = 'false'
                   AND (state->'ongkir'->>'totalTransfer')::int = 140000
              FROM conversations WHERE id = '30000000-0000-0000-0000-000000000001'), 'percakapan dikunci tanpa COD');

-- 7) COD baru nomor blacklist (SKU apa pun) ditahan; transfer lolos; company lain lolos
SELECT tes_order('bl_cod', 'b', '0b', '6285700001111', 'cod');
SELECT cek((o('bl_cod')).ditahan_tahap = 'ganti_transfer', 'COD baru nomor blacklist ditahan');
SELECT tes_order('bl_tf', 'a', 'a3', '085700001111', 'transfer');
SELECT cek(NOT (o('bl_tf')).ditahan, 'Transfer nomor blacklist tidak ditahan');
UPDATE orders_new SET metode = 'cod' WHERE id = (o('bl_tf')).id;
SELECT cek((o('bl_tf')).ditahan AND (o('bl_tf')).ditahan_tahap = 'ganti_transfer', 'edit Transfer → COD untuk nomor blacklist ditahan');
UPDATE orders_new SET metode = 'transfer' WHERE id = (o('bl_tf')).id;
SELECT cek(NOT (o('bl_tf')).ditahan, 'balik ke Transfer → dilepas lagi');
SELECT tes_order('bl_idola', 'c', '0c', '085700001111', 'cod');
SELECT cek(NOT (o('bl_idola')).ditahan, 'blacklist tidak berlaku di company lain');
UPDATE orders_new SET metode = 'transfer' WHERE id = (o('rts_cod_lain')).id;
SELECT cek(NOT (o('rts_cod_lain')).ditahan AND (o('rts_cod_lain')).ditahan_hasil = 'dilepas_ganti_transfer', 'ganti ke transfer → dilepas');

-- 8) Percakapan baru nomor blacklist langsung dikunci; di company lain tidak
INSERT INTO conversations (id, user_id, customer_id, state) VALUES
  ('30000000-0000-0000-0000-000000000002', '00000000-0000-0000-0000-00000000000c', '20000000-0000-0000-0000-000000000002', '{}');
SELECT cek((SELECT coalesce(state->>'cod_blacklist', '') = '' FROM conversations WHERE id = '30000000-0000-0000-0000-000000000002'), 'company lain tidak dikunci');
UPDATE conversations SET state = state || '{"ongkir": {"cod_available": true, "totalCOD": 1}}' WHERE id = '30000000-0000-0000-0000-000000000001';
SELECT cek((SELECT (state->'ongkir'->>'cod_available') = 'false' FROM conversations WHERE id = '30000000-0000-0000-0000-000000000001'), 'ongkir baru tetap dikunci tanpa COD');
DELETE FROM cod_blacklist WHERE nomor = '85700001111';
UPDATE conversations SET state = state || '{"x": 1}' WHERE id = '30000000-0000-0000-0000-000000000001';
SELECT cek((SELECT coalesce(state->>'cod_blacklist', '') = '' FROM conversations WHERE id = '30000000-0000-0000-0000-000000000001'), 'hapus dari blacklist → kunci lepas');

-- 9) Order lama belum dikirim lalu dibatalkan → order kedua otomatis dilepas
SELECT tes_order('q1', 'a', '0a', '081300000003', 'cod', 'pending', NULL, NULL, now() - interval '1 day');
SELECT tes_order('q2', 'a', '0a', '081300000003', 'cod');
SELECT cek((o('q2')).ditahan AND (o('q2')).ditahan_alasan LIKE '%belum dikirim%', 'order lama pending → order kedua ditahan');
UPDATE orders_new SET status = 'cancelled' WHERE id = (o('q1')).id;
SELECT cek(NOT (o('q2')).ditahan AND (o('q2')).ditahan_hasil = 'dilepas_otomatis', 'order lama batal → dilepas');

-- 10) Order lama dihapus → dilepas
SELECT tes_order('r1', 'a', '0a', '081300000004', 'cod', 'dikirim', 'INCOMING', 'JNE444', now() - interval '1 day');
SELECT tes_order('r2', 'b', '0b', '081300000004', 'cod');
DELETE FROM orders_new WHERE id = (o('r1')).id;
SELECT cek(NOT (o('r2')).ditahan, 'order lama dihapus → dilepas');

-- 11) Sampai lebih dari 7 hari lalu = repeat order biasa; 5 hari lalu = tanya pembeli
SELECT tes_order('s1', 'a', '0a', '081300000005', 'cod', 'selesai', 'DELIVERED', 'JNE555', now() - interval '10 days');
SELECT tes_order('s2', 'a', '0a', '081300000005', 'cod');
SELECT cek(NOT (o('s2')).ditahan, 'paket sampai 10 hari lalu → tidak ditahan');
SELECT tes_order('t1', 'a', '0a', '081300000006', 'cod', 'selesai', 'POD', 'JNE666', now() - interval '5 days');
SELECT tes_order('t2', 'b', '0b', '081300000006', 'transfer');
SELECT cek((o('t2')).ditahan_tahap = 'tanya_pembeli', 'paket sampai 5 hari lalu → tanya pembeli');

-- 12) Order lama lebih dari 30 hari tidak dihitung
SELECT tes_order('u1', 'a', '0a', '081300000007', 'cod', 'dikirim', 'UNDELIVERED', 'JNE777', now() - interval '40 days');
SELECT tes_order('u2', 'a', '0a', '081300000007', 'cod');
SELECT cek(NOT (o('u2')).ditahan, 'order lama > 30 hari tidak dihitung');

-- 13) Produk tanpa SKU → pakai product_id yang sama
SELECT tes_order('v1', 'a', 'e0', '081300000008', 'cod', 'dikirim', 'INCOMING', 'JNE888', now() - interval '1 day');
SELECT tes_order('v2', 'a', 'e0', '081300000008', 'cod');
SELECT tes_order('v3', 'a', '0a', '081300000008', 'cod');
SELECT cek((o('v2')).ditahan AND NOT (o('v3')).ditahan, 'SKU kosong → dicek per produk');

-- 14) Order ditahan dibatalkan CS → tidak ditahan lagi
SELECT tes_order('w1', 'a', '0a', '081300000009', 'cod', 'dikirim', 'INCOMING', 'JNE999', now() - interval '1 day');
SELECT tes_order('w2', 'a', '0a', '081300000009', 'cod');
SELECT id FROM botwa_batal_tahan((o('w2')).id, 'batal_pembeli_tidak');
SELECT cek((o('w2')).status = 'cancelled' AND NOT (o('w2')).ditahan AND (o('w2')).ditahan_hasil = 'batal_pembeli_tidak', 'batal lewat fungsi');

-- 15) Update tracking biasa pada order tidak ditahan tetap jalan
UPDATE orders_new SET status_tracking = 'ON DELIVERY' WHERE id = (o('bl_tf')).id;
SELECT cek((o('bl_tf')).status_tracking = 'ON DELIVERY', 'update tracking biasa tidak terganggu');

-- 16) Tahan selesai → penanda notif selesai di-reset; klaim notif tidak diulang
SELECT tes_order('x1', 'a', '0a', '081300000010', 'cod', 'dikirim', 'INCOMING', 'JNE1010', now() - interval '1 day');
SELECT tes_order('x2', 'a', '0a', '081300000010', 'cod');
UPDATE orders_new SET ditahan_notif_at = now() WHERE id = (o('x2')).id;
UPDATE orders_new SET status = 'cancelled' WHERE id = (o('x1')).id;
SELECT cek(NOT (o('x2')).ditahan AND (o('x2')).ditahan_hasil = 'dilepas_otomatis' AND (o('x2')).ditahan_selesai_notif_at IS NULL,
           'paket lama batal → order dilepas, grup perlu dikabari');
UPDATE orders_new SET ditahan_selesai_notif_at = now() WHERE id = (o('x2')).id;
UPDATE orders_new SET status_tracking = 'MENUNGGU' WHERE id = (o('x2')).id;
SELECT cek((o('x2')).ditahan_selesai_notif_at IS NOT NULL, 'notif selesai tidak di-reset oleh update biasa');
