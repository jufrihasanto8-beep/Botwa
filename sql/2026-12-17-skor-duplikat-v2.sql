-- ═══════════════════════════════════════════════════════════
--  Skor duplikat order v2 (orders_new)
--  Jalankan sekali di: Supabase Dashboard → SQL Editor (project BotWa),
--  SETELAH sql/2026-12-11-skor-duplikat.sql. Aman dijalankan ulang.
--
--  Kenapa: order Indra 17 Des (2 order SERUM NOTELLII, 3 menit beda, beda chat)
--  cuma dapat skor 15 dan 40, jadi resi tidak ditahan. Penyebabnya:
--    1. Kelurahan di order kedua kosong → bonus wilayah +40 hilang semua.
--    2. Pembersihan jalan tidak simetris: order pertama nama kelurahannya ikut
--       dibuang dari teks jalan ("jalan dusun 3"), order kedua tidak
--       ("jalan denai sarang burung dusun 3 ...") → kemiripan jalan jatuh.
--    3. Nama kabupaten tanpa awalan ("deli serdang") tidak ikut dibuang dari jalan.
--
--  Perubahan:
--    a. Aturan HARI YANG SAMA (24 jam): nama mirip + produk sama + kodepos sama
--       (atau kecamatan+kabupaten sama kalau kodepos kosong) → skor minimal 85
--       (≥ 80 = resi ditahan sampai CS centang manual).
--    b. Aturan NOMOR WA: nomor WA pembeli sama + produk sama dalam 24 jam
--       → skor minimal 90. Dalam 7 hari → +30.
--    c. Kecamatan + kabupaten sama tapi salah satu kelurahan kosong → +30
--       (sebelumnya 0).
--    d. Jalan dibandingkan dua arah: nama wilayah KEDUA order dibuang dari
--       KEDUA teks jalan, termasuk nama kabupaten/kota tanpa awalan.
--  Bobot lama tetap: wilayah lengkap +40, jalan +20, nama +20, produk +10,
--  kodepos +5, advertiser +5. Pembanding tetap order milik user (toko) yang sama,
--  7 hari sebelumnya, status bukan cancelled/batal.
-- ═══════════════════════════════════════════════════════════

BEGIN;

-- Nomor WA: angka saja, 08xx / 8xx → 628xx
CREATE OR REPLACE FUNCTION botwa_norm_hp(t text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN d = '' THEN ''
    WHEN d LIKE '0%'  THEN '62' || substr(d, 2)
    WHEN d LIKE '8%'  THEN '62' || d
    ELSE d END
  FROM (SELECT regexp_replace(coalesce(t, ''), '[^0-9]', '', 'g') AS d) x
$$;

-- Jalan: sama seperti v1, ditambah nama kabupaten/kota tanpa awalan ikut dibuang
-- ("Kabupaten Deli Serdang" → buang "kabupaten deli serdang" dan "deli serdang").
CREATE OR REPLACE FUNCTION botwa_norm_jalan(t text, a jsonb DEFAULT NULL) RETURNS text
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  s text := ' ' || botwa_norm_teks(t) || ' ';
  w text;
BEGIN
  s := regexp_replace(s, ' (jl|jln)(?= )', ' jalan', 'g');
  s := regexp_replace(s, ' gg(?= )', ' gang', 'g');
  s := regexp_replace(s, ' mesjid(?= )', ' masjid', 'g');
  IF a IS NOT NULL THEN
    FOREACH w IN ARRAY ARRAY[a->>'kelurahan', a->>'kecamatan', a->>'kabupaten', a->>'provinsi'] LOOP
      w := botwa_norm_teks(w);
      IF length(w) >= 3 THEN
        s := replace(s, ' ' || w || ' ', ' ');
      END IF;
      w := regexp_replace(w, '^(kabupaten|kab|kota) ', '');
      IF length(w) >= 3 THEN
        s := replace(s, ' ' || w || ' ', ' ');
      END IF;
    END LOOP;
  END IF;
  s := regexp_replace(s, ' (no|nomor|nmr|kel|kelurahan|desa|ds|kec|kecamatan|kota|kab|kabupaten|prov|provinsi)(?= )', ' ', 'g');
  RETURN trim(regexp_replace(s, '\s+', ' ', 'g'));
END $$;

-- Wilayah tanpa awalan kabupaten/kota, untuk dibandingkan
CREATE OR REPLACE FUNCTION botwa_norm_wil(t text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT regexp_replace(botwa_norm_teks(t), '^(kabupaten|kab|kota) ', '')
$$;

-- Signature baru (tambah p_customer_id) → buang versi lama dulu supaya
-- panggilan 6 argumen tidak ambigu.
DROP FUNCTION IF EXISTS botwa_dup_calc(uuid, uuid, timestamptz, text, uuid, jsonb);

CREATE OR REPLACE FUNCTION botwa_dup_calc(
  p_id uuid, p_user_id uuid, p_created_at timestamptz,
  p_nama text, p_product_id uuid, p_alamat jsonb,
  p_customer_id uuid DEFAULT NULL
) RETURNS TABLE(score integer, match_id uuid, note text)
LANGUAGE sql STABLE AS $$
  WITH me AS (
    SELECT
      botwa_norm_nama(p_nama)                                AS n,
      botwa_norm_jalan(p_alamat->>'jalan', p_alamat)         AS j,
      botwa_norm_wil(p_alamat->>'kelurahan')                 AS kel,
      botwa_norm_wil(p_alamat->>'kecamatan')                 AS kec,
      botwa_norm_wil(p_alamat->>'kabupaten')                 AS kab,
      trim(coalesce(p_alamat->>'kodepos', ''))               AS kp,
      (SELECT lower(trim(advertiser)) FROM products WHERE id = p_product_id) AS adv,
      (SELECT botwa_norm_hp(wa_number) FROM customers WHERE id = p_customer_id) AS hp,
      coalesce(p_created_at, now())                          AS t
  ),
  base AS (
    SELECT o.id, o.customer_nama, o.created_at, o.no_resi,
      o.created_at >= me.t - interval '24 hours'                          AS hari_sama,
      p_product_id IS NOT NULL AND o.product_id = p_product_id            AS prod_sama,
      me.n <> '' AND similarity(me.n, botwa_norm_nama(o.customer_nama)) > 0.7 AS nama_mirip,
      me.kp <> '' AND trim(coalesce(o.alamat->>'kodepos', '')) = me.kp    AS kp_sama,
      (me.kp = '' OR trim(coalesce(o.alamat->>'kodepos', '')) = '')       AS kp_kosong,
      coalesce(me.hp, '') <> '' AND botwa_norm_hp(c.wa_number) = me.hp    AS hp_sama,
      me.kec <> '' AND me.kab <> ''
        AND botwa_norm_wil(o.alamat->>'kecamatan') = me.kec
        AND botwa_norm_wil(o.alamat->>'kabupaten') = me.kab               AS kec_sama,
      (me.kel = '' OR botwa_norm_wil(o.alamat->>'kelurahan') = '')        AS kel_kosong,
      me.kel <> '' AND botwa_norm_wil(o.alamat->>'kelurahan') = me.kel    AS kel_sama,
      -- jalan dua arah: buang nama wilayah kedua order dari kedua teks
      CASE WHEN length(me.j) >= 5
        THEN similarity(
               botwa_norm_jalan(me.j, o.alamat),
               botwa_norm_jalan(botwa_norm_jalan(o.alamat->>'jalan', o.alamat), p_alamat))
        ELSE 0 END                                                        AS jalan_sim,
      coalesce(me.adv, '') <> '' AND lower(trim(p.advertiser)) = me.adv   AS adv_sama
    FROM me, orders_new o
    LEFT JOIN products  p ON p.id = o.product_id
    LEFT JOIN customers c ON c.id = o.customer_id
    WHERE o.user_id = p_user_id
      AND o.id IS DISTINCT FROM p_id
      AND coalesce(o.status, '') NOT IN ('cancelled', 'batal')
      AND o.created_at <  me.t
      AND o.created_at >= me.t - interval '7 days'
  ),
  cand AS (
    SELECT b.*,
      ( CASE WHEN kec_sama AND kel_sama   THEN 40
             WHEN kec_sama AND kel_kosong THEN 30 ELSE 0 END
      + CASE WHEN jalan_sim > 0.8 THEN 20 ELSE 0 END
      + CASE WHEN nama_mirip THEN 20 ELSE 0 END
      + CASE WHEN prod_sama  THEN 10 ELSE 0 END
      + CASE WHEN kp_sama    THEN 5  ELSE 0 END
      + CASE WHEN adv_sama   THEN 5  ELSE 0 END
      + CASE WHEN hp_sama AND prod_sama THEN 30 ELSE 0 END
      ) AS s0,
      CASE
        WHEN hari_sama AND hp_sama AND prod_sama THEN 'nomor WA & produk sama, kurang dari 24 jam'
        WHEN hari_sama AND nama_mirip AND prod_sama
             AND (kp_sama OR (kp_kosong AND kec_sama))
             THEN 'nama, ' || CASE WHEN kp_sama THEN 'kodepos' ELSE 'kecamatan' END
                  || ' & produk sama, kurang dari 24 jam'
      END AS alasan,
      CASE
        WHEN hari_sama AND hp_sama AND prod_sama THEN 90
        WHEN hari_sama AND nama_mirip AND prod_sama
             AND (kp_sama OR (kp_kosong AND kec_sama)) THEN 85
        ELSE 0
      END AS s_min
    FROM base b
  ),
  scored AS (
    SELECT id, customer_nama, created_at, no_resi, alasan,
           LEAST(100, GREATEST(s0, s_min)) AS s
    FROM cand
  )
  SELECT s, id,
    CASE WHEN s >= 60 THEN
      'Kemungkinan dobel dengan order ' || coalesce(nullif(customer_nama, ''), '-') || ', '
      || to_char(created_at AT TIME ZONE 'Asia/Jakarta', 'FMDD') || ' '
      || (ARRAY['Jan','Feb','Mar','Apr','Mei','Jun','Jul','Agu','Sep','Okt','Nov','Des'])
           [extract(month FROM created_at AT TIME ZONE 'Asia/Jakarta')::int]
      || ' ' || to_char(created_at AT TIME ZONE 'Asia/Jakarta', 'HH24.MI')
      || CASE WHEN coalesce(no_resi, '') <> '' THEN ', resi ' || no_resi ELSE '' END
      || CASE WHEN alasan IS NOT NULL THEN ' (' || alasan || ')' ELSE '' END
    END
  FROM scored
  WHERE s > 0
  ORDER BY s DESC, created_at DESC
  LIMIT 1
$$;

CREATE OR REPLACE FUNCTION botwa_dup_trigger() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE r record;
BEGIN
  SELECT * INTO r FROM botwa_dup_calc(NEW.id, NEW.user_id, NEW.created_at,
                                      NEW.customer_nama, NEW.product_id, NEW.alamat,
                                      NEW.customer_id);
  NEW.dup_score       := coalesce(r.score, 0);
  NEW.dup_of_order_id := CASE WHEN coalesce(r.score, 0) >= 60 THEN r.match_id END;
  NEW.dup_note        := r.note;
  RETURN NEW;
EXCEPTION WHEN others THEN
  -- Jangan pernah gagalkan insert order gara-gara skor duplikat
  RAISE WARNING 'botwa_dup_trigger: %', SQLERRM;
  RETURN NEW;
END $$;

-- Ganti customer juga hitung ulang
DROP TRIGGER IF EXISTS trg_orders_new_dup ON orders_new;
CREATE TRIGGER trg_orders_new_dup
  BEFORE INSERT OR UPDATE OF alamat, customer_nama, product_id, customer_id ON orders_new
  FOR EACH ROW EXECUTE FUNCTION botwa_dup_trigger();

CREATE OR REPLACE FUNCTION botwa_dup_check(p_order_ids uuid[])
RETURNS TABLE(order_id uuid, score integer, match_id uuid, note text,
              match_nama text, match_created_at timestamptz, match_resi text,
              match_conv_id uuid, conv_id uuid, override_at timestamptz)
LANGUAGE sql STABLE AS $$
  SELECT o.id, coalesce(d.score, 0), d.match_id, d.note,
         m.customer_nama, m.created_at, m.no_resi, m.conversation_id,
         o.conversation_id, o.dup_override_at
  FROM orders_new o
  LEFT JOIN LATERAL botwa_dup_calc(o.id, o.user_id, o.created_at,
                                   o.customer_nama, o.product_id, o.alamat,
                                   o.customer_id) d ON true
  LEFT JOIN orders_new m ON m.id = d.match_id
  WHERE o.id = ANY(p_order_ids)
$$;

REVOKE ALL ON FUNCTION botwa_dup_check(uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION botwa_dup_check(uuid[]) TO service_role;

-- Hitung ulang order 7 hari terakhir yang BELUM punya resi, dan hanya baris
-- yang skornya berubah (supaya webhook sync-botwa-orders tidak kepanggil
-- untuk ratusan baris).
UPDATE orders_new o
SET dup_score       = coalesce(d.score, 0),
    dup_of_order_id = CASE WHEN coalesce(d.score, 0) >= 60 THEN d.match_id END,
    dup_note        = d.note
FROM orders_new src
LEFT JOIN LATERAL botwa_dup_calc(src.id, src.user_id, src.created_at,
                                 src.customer_nama, src.product_id, src.alamat,
                                 src.customer_id) d ON true
WHERE o.id = src.id
  AND src.created_at >= now() - interval '7 days'
  AND coalesce(src.no_resi, '') = ''
  AND coalesce(src.status, '') NOT IN ('cancelled', 'batal')
  AND (o.dup_score       IS DISTINCT FROM coalesce(d.score, 0)
    OR o.dup_note        IS DISTINCT FROM d.note);

COMMIT;
