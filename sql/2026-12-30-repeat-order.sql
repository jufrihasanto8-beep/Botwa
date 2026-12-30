-- ═══════════════════════════════════════════════════════════
--  Repeat order (orders_new)
--  Jalankan sekali di project BotWa SEBELUM merge PR repeat order (urutan: file ini dulu,
--  lalu 2026-12-30-tahan-order-blacklist-cod.sql).
--  Aman dijalankan ulang (IF NOT EXISTS / CREATE OR REPLACE).
--
--  Chat yang sudah pernah closing boleh closing lagi kalau order sebelumnya sudah
--  beres (selesai/cancel/retur). Order baru itu diberi label Repeat Order:
--    is_repeat_order    = true
--    repeat_of_order_id = order terkirim terakhir customer ini
--  Penanda closing lama di conversations.state.closed_order_id tetap dipertahankan.
--
--  Skor duplikat: order repeat tidak dianggap dobel dengan order yang dia ulangi
--  (customer yang sama, alamat sama, memang order lagi).
-- ═══════════════════════════════════════════════════════════

ALTER TABLE orders_new
  ADD COLUMN IF NOT EXISTS is_repeat_order    boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS repeat_of_order_id uuid;

CREATE INDEX IF NOT EXISTS orders_new_repeat_idx ON orders_new (user_id) WHERE is_repeat_order;

-- Trigger skor dobel (v3, lintas user CS satu company — sql/2026-12-17-skor-duplikat-v3-lintas-user.sql):
-- sama persis dengan versi yang jalan sekarang, ditambah: repeat order tidak dianggap dobel
-- dengan order yang dia ulangi.
CREATE OR REPLACE FUNCTION botwa_dup_trigger() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE r record;
BEGIN
  SELECT * INTO r FROM botwa_dup_calc(NEW.id, NEW.user_id, NEW.created_at,
                                      NEW.customer_nama, NEW.product_id, NEW.alamat,
                                      NEW.customer_id);
  IF coalesce(NEW.is_repeat_order, false) AND r.match_id IS NOT NULL
     AND r.match_id IS NOT DISTINCT FROM NEW.repeat_of_order_id THEN
    NEW.dup_score       := 0;
    NEW.dup_of_order_id := NULL;
    NEW.dup_note        := NULL;
    RETURN NEW;
  END IF;
  NEW.dup_score       := coalesce(r.score, 0);
  NEW.dup_of_order_id := CASE WHEN coalesce(r.score, 0) >= 60 THEN r.match_id END;
  NEW.dup_note        := r.note;
  RETURN NEW;
EXCEPTION WHEN others THEN
  -- Jangan pernah gagalkan insert order gara-gara skor duplikat
  RAISE WARNING 'botwa_dup_trigger: %', SQLERRM;
  RETURN NEW;
END $$;

-- Cek ulang saat kirim ke Mengantar (api/tracking.js) dan popup dobel (order-detail.html):
-- kolom sama dengan v3 (termasuk match_cs), repeat tidak ditahan karena order yang dia ulangi.
CREATE OR REPLACE FUNCTION botwa_dup_check(p_order_ids uuid[])
RETURNS TABLE(order_id uuid, score integer, match_id uuid, note text,
              match_nama text, match_created_at timestamptz, match_resi text,
              match_conv_id uuid, conv_id uuid, override_at timestamptz, match_cs text)
LANGUAGE sql STABLE AS $$
  SELECT o.id,
         CASE WHEN rep THEN 0 ELSE coalesce(d.score, 0) END,
         CASE WHEN rep THEN NULL ELSE d.match_id END,
         CASE WHEN rep THEN NULL ELSE d.note END,
         m.customer_nama, m.created_at, m.no_resi, m.conversation_id,
         o.conversation_id, o.dup_override_at,
         CASE WHEN m.user_id IS DISTINCT FROM o.user_id THEN mu.name END
  FROM orders_new o
  LEFT JOIN LATERAL botwa_dup_calc(o.id, o.user_id, o.created_at,
                                   o.customer_nama, o.product_id, o.alamat,
                                   o.customer_id) d ON true
  CROSS JOIN LATERAL (SELECT (o.is_repeat_order AND d.match_id IS NOT NULL
                              AND d.match_id = o.repeat_of_order_id) AS rep) x
  LEFT JOIN orders_new m  ON m.id = d.match_id AND NOT x.rep
  LEFT JOIN users      mu ON mu.id = m.user_id
  WHERE o.id = ANY(p_order_ids)
$$;

REVOKE ALL ON FUNCTION botwa_dup_check(uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION botwa_dup_check(uuid[]) TO service_role;
