-- ═══════════════════════════════════════════════════════════════════════════
--  Tahan order dobel + blacklist COD nomor RTS (orders_new)
--  BELUM dijalankan di Supabase. Jalankan SETELAH migration repeat order
--  (2026-12-15-repeat-order.sql) dan SEBELUM merge PR ini.
--  Aman dijalankan ulang (IF NOT EXISTS / CREATE OR REPLACE / DROP TRIGGER IF EXISTS).
--
--  Aturan (disepakati Alam 15 Des):
--  1. Nomor pembeli + SKU produk yang sama, di semua CS ADSY (satu company),
--     order lama masih jalan / pending / UNDELIVERED / bermasalah
--       → order baru tetap tercatat tapi DITAHAN: tidak bisa dapat resi
--         (Mengantar otomatis maupun tombol resi di dashboard). Tidak ada tombol lepas paksa.
--  2. Order lama sudah sampai (DELIVERED/POD)
--       → bot WA pembeli: order kedua tetap dikirim?
--         ya = dilepas otomatis; tidak / 3 hari tidak dibalas = dibatalkan. (api/_lib/tahan-order.js)
--  3. Order lama RTS → order yang ditahan karenanya dibatalkan, dan nomor itu
--     diblacklist COD di SEMUA SKU (satu company). Pembeli hanya bisa Transfer.
--
--  Kunci nomor: nomor WA tanpa awalan 0/62 (0812..., 62812..., +62 812... dianggap sama).
--  Kunci produk: products.sku (huruf besar/kecil sama). SKU kosong → pakai product_id yang sama.
--  "Satu company": user di tabel companies (aktif) yang sama; user tanpa company → dirinya sendiri.
--
--  Batas waktu (ubah di botwa_tahan_cfg kalau perlu):
--    - order lama yang dicek: dibuat maksimal 30 hari sebelum order baru
--    - order lama SUDAH SAMPAI baru memicu pertanyaan ke pembeli kalau order lama
--      dibuat maksimal 7 hari sebelum order baru (lebih lama dari itu = repeat order biasa;
--      di data 30 hari terakhir 2 order seperti itu ternyata repeat asli 12-14 hari kemudian)
--
--  Hanya berlaku untuk akun di company ADSY (Alam: fokus ADSY). Company lain tidak berubah.
--  Untuk menambah company, ubah botwa_tahan_berlaku.
-- ═══════════════════════════════════════════════════════════════════════════

-- ─── Kolom baru ────────────────────────────────────────────────────────────
ALTER TABLE orders_new
  ADD COLUMN IF NOT EXISTS ditahan                 boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS ditahan_tahap           text,        -- tunggu_paket_lama | tanya_pembeli | ganti_transfer
  ADD COLUMN IF NOT EXISTS ditahan_alasan          text,
  ADD COLUMN IF NOT EXISTS ditahan_karena_order_id uuid,        -- order lama penyebab
  ADD COLUMN IF NOT EXISTS ditahan_at              timestamptz,
  ADD COLUMN IF NOT EXISTS ditahan_tanya_at        timestamptz, -- kapan pembeli ditanya (tahap tanya_pembeli)
  ADD COLUMN IF NOT EXISTS ditahan_notif_at        timestamptz, -- kapan grup CS dikabari
  ADD COLUMN IF NOT EXISTS ditahan_selesai_at      timestamptz,
  ADD COLUMN IF NOT EXISTS ditahan_hasil           text,        -- dilepas_* | batal_*
  ADD COLUMN IF NOT EXISTS ditahan_selesai_notif_at timestamptz, -- kapan grup CS dikabari tahan selesai
  ADD COLUMN IF NOT EXISTS rts_at                  timestamptz; -- kapan paket ini RTS (diisi trigger)

CREATE INDEX IF NOT EXISTS orders_new_ditahan_idx ON orders_new (ditahan_tahap) WHERE ditahan;
CREATE INDEX IF NOT EXISTS orders_new_ditahan_karena_idx ON orders_new (ditahan_karena_order_id) WHERE ditahan;

CREATE TABLE IF NOT EXISTS cod_blacklist (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  nomor    text NOT NULL,
  user_id    uuid,          -- CS tempat RTS terjadi (blacklist berlaku untuk satu company)
  order_id   uuid,          -- order yang RTS
  alasan     text NOT NULL DEFAULT 'RTS',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS cod_blacklist_order_uq ON cod_blacklist (order_id) WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS cod_blacklist_phone_idx ON cod_blacklist (nomor);
ALTER TABLE cod_blacklist ENABLE ROW LEVEL SECURITY;   -- tanpa policy: hanya service_role / fungsi
COMMENT ON TABLE cod_blacklist IS 'Nomor yang paketnya RTS → tidak boleh COD lagi (semua SKU, satu company). Hapus baris untuk buka lagi.';

-- ─── Helper ────────────────────────────────────────────────────────────────
-- Nomor WA tanpa awalan 0 / 62: 0812-3456-7890, 6281234567890, +62 812 3456 7890 → 81234567890
CREATE OR REPLACE FUNCTION botwa_nomor(p text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN length(n) >= 8 THEN n END
  FROM (SELECT CASE WHEN d LIKE '62%' THEN substr(d, 3)
                    WHEN d LIKE '0%'  THEN substr(d, 2)
                    ELSE d END AS n
          FROM (SELECT regexp_replace(coalesce(p, ''), '\D', '', 'g') AS d) s) t
$$;

CREATE INDEX IF NOT EXISTS orders_new_nomor_idx ON orders_new (botwa_nomor(customer_phone));

CREATE OR REPLACE FUNCTION botwa_tahan_cfg(p_key text) RETURNS interval
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE p_key
    WHEN 'cek_order_lama' THEN interval '30 days'
    WHEN 'tanya_kalau_sampai' THEN interval '7 days'
  END
$$;

-- User satu company (tabel companies aktif). Tanpa company → dirinya sendiri.
CREATE OR REPLACE FUNCTION botwa_rekan_user_ids(p_user uuid) RETURNS uuid[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT array_agg(DISTINCT x) FROM (
    SELECT unnest(c.assigned_user_ids) AS x
      FROM companies c
     WHERE coalesce(c.aktif, true) AND p_user = ANY (c.assigned_user_ids)
    UNION SELECT p_user
  ) s WHERE x IS NOT NULL
$$;

-- Aturan ini hanya untuk akun ADSY
CREATE OR REPLACE FUNCTION botwa_tahan_berlaku(p_user uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM companies c
                  WHERE coalesce(c.aktif, true) AND c.name ILIKE '%adsy%'
                    AND p_user = ANY (c.assigned_user_ids))
$$;

-- Kondisi satu order: batal | rts | sampai | jalan
CREATE OR REPLACE FUNCTION botwa_kondisi_order(p_status text, p_tracking text, p_rts_at timestamptz)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN lower(coalesce(p_status, '')) IN ('cancelled', 'canceled', 'batal', 'dibatalkan', 'failed') THEN 'batal'
    WHEN p_rts_at IS NOT NULL OR lower(coalesce(p_status, '')) IN ('retur', 'returned')
      OR upper(coalesce(p_tracking, '')) IN ('RTS', 'RETURN TO SHIPPER', 'DELIVERY RETURN',
                                             'PACKAGE RETURNED TO SELLER', 'RETURNED', 'RETUR') THEN 'rts'
    WHEN upper(coalesce(p_tracking, '')) IN ('CANCELLED', 'CANCELED', 'CNX', 'CSTCNC') THEN 'batal'
    WHEN lower(coalesce(p_status, '')) = 'selesai'
      OR upper(coalesce(p_tracking, '')) IN ('DELIVERED', 'POD', 'PAKET TELAH DITERIMA') THEN 'sampai'
    ELSE 'jalan'
  END
$$;

CREATE OR REPLACE FUNCTION botwa_tracking_rts(p_tracking text) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT upper(coalesce(p_tracking, '')) IN ('RTS', 'RETURN TO SHIPPER', 'DELIVERY RETURN',
                                             'PACKAGE RETURNED TO SELLER', 'RETURNED', 'RETUR')
$$;

-- Nomor ini diblacklist COD di company user ini?
CREATE OR REPLACE FUNCTION botwa_cod_diblok(p_user uuid, p_phone text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT botwa_nomor(p_phone) IS NOT NULL AND botwa_tahan_berlaku(p_user) AND EXISTS (
    SELECT 1 FROM cod_blacklist b
     WHERE b.nomor = botwa_nomor(p_phone)
       AND (b.user_id IS NULL OR b.user_id = ANY (botwa_rekan_user_ids(p_user)))
  )
$$;

-- Hitung apakah satu order harus ditahan. Tidak mengubah apa-apa.
CREATE OR REPLACE FUNCTION botwa_hitung_tahan(
  p_id uuid, p_user uuid, p_phone text, p_product uuid, p_metode text, p_created timestamptz)
RETURNS TABLE (tahap text, alasan text, karena_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_phone text := botwa_nomor(p_phone);
  v_sku   text;
  v_ref   timestamptz := coalesce(p_created, now());
  v_rekan uuid[];
  r       record;
  v_k     text;
BEGIN
  IF v_phone IS NULL OR p_user IS NULL OR NOT botwa_tahan_berlaku(p_user) THEN RETURN; END IF;

  -- Nomor RTS: COD tidak boleh sama sekali (semua SKU)
  IF lower(coalesce(p_metode, '')) = 'cod' AND botwa_cod_diblok(p_user, p_phone) THEN
    tahap := 'ganti_transfer';
    alasan := 'Nomor ini pernah RTS, COD diblok. Ganti ke Transfer atau batalkan.';
    SELECT b.order_id INTO karena_id FROM cod_blacklist b
     WHERE b.nomor = v_phone ORDER BY b.created_at DESC LIMIT 1;
    RETURN NEXT; RETURN;
  END IF;

  SELECT nullif(upper(trim(sku)), '') INTO v_sku FROM products WHERE id = p_product;
  v_rekan := botwa_rekan_user_ids(p_user);

  -- Order lama terakhir dengan SKU sama (yang tidak batal)
  FOR r IN
    SELECT o.id, o.status, o.status_tracking, o.rts_at, o.no_resi, o.created_at, o.customer_nama
      FROM orders_new o
      LEFT JOIN products p ON p.id = o.product_id
     WHERE o.id IS DISTINCT FROM p_id
       AND o.user_id = ANY (v_rekan)
       AND botwa_nomor(o.customer_phone) = v_phone
       AND o.created_at <= v_ref
       AND o.created_at >= v_ref - botwa_tahan_cfg('cek_order_lama')
       AND (CASE WHEN v_sku IS NOT NULL THEN upper(trim(p.sku)) = v_sku
                 ELSE o.product_id = p_product END)
     ORDER BY o.created_at DESC
  LOOP
    v_k := botwa_kondisi_order(r.status, r.status_tracking, r.rts_at);
    CONTINUE WHEN v_k = 'batal';
    IF v_k = 'jalan' THEN
      tahap := 'tunggu_paket_lama';
      alasan := CASE WHEN coalesce(r.no_resi, '') = ''
                     THEN 'Order sebelumnya ' || to_char(r.created_at AT TIME ZONE 'Asia/Jakarta', 'DD Mon') || ' belum dikirim'
                     ELSE 'Paket sebelumnya (resi ' || r.no_resi || ') belum sampai: ' || coalesce(r.status_tracking, r.status) END;
      karena_id := r.id;
      RETURN NEXT;
    ELSIF v_k = 'sampai' AND r.created_at >= v_ref - botwa_tahan_cfg('tanya_kalau_sampai') THEN
      tahap := 'tanya_pembeli';
      alasan := 'Paket sebelumnya' || CASE WHEN coalesce(r.no_resi, '') <> '' THEN ' (resi ' || r.no_resi || ')' ELSE '' END
                || ' sudah sampai. Menunggu pembeli konfirmasi order kedua.';
      karena_id := r.id;
      RETURN NEXT;
    END IF;
    -- rts: sudah ditangani blacklist COD di atas (Transfer boleh). sampai lama: repeat order biasa.
    RETURN;
  END LOOP;
END $$;

-- ─── Trigger orders_new: sebelum insert ────────────────────────────────────
CREATE OR REPLACE FUNCTION botwa_tahan_before_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE t record;
BEGIN
  IF coalesce(NEW.customer_phone, '') = '' AND NEW.customer_id IS NOT NULL THEN
    SELECT regexp_replace(c.wa_number, '^62', '0') INTO NEW.customer_phone
      FROM customers c WHERE c.id = NEW.customer_id;
  END IF;
  IF botwa_tracking_rts(NEW.status_tracking) AND NEW.rts_at IS NULL THEN NEW.rts_at := now(); END IF;
  IF lower(coalesce(NEW.status, 'pending')) NOT IN ('pending', 'siap_kirim') THEN RETURN NEW; END IF;

  SELECT * INTO t FROM botwa_hitung_tahan(NEW.id, NEW.user_id, NEW.customer_phone,
                                          NEW.product_id, NEW.metode, NEW.created_at) LIMIT 1;
  IF t.tahap IS NOT NULL THEN
    NEW.ditahan := true;
    NEW.ditahan_tahap := t.tahap;
    NEW.ditahan_alasan := t.alasan;
    NEW.ditahan_karena_order_id := t.karena_id;
    NEW.ditahan_at := now();
  ELSE
    NEW.ditahan := false;
  END IF;
  RETURN NEW;
EXCEPTION WHEN others THEN
  -- Jangan pernah gagalkan order masuk gara-gara cek tahan
  RAISE WARNING 'botwa_tahan_before_insert: %', SQLERRM;
  RETURN NEW;
END $$;

-- ─── Trigger orders_new: sebelum update (penjaga) ──────────────────────────
CREATE OR REPLACE FUNCTION botwa_tahan_before_update() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  t record;
  v_lepas boolean := coalesce(current_setting('botwa.lepas_tahan', true), '') = '1';
BEGIN
  IF botwa_tracking_rts(NEW.status_tracking) AND NEW.rts_at IS NULL THEN NEW.rts_at := now(); END IF;
  IF lower(coalesce(NEW.status, '')) IN ('retur', 'returned') AND NEW.rts_at IS NULL THEN NEW.rts_at := now(); END IF;
  -- Tahan baru selesai (dilepas / batal) → grup CS perlu dikabari lagi (cron di api/followup.js)
  IF NEW.ditahan_selesai_at IS DISTINCT FROM OLD.ditahan_selesai_at THEN NEW.ditahan_selesai_notif_at := NULL; END IF;

  IF NOT OLD.ditahan THEN
    -- Kolom tahan hanya diisi lewat trigger/fungsi, bukan dari dashboard
    IF NEW.ditahan AND NOT v_lepas THEN NEW.ditahan := false; END IF;
    -- Metode diubah ke COD (edit order di dashboard) untuk nomor yang diblacklist → tahan
    IF NOT NEW.ditahan AND NOT v_lepas
       AND lower(coalesce(NEW.metode, '')) = 'cod' AND lower(coalesce(OLD.metode, '')) <> 'cod'
       AND lower(coalesce(NEW.status, 'pending')) IN ('pending', 'siap_kirim')
       AND coalesce(NEW.no_resi, '') = '' THEN
      BEGIN
        SELECT * INTO t FROM botwa_hitung_tahan(NEW.id, NEW.user_id, NEW.customer_phone,
                                                NEW.product_id, NEW.metode, NEW.created_at) LIMIT 1;
        IF t.tahap = 'ganti_transfer' THEN
          NEW.ditahan := true; NEW.ditahan_tahap := t.tahap; NEW.ditahan_alasan := t.alasan;
          NEW.ditahan_karena_order_id := t.karena_id; NEW.ditahan_at := now();
          NEW.ditahan_notif_at := NULL; NEW.ditahan_tanya_at := NULL;
          NEW.ditahan_selesai_at := NULL; NEW.ditahan_hasil := NULL;
        END IF;
      EXCEPTION WHEN others THEN
        RAISE WARNING 'botwa_tahan_before_update (ganti COD): %', SQLERRM;
      END;
    END IF;
    RETURN NEW;
  END IF;

  -- Tidak ada yang boleh melepas tahan dari luar (dashboard, API) — hanya fungsi di file ini
  IF NOT NEW.ditahan AND NOT v_lepas THEN NEW.ditahan := true; END IF;

  -- Order dibatalkan → tidak ditahan lagi
  IF lower(coalesce(NEW.status, '')) IN ('cancelled', 'canceled', 'batal') THEN
    NEW.ditahan := false;
    NEW.ditahan_selesai_at := coalesce(NEW.ditahan_selesai_at, now());
    NEW.ditahan_hasil := coalesce(NEW.ditahan_hasil, 'batal_manual');
    RETURN NEW;
  END IF;

  -- COD → Transfer pada order yang ditahan karena blacklist: hitung ulang
  IF NEW.ditahan AND OLD.ditahan_tahap = 'ganti_transfer' AND lower(coalesce(NEW.metode, '')) <> 'cod' THEN
    SELECT * INTO t FROM botwa_hitung_tahan(NEW.id, NEW.user_id, NEW.customer_phone,
                                            NEW.product_id, NEW.metode, NEW.created_at) LIMIT 1;
    IF t.tahap IS NULL THEN
      NEW.ditahan := false;
      NEW.ditahan_selesai_at := now();
      NEW.ditahan_hasil := 'dilepas_ganti_transfer';
    ELSE
      NEW.ditahan_tahap := t.tahap; NEW.ditahan_alasan := t.alasan;
      NEW.ditahan_karena_order_id := t.karena_id; NEW.ditahan_notif_at := NULL; NEW.ditahan_tanya_at := NULL;
    END IF;
  END IF;

  -- Order ditahan tidak boleh dapat resi / dikirim
  IF NEW.ditahan AND (
       (coalesce(NEW.no_resi, '') <> '' AND coalesce(OLD.no_resi, '') = '')
    OR (lower(coalesce(NEW.status, '')) = 'dikirim' AND lower(coalesce(OLD.status, '')) <> 'dikirim')
    OR (NEW.mengantar_status = 'sent' AND OLD.mengantar_status IS DISTINCT FROM 'sent')
  ) THEN
    RAISE EXCEPTION 'ORDER_DITAHAN: %', coalesce(NEW.ditahan_alasan, 'order ditahan')
      USING ERRCODE = 'P0001', HINT = 'Order ini ditahan, tidak bisa dikirim.';
  END IF;
  RETURN NEW;
END $$;

-- Lepas / batalkan order ditahan dari kode server (service_role)
CREATE OR REPLACE FUNCTION botwa_lepas_tahan(p_order uuid, p_hasil text DEFAULT 'dilepas')
RETURNS SETOF orders_new LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_prev text := coalesce(current_setting('botwa.lepas_tahan', true), '');
BEGIN
  PERFORM set_config('botwa.lepas_tahan', '1', true);
  RETURN QUERY UPDATE orders_new
     SET ditahan = false, ditahan_selesai_at = now(), ditahan_hasil = coalesce(p_hasil, 'dilepas')
   WHERE id = p_order AND ditahan
  RETURNING *;
  PERFORM set_config('botwa.lepas_tahan', v_prev, true);
END $$;

CREATE OR REPLACE FUNCTION botwa_batal_tahan(p_order uuid, p_hasil text DEFAULT 'batal')
RETURNS SETOF orders_new LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  RETURN QUERY UPDATE orders_new
     SET status = 'cancelled', ditahan_selesai_at = now(), ditahan_hasil = coalesce(p_hasil, 'batal')
   WHERE id = p_order AND ditahan
  RETURNING *;
END $$;

-- Hitung ulang order-order yang ditahan karena p_blocker (order lama berubah kondisi / dihapus)
CREATE OR REPLACE FUNCTION botwa_tahan_hitung_ulang(p_blocker uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE h record; t record;
BEGIN
  FOR h IN SELECT * FROM orders_new
            WHERE ditahan AND ditahan_karena_order_id = p_blocker
              AND ditahan_tahap IN ('tunggu_paket_lama', 'tanya_pembeli')
  LOOP
    SELECT * INTO t FROM botwa_hitung_tahan(h.id, h.user_id, h.customer_phone,
                                            h.product_id, h.metode, h.created_at) LIMIT 1;
    IF t.tahap IS NULL THEN
      PERFORM botwa_lepas_tahan(h.id, 'dilepas_otomatis');
    ELSIF t.tahap IS DISTINCT FROM h.ditahan_tahap OR t.karena_id IS DISTINCT FROM h.ditahan_karena_order_id THEN
      UPDATE orders_new
         SET ditahan_tahap = t.tahap, ditahan_alasan = t.alasan, ditahan_karena_order_id = t.karena_id,
             ditahan_tanya_at = NULL,
             ditahan_notif_at = CASE WHEN t.tahap = 'tanya_pembeli' THEN ditahan_notif_at END
       WHERE id = h.id;
    END IF;
  END LOOP;
END $$;

-- Paket RTS: blacklist COD, batalkan order yang menunggu paket ini, tahan order COD lain nomor ini
CREATE OR REPLACE FUNCTION botwa_proses_rts(p_order uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE o record; v_phone text; v_rekan uuid[];
        v_prev text := coalesce(current_setting('botwa.lepas_tahan', true), '');
BEGIN
  SELECT * INTO o FROM orders_new WHERE id = p_order;
  v_phone := botwa_nomor(o.customer_phone);
  IF v_phone IS NULL OR NOT botwa_tahan_berlaku(o.user_id) THEN RETURN; END IF;
  v_rekan := botwa_rekan_user_ids(o.user_id);
  PERFORM set_config('botwa.lepas_tahan', '1', true);

  INSERT INTO cod_blacklist (nomor, user_id, order_id, alasan)
  VALUES (v_phone, o.user_id, o.id, 'RTS ' || coalesce(o.no_resi, ''))
  ON CONFLICT (order_id) WHERE order_id IS NOT NULL DO NOTHING;

  -- Tandai percakapan nomor ini (trigger conversations mengunci COD)
  UPDATE conversations c
     SET state = coalesce(c.state, '{}'::jsonb) || '{"cod_blacklist": true}'::jsonb
    FROM customers cu
   WHERE cu.id = c.customer_id AND c.user_id = ANY (v_rekan)
     AND botwa_nomor(cu.wa_number) = v_phone
     AND coalesce(c.state ->> 'cod_blacklist', '') <> 'true';

  -- Order yang menunggu paket ini → batal
  UPDATE orders_new
     SET status = 'cancelled', ditahan_selesai_at = now(), ditahan_hasil = 'batal_rts'
   WHERE ditahan AND ditahan_karena_order_id = o.id;

  -- Order COD lain nomor ini yang belum dikirim → tahan, minta ganti Transfer
  UPDATE orders_new
     SET ditahan = true, ditahan_tahap = 'ganti_transfer', ditahan_at = now(),
         ditahan_alasan = 'Nomor ini pernah RTS, COD diblok. Ganti ke Transfer atau batalkan.',
         ditahan_karena_order_id = o.id, ditahan_notif_at = NULL, ditahan_tanya_at = NULL
   WHERE NOT ditahan AND id <> o.id
     AND user_id = ANY (v_rekan)
     AND botwa_nomor(customer_phone) = v_phone
     AND lower(coalesce(metode, '')) = 'cod'
     AND lower(coalesce(status, '')) IN ('pending', 'siap_kirim')
     AND coalesce(no_resi, '') = ''
     AND coalesce(mengantar_status, 'pending') <> 'sent';
  PERFORM set_config('botwa.lepas_tahan', v_prev, true);
END $$;

-- ─── Trigger orders_new: setelah update / delete (reaksi) ──────────────────
CREATE OR REPLACE FUNCTION botwa_tahan_after_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_lama text; v_baru text;
BEGIN
  IF pg_trigger_depth() > 6 THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN
    PERFORM botwa_tahan_hitung_ulang(OLD.id);
    RETURN NULL;
  END IF;

  v_lama := botwa_kondisi_order(OLD.status, OLD.status_tracking, OLD.rts_at);
  v_baru := botwa_kondisi_order(NEW.status, NEW.status_tracking, NEW.rts_at);
  IF v_lama = v_baru THEN RETURN NULL; END IF;

  IF v_baru = 'rts' THEN
    PERFORM botwa_proses_rts(NEW.id);
  ELSIF v_baru IN ('sampai', 'batal') THEN
    PERFORM botwa_tahan_hitung_ulang(NEW.id);
  END IF;
  RETURN NULL;
EXCEPTION WHEN others THEN
  -- Reaksi gagal tidak boleh menggagalkan update tracking
  RAISE WARNING 'botwa_tahan_after_change: %', SQLERRM;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS trg_orders_new_tahan_ins ON orders_new;
CREATE TRIGGER trg_orders_new_tahan_ins BEFORE INSERT ON orders_new
  FOR EACH ROW EXECUTE FUNCTION botwa_tahan_before_insert();

DROP TRIGGER IF EXISTS trg_orders_new_tahan_upd ON orders_new;
CREATE TRIGGER trg_orders_new_tahan_upd BEFORE UPDATE ON orders_new
  FOR EACH ROW EXECUTE FUNCTION botwa_tahan_before_update();

DROP TRIGGER IF EXISTS trg_orders_new_tahan_after ON orders_new;
CREATE TRIGGER trg_orders_new_tahan_after AFTER UPDATE OR DELETE ON orders_new
  FOR EACH ROW EXECUTE FUNCTION botwa_tahan_after_change();

-- ─── Trigger conversations: nomor blacklist → COD dikunci di state ─────────
--  state.cod_blacklist = true, dan state.ongkir.cod_available = false (+ cod_blacklist)
--  supaya semua jalur yang sudah paham "wilayah tanpa COD" (prompt, FU, VPS) ikut tidak menawarkan COD.
CREATE OR REPLACE FUNCTION botwa_conv_cod_blacklist() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_phone text; v_diblok boolean;
BEGIN
  IF NEW.customer_id IS NULL THEN RETURN NEW; END IF;
  SELECT wa_number INTO v_phone FROM customers WHERE id = NEW.customer_id;
  v_diblok := botwa_cod_diblok(NEW.user_id, v_phone);
  IF v_diblok THEN
    NEW.state := coalesce(NEW.state, '{}'::jsonb) || '{"cod_blacklist": true}'::jsonb;
    IF jsonb_typeof(NEW.state -> 'ongkir') = 'object' THEN
      NEW.state := jsonb_set(NEW.state, '{ongkir}',
        (NEW.state -> 'ongkir') || '{"cod_available": false, "cod_blacklist": true, "totalCOD": 0, "feeCOD": 0}'::jsonb);
    END IF;
  ELSIF coalesce(NEW.state ->> 'cod_blacklist', '') = 'true' THEN
    -- Nomor sudah dihapus dari blacklist
    NEW.state := NEW.state - 'cod_blacklist';
  END IF;
  RETURN NEW;
EXCEPTION WHEN others THEN
  RAISE WARNING 'botwa_conv_cod_blacklist: %', SQLERRM;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_conversations_cod_blacklist ON conversations;
CREATE TRIGGER trg_conversations_cod_blacklist BEFORE INSERT OR UPDATE OF state, customer_id ON conversations
  FOR EACH ROW EXECUTE FUNCTION botwa_conv_cod_blacklist();

-- ─── Hak akses ─────────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION botwa_lepas_tahan(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION botwa_batal_tahan(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION botwa_proses_rts(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION botwa_tahan_hitung_ulang(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION botwa_cod_diblok(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION botwa_tahan_berlaku(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION botwa_hitung_tahan(uuid, uuid, text, uuid, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION botwa_lepas_tahan(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION botwa_batal_tahan(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION botwa_cod_diblok(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION botwa_hitung_tahan(uuid, uuid, text, uuid, text, timestamptz) TO service_role;

-- ─── Isi awal ──────────────────────────────────────────────────────────────
-- 1) Paket yang sekarang berstatus RTS → rts_at + blacklist COD (16 nomor ADSY per 15 Des, 19 percakapan).
UPDATE orders_new SET rts_at = coalesce(updated_at, created_at)
 WHERE rts_at IS NULL AND (botwa_tracking_rts(status_tracking) OR lower(coalesce(status, '')) IN ('retur', 'returned'));

INSERT INTO cod_blacklist (nomor, user_id, order_id, alasan)
SELECT botwa_nomor(o.customer_phone), o.user_id, o.id, 'RTS ' || coalesce(o.no_resi, '')
  FROM orders_new o
 WHERE o.rts_at IS NOT NULL AND botwa_nomor(o.customer_phone) IS NOT NULL
   AND botwa_tahan_berlaku(o.user_id)
ON CONFLICT (order_id) WHERE order_id IS NOT NULL DO NOTHING;

-- 2) Tandai percakapan nomor blacklist (trigger conversations ikut mengunci ongkir COD)
UPDATE conversations c SET state = coalesce(c.state, '{}'::jsonb) || '{"cod_blacklist": true}'::jsonb
  FROM customers cu
 WHERE cu.id = c.customer_id AND botwa_cod_diblok(c.user_id, cu.wa_number)
   AND coalesce(c.state ->> 'cod_blacklist', '') <> 'true';

-- 3) Order pending yang sekarang sudah harus ditahan (mis. order kedua Ashari 9ee175c0)
DO $$
BEGIN
  PERFORM set_config('botwa.lepas_tahan', '1', true);
  WITH calon AS (
    SELECT o.id, t.tahap, t.alasan, t.karena_id
      FROM orders_new o
      CROSS JOIN LATERAL botwa_hitung_tahan(o.id, o.user_id, o.customer_phone, o.product_id, o.metode, o.created_at) t
     WHERE NOT o.ditahan AND lower(coalesce(o.status, '')) IN ('pending', 'siap_kirim')
       AND coalesce(o.no_resi, '') = '' AND coalesce(o.mengantar_status, 'pending') <> 'sent'
       AND o.created_at > now() - interval '30 days'
  )
  UPDATE orders_new o
     SET ditahan = true, ditahan_tahap = c.tahap, ditahan_alasan = c.alasan,
         ditahan_karena_order_id = c.karena_id, ditahan_at = now()
    FROM calon c WHERE c.id = o.id;
  PERFORM set_config('botwa.lepas_tahan', '', true);
END $$;

-- ─── Opsional, BELUM diputuskan Alam ──────────────────────────────────────
-- 10 order ADSY tercatat RTS lalu POD/"selesai" (kemungkinan paket balik ke gudang tapi
-- dianggap terkirim). Kalau mau nomornya ikut diblacklist, buka komentar ini:
-- INSERT INTO cod_blacklist (nomor, user_id, order_id, alasan)
-- SELECT botwa_nomor(o.customer_phone), o.user_id, o.id, 'RTS lalu POD'
--   FROM orders_new o
--  WHERE o.rts_at IS NULL AND lower(o.status) = 'selesai' AND botwa_tahan_berlaku(o.user_id)
--    AND o.tracking_events::text ILIKE '%RTS%'
-- ON CONFLICT (order_id) WHERE order_id IS NOT NULL DO NOTHING;
