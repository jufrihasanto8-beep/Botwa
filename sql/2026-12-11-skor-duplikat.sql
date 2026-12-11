-- ═══════════════════════════════════════════════════════════
--  Skor duplikat order (orders_new)
--  Jalankan sekali di: Supabase Dashboard → SQL Editor (project BotWa)
--  Aman dijalankan ulang (IF NOT EXISTS / CREATE OR REPLACE).
--
--  Tiap order baru dibandingkan dengan order lain milik user yang sama,
--  dibuat 7 hari SEBELUM order ini, status bukan cancelled/batal:
--    kelurahan + kecamatan + kabupaten sama persis  +40
--    jalan mirip (pg_trgm similarity > 0.8)         +20
--    nama mirip (similarity > 0.7, tanpa gelar)     +20
--    produk sama                                    +10
--    kodepos sama                                   +5
--    advertiser produk sama                         +5
--  Skor >= 60 → dup_note diisi (label di detail order).
--  Skor >= 80 → resi ditahan di api/tracking.js sampai CS centang manual.
-- ═══════════════════════════════════════════════════════════

CREATE EXTENSION IF NOT EXISTS pg_trgm;

ALTER TABLE orders_new
  ADD COLUMN IF NOT EXISTS dup_score       integer,
  ADD COLUMN IF NOT EXISTS dup_of_order_id uuid,
  ADD COLUMN IF NOT EXISTS dup_note        text,
  ADD COLUMN IF NOT EXISTS dup_override_at timestamptz;

-- Nama: huruf kecil, tanpa tanda baca, tanpa gelar/panggilan
CREATE OR REPLACE FUNCTION botwa_norm_nama(t text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN x = '' THEN base ELSE x END
  FROM (
    SELECT base,
      trim(regexp_replace(
        regexp_replace(' ' || base || ' ',
          ' (bapak|bpk|pak|ibu|ibuk|bu|hj|h|haji|hajah|hajjah|kak|ka|mas|mbak|mba|bang|abang|wak|pakde|bude|om|tante|kang|teh|sdr|sdri|dr|drs|ir|ust|ustadz)(?= )',
          ' ', 'g'),
        '\s+', ' ', 'g')) AS x
    FROM (SELECT trim(regexp_replace(regexp_replace(lower(coalesce(t, '')), '[^a-z0-9]+', ' ', 'g'), '\s+', ' ', 'g')) AS base) b
  ) s
$$;

-- Teks dasar: huruf kecil, tanda baca jadi spasi
CREATE OR REPLACE FUNCTION botwa_norm_teks(t text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT trim(regexp_replace(regexp_replace(lower(coalesce(t, '')), '[^a-z0-9]+', ' ', 'g'), '\s+', ' ', 'g'))
$$;

-- Jalan: samakan singkatan umum (jl/jln → jalan, gg → gang, mesjid → masjid) dan
-- buang nama kelurahan/kecamatan/kabupaten/provinsi yang kadang ikut ditulis di jalan,
-- supaya "Jln Batu Bara Gg Mesjid Jamik" vs "... Kota Tebing Tinggi, Sumatera Utara" tetap mirip.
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
    END LOOP;
  END IF;
  s := regexp_replace(s, ' (no|nomor|nmr|kel|kelurahan|desa|ds|kec|kecamatan|kota|kab|kabupaten|prov|provinsi)(?= )', ' ', 'g');
  RETURN trim(regexp_replace(s, '\s+', ' ', 'g'));
END $$;

-- Hitung skor tertinggi untuk satu order (pakai nilai yang dikirim, bukan baca tabel,
-- supaya bisa dipanggil dari trigger BEFORE INSERT).
CREATE OR REPLACE FUNCTION botwa_dup_calc(
  p_id uuid, p_user_id uuid, p_created_at timestamptz,
  p_nama text, p_product_id uuid, p_alamat jsonb
) RETURNS TABLE(score integer, match_id uuid, note text)
LANGUAGE sql STABLE AS $$
  WITH me AS (
    SELECT
      botwa_norm_nama(p_nama)                                AS n,
      botwa_norm_jalan(p_alamat->>'jalan', p_alamat)         AS j,
      lower(trim(coalesce(p_alamat->>'kelurahan', '')))      AS kel,
      lower(trim(coalesce(p_alamat->>'kecamatan', '')))      AS kec,
      lower(trim(coalesce(p_alamat->>'kabupaten', '')))      AS kab,
      trim(coalesce(p_alamat->>'kodepos', ''))               AS kp,
      (SELECT lower(trim(advertiser)) FROM products WHERE id = p_product_id) AS adv,
      coalesce(p_created_at, now())                          AS t
  ),
  cand AS (
    SELECT o.id, o.customer_nama, o.created_at, o.no_resi,
      ( CASE WHEN me.kel <> '' AND me.kec <> '' AND me.kab <> ''
              AND lower(trim(coalesce(o.alamat->>'kelurahan', ''))) = me.kel
              AND lower(trim(coalesce(o.alamat->>'kecamatan', ''))) = me.kec
              AND lower(trim(coalesce(o.alamat->>'kabupaten', ''))) = me.kab
             THEN 40 ELSE 0 END
      + CASE WHEN length(me.j) >= 5
              AND similarity(me.j, botwa_norm_jalan(o.alamat->>'jalan', o.alamat)) > 0.8
             THEN 20 ELSE 0 END
      + CASE WHEN me.n <> ''
              AND similarity(me.n, botwa_norm_nama(o.customer_nama)) > 0.7
             THEN 20 ELSE 0 END
      + CASE WHEN p_product_id IS NOT NULL AND o.product_id = p_product_id THEN 10 ELSE 0 END
      + CASE WHEN me.kp <> '' AND trim(coalesce(o.alamat->>'kodepos', '')) = me.kp THEN 5 ELSE 0 END
      + CASE WHEN coalesce(me.adv, '') <> '' AND lower(trim(p.advertiser)) = me.adv THEN 5 ELSE 0 END
      ) AS s
    FROM me, orders_new o
    LEFT JOIN products p ON p.id = o.product_id
    WHERE o.user_id = p_user_id
      AND o.id IS DISTINCT FROM p_id
      AND coalesce(o.status, '') NOT IN ('cancelled', 'batal')
      AND o.created_at <  me.t
      AND o.created_at >= me.t - interval '7 days'
  )
  SELECT s, id,
    CASE WHEN s >= 60 THEN
      'Kemungkinan dobel dengan order ' || coalesce(nullif(customer_nama, ''), '-') || ', '
      || to_char(created_at AT TIME ZONE 'Asia/Jakarta', 'FMDD') || ' '
      || (ARRAY['Jan','Feb','Mar','Apr','Mei','Jun','Jul','Agu','Sep','Okt','Nov','Des'])
           [extract(month FROM created_at AT TIME ZONE 'Asia/Jakarta')::int]
      || CASE WHEN coalesce(no_resi, '') <> '' THEN ', resi ' || no_resi ELSE '' END
    END
  FROM cand
  WHERE s > 0
  ORDER BY s DESC, created_at DESC
  LIMIT 1
$$;

-- Trigger: isi dup_* tiap order masuk (semua jalur insert: bot COD, ACC transfer,
-- closing manual) dan tiap alamat/nama/produk diubah.
CREATE OR REPLACE FUNCTION botwa_dup_trigger() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE r record;
BEGIN
  SELECT * INTO r FROM botwa_dup_calc(NEW.id, NEW.user_id, NEW.created_at,
                                      NEW.customer_nama, NEW.product_id, NEW.alamat);
  NEW.dup_score       := coalesce(r.score, 0);
  NEW.dup_of_order_id := CASE WHEN coalesce(r.score, 0) >= 60 THEN r.match_id END;
  NEW.dup_note        := r.note;
  RETURN NEW;
EXCEPTION WHEN others THEN
  -- Jangan pernah gagalkan insert order gara-gara skor duplikat
  RAISE WARNING 'botwa_dup_trigger: %', SQLERRM;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_orders_new_dup ON orders_new;
CREATE TRIGGER trg_orders_new_dup
  BEFORE INSERT OR UPDATE OF alamat, customer_nama, product_id ON orders_new
  FOR EACH ROW EXECUTE FUNCTION botwa_dup_trigger();

-- Cek ulang beberapa order sekaligus (dipanggil api/tracking.js saat preview &
-- kirim ke Mengantar, supaya order pembanding yang sudah di-cancel tidak dihitung lagi).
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
                                   o.customer_nama, o.product_id, o.alamat) d ON true
  LEFT JOIN orders_new m ON m.id = d.match_id
  WHERE o.id = ANY(p_order_ids)
$$;

REVOKE ALL ON FUNCTION botwa_dup_check(uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION botwa_dup_check(uuid[]) TO service_role;

-- Isi skor untuk order 7 hari terakhir yang belum punya resi
UPDATE orders_new o
SET dup_score       = coalesce(d.score, 0),
    dup_of_order_id = CASE WHEN coalesce(d.score, 0) >= 60 THEN d.match_id END,
    dup_note        = d.note
FROM orders_new src
LEFT JOIN LATERAL botwa_dup_calc(src.id, src.user_id, src.created_at,
                                 src.customer_nama, src.product_id, src.alamat) d ON true
WHERE o.id = src.id
  AND src.created_at >= now() - interval '7 days'
  AND coalesce(src.status, '') NOT IN ('cancelled', 'batal');
