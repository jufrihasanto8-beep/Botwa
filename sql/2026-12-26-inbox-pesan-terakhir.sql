-- Inbox dashboard: pesan terakhir semua percakapan dalam SATU request.
--
-- Sebelumnya dashboard.html (renderInbox) nembak 1 request
--   GET conv_messages?conversation_id=eq.X&order=created_at.desc&limit=1
-- per percakapan, semuanya barengan, diulang tiap 30 detik per tab.
-- 26 Des 2026: ~60-78 ribu request/jam dari 2 browser -> PostgREST 522/503.
--
-- Fungsi ini balikin pesan terakhir untuk daftar conversation_id sekaligus.
-- Dashboard manggil lewat POST /rest/v1/rpc/botwa_last_messages
-- dengan body {"conv_ids": [...]}, dipecah per 500 id.
--
-- Jalankan SEBELUM atau BARENGAN merge PR-nya. Kalau fungsi ini belum ada,
-- dashboard tetap jalan pakai cara lama, tapi dibatasi 4 request sekaligus
-- (lebih pelan, nggak bikin banjir).

-- Index biar "pesan terakhir per percakapan" cukup baca 1 baris index.
-- conv_messages ~100 ribu baris, bikin index-nya cuma sebentar.
CREATE INDEX IF NOT EXISTS idx_conv_messages_conv_created
  ON public.conv_messages (conversation_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.botwa_last_messages(conv_ids uuid[])
RETURNS TABLE (conversation_id uuid, isi text, role text, created_at timestamptz)
LANGUAGE sql
STABLE
-- SECURITY INVOKER (default): fungsi baca conv_messages dengan hak pemanggil,
-- jadi aksesnya sama persis dengan GET /rest/v1/conv_messages yang dipakai
-- dashboard sekarang, nggak lebih luas.
SET search_path = public
AS $$
  SELECT m.conversation_id, m.isi, m.role, m.created_at
  FROM unnest(conv_ids) AS c(id)
  CROSS JOIN LATERAL (
    SELECT cm.conversation_id, cm.isi, cm.role, cm.created_at
    FROM public.conv_messages cm
    WHERE cm.conversation_id = c.id
    ORDER BY cm.created_at DESC
    LIMIT 1
  ) m;
$$;

-- Dashboard jalan di browser pakai anon key (sama seperti query conv_messages
-- yang lama), jadi anon perlu EXECUTE. Beda dengan botwa_dup_check /
-- cari_wilayah_teks yang cuma dipanggil dari server (service_role).
REVOKE ALL ON FUNCTION public.botwa_last_messages(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.botwa_last_messages(uuid[]) TO anon, authenticated, service_role;

-- Biar PostgREST langsung kenal fungsi baru (tanpa nunggu reload).
NOTIFY pgrst, 'reload schema';
