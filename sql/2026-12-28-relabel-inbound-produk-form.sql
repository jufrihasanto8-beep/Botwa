-- Benerin label chat 7 hari terakhir: chat 'inbound' di produk yang sumber_lead = 'form'
-- jadi 'form' (+ state.is_form_lead = true). CS ADSY saja.
-- Idola Group (34189be4..., cebe7614...) tidak disentuh.
-- Jalankan SETELAH 2026-12-28-sumber-lead-produk.sql.
--
-- Cek dulu (read only), jumlah per CS:
--   select u.name, count(*)
--   from conversations c
--   join products p on p.id = c.product_id
--   join users u on u.id = c.user_id
--   where c.sumber = 'inbound'
--     and p.sumber_lead = 'form'
--     and c.created_at > now() - interval '7 days'
--     and c.user_id not in ('34189be4-30b2-440c-b3b2-642c5d8979db', 'cebe7614-87dd-406a-a6ca-3319bc64634f')
--   group by 1 order by 2 desc;

update conversations c
set sumber = 'form',
    state  = coalesce(c.state, '{}'::jsonb) || jsonb_build_object('is_form_lead', true)
from products p
where p.id = c.product_id
  and p.sumber_lead = 'form'
  and c.sumber = 'inbound'
  and c.created_at > now() - interval '7 days'
  and c.user_id not in ('34189be4-30b2-440c-b3b2-642c5d8979db', 'cebe7614-87dd-406a-a6ca-3319bc64634f');
