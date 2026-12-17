-- ═══════════════════════════════════════════════════════════
--  Skor duplikat order v3: lintas user CS satu perusahaan (orders_new)
--  Jalankan sekali di: Supabase Dashboard → SQL Editor (project BotWa),
--  SETELAH sql/2026-12-17-skor-duplikat-v2.sql. Aman dijalankan ulang.
--
--  Kenapa: sampai v2, order cuma dibandingkan dengan order di user CS yang
--  SAMA. Pembeli yang order lewat 2 CS beda (2 nomor WA CS / 2 iklan) tidak
--  pernah ketahuan dobel. Nama produk juga beda-beda per user
--  ("Serumm notelli", "Notelli Serum", "SERUM NOTELLI"), jadi produk_id tidak
--  bisa dipakai untuk membandingkan antar user.
--
--  Perubahan:
--    a. Pembanding = order dari semua user yang ada di perusahaan (companies)
--       yang SAMA dan aktif dengan user order ini. User yang tidak masuk
--       perusahaan mana pun tetap cuma dibandingkan dengan ordernya sendiri.
--       Perusahaan lain (mis. Idola Group) tidak pernah ikut dibandingkan.
--    b. Produk dianggap sama kalau product_id sama, ATAU SKU sama
--       (products.sku). Kalau SKU kosong, pakai nama produk yang
--       dinormalkan (huruf kecil, tanpa spasi/tanda, huruf dobel dirapatkan).
--    c. Catatan dobel menyebut nama CS lain kalau order pembandingnya dari
--       user CS lain ("..., lewat CS AMBAR"). botwa_dup_check ikut
--       mengembalikan match_cs untuk popup Kirim ke Mengantar.
--  Aturan skor & jendela 7 hari sama dengan v2.
-- ═══════════════════════════════════════════════════════════

BEGIN;

-- Kunci produk lintas user: SKU kalau ada, kalau tidak nama yang dinormalkan
CREATE OR REPLACE FUNCTION botwa_prod_key(p_sku text, p_nama text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN trim(coalesce(p_sku, '')) <> '' THEN 'sku:' || upper(trim(p_sku))
    WHEN trim(coalesce(p_nama, '')) <> '' THEN
      'nama:' || regexp_replace(
                   regexp_replace(lower(p_nama), '[^a-z0-9]', '', 'g'),
                   '(.)\1+', '\1', 'g')
    ELSE '' END
$$;

-- User yang order-nya saling dibandingkan: user itu sendiri + semua user di
-- perusahaan aktif yang sama.
CREATE OR REPLACE FUNCTION botwa_dup_users(p_user_id uuid) RETURNS SETOF uuid
LANGUAGE sql STABLE AS $$
  SELECT p_user_id
  UNION
  SELECT unnest(c.assigned_user_ids)
  FROM companies c
  WHERE c.aktif IS NOT FALSE
    AND p_user_id = ANY(c.assigned_user_ids)
$$;

-- Pencarian pembanding sekarang per tanggal di beberapa user sekaligus
CREATE INDEX IF NOT EXISTS idx_orders_user_created ON orders_new (user_id, created_at);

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
      (SELECT botwa_prod_key(sku, nama) FROM products WHERE id = p_product_id) AS pk,
      coalesce(p_created_at, now())                          AS t
  ),
  base AS (
    SELECT o.id, o.customer_nama, o.created_at, o.no_resi,
      CASE WHEN o.user_id IS DISTINCT FROM p_user_id THEN nullif(trim(u.name), '') END AS cs_lain,
      o.created_at >= me.t - interval '24 hours'                          AS hari_sama,
      p_product_id IS NOT NULL
        AND (o.product_id = p_product_id
             OR (coalesce(me.pk, '') <> '' AND botwa_prod_key(p.sku, p.nama) = me.pk)) AS prod_sama,
      me.n <> '' AND similarity(me.n, botwa_norm_nama(o.customer_nama)) > 0.7 AS nama_mirip,
      me.kp <> '' AND trim(coalesce(o.alamat->>'kodepos', '')) = me.kp    AS kp_sama,
      (me.kp = '' OR trim(coalesce(o.alamat->>'kodepos', '')) = '')       AS kp_kosong,
      coalesce(me.hp, '') <> '' AND botwa_norm_hp(c.wa_number) = me.hp    AS hp_sama,
      me.kec <> '' AND me.kab <> ''
        AND botwa_norm_wil(o.alamat->>'kecamatan') = me.kec
        AND botwa_norm_wil(o.alamat->>'kabupaten') = me.kab               AS kec_sama,
      (me.kel = '' OR botwa_norm_wil(o.alamat->>'kelurahan') = '')        AS kel_kosong,
      me.kel <> '' AND botwa_norm_wil(o.alamat->>'kelurahan') = me.kel    AS kel_sama,
      o.alamat,
      coalesce(me.adv, '') <> '' AND lower(trim(p.advertiser)) = me.adv   AS adv_sama
    FROM me, orders_new o
    LEFT JOIN products  p ON p.id = o.product_id
    LEFT JOIN customers c ON c.id = o.customer_id
    LEFT JOIN users     u ON u.id = o.user_id
    WHERE o.user_id IN (SELECT x FROM botwa_dup_users(p_user_id) x)
      AND o.id IS DISTINCT FROM p_id
      AND coalesce(o.status, '') NOT IN ('cancelled', 'batal')
      AND o.created_at <  me.t
      AND o.created_at >= me.t - interval '7 days'
  ),
  -- Jalan cuma dihitung kalau ada kecocokan lain (kodepos, kecamatan, nama
  -- atau nomor WA). Tanpa itu skor maksimal 35, di bawah batas label 60, jadi
  -- hasilnya sama, tapi pembanding lintas user (ratusan order) jauh lebih cepat.
  base2 AS (
    SELECT b.*,
      CASE WHEN length(me.j) >= 5 AND (b.kp_sama OR b.kec_sama OR b.nama_mirip OR b.hp_sama)
        -- jalan dua arah: buang nama wilayah kedua order dari kedua teks
        THEN similarity(
               botwa_norm_jalan(me.j, b.alamat),
               botwa_norm_jalan(botwa_norm_jalan(b.alamat->>'jalan', b.alamat), p_alamat))
        ELSE 0 END                                                        AS jalan_sim
    FROM base b, me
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
    FROM base2 b
  ),
  scored AS (
    SELECT id, customer_nama, created_at, no_resi, alasan, cs_lain,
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
      || CASE WHEN cs_lain IS NOT NULL THEN ', lewat CS ' || cs_lain ELSE '' END
      || CASE WHEN alasan IS NOT NULL THEN ' (' || alasan || ')' ELSE '' END
    END
  FROM scored
  WHERE s > 0
  ORDER BY s DESC, created_at DESC
  LIMIT 1
$$;

-- Tambah kolom match_cs → return type berubah, jadi buang dulu
DROP FUNCTION IF EXISTS botwa_dup_check(uuid[]);

CREATE FUNCTION botwa_dup_check(p_order_ids uuid[])
RETURNS TABLE(order_id uuid, score integer, match_id uuid, note text,
              match_nama text, match_created_at timestamptz, match_resi text,
              match_conv_id uuid, conv_id uuid, override_at timestamptz,
              match_cs text)
LANGUAGE sql STABLE AS $$
  SELECT o.id, coalesce(d.score, 0), d.match_id, d.note,
         m.customer_nama, m.created_at, m.no_resi, m.conversation_id,
         o.conversation_id, o.dup_override_at,
         CASE WHEN m.user_id IS DISTINCT FROM o.user_id THEN mu.name END
  FROM orders_new o
  LEFT JOIN LATERAL botwa_dup_calc(o.id, o.user_id, o.created_at,
                                   o.customer_nama, o.product_id, o.alamat,
                                   o.customer_id) d ON true
  LEFT JOIN orders_new m  ON m.id = d.match_id
  LEFT JOIN users      mu ON mu.id = m.user_id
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
