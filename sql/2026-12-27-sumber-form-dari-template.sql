-- Benerin label chat lead form yang ketandai 'inbound' (7 hari terakhir, CS ADSY saja).
-- Ciri: pesan pertama customer = template form order ADSY
--   "Halo, saya ... ingin order ... / Nama : ... / No. WA : ... / Alamat : ..."
-- dan kiriman token / email form tidak pernah nyambung ke chat ini.
-- Yang di-skip: nomor di template beda dengan nomor WA chat (lead-nya bisa punya
-- percakapan form sendiri, dicek manual biar ga dobel).
-- Idola Group (34189be4..., cebe7614...) tidak disentuh.
--
-- Cek dulu (read only):
--   select count(*) from (<isi CTE target di bawah>) t;

with pesan_pertama as (
  select distinct on (m.conversation_id) m.conversation_id, m.isi
  from conv_messages m
  join conversations c on c.id = m.conversation_id
  where m.role = 'customer'
    and c.sumber = 'inbound'
    and c.created_at > now() - interval '7 days'
    and c.user_id not in ('34189be4-30b2-440c-b3b2-642c5d8979db', 'cebe7614-87dd-406a-a6ca-3319bc64634f')
  order by m.conversation_id, m.created_at
),
target as (
  select c.id
  from conversations c
  join pesan_pertama p on p.conversation_id = c.id
  join customers cu on cu.id = c.customer_id
  where p.isi ~* '^\s*halo,?\s+saya\s.*ingin\s+order'
    and p.isi ~* 'no\.?\s*wa\s*:'
    -- nomor di template (9 digit terakhir) sama dengan nomor WA chat
    and right(regexp_replace(substring(p.isi from '(?i)no\.?\s*wa\s*:\s*([0-9+\s-]+)'), '\D', '', 'g'), 9)
        = right(regexp_replace(cu.wa_number, '\D', '', 'g'), 9)
)
update conversations c
set sumber = 'form',
    state  = coalesce(c.state, '{}'::jsonb) || jsonb_build_object('is_form_lead', true)
from target t
where c.id = t.id
  and c.sumber = 'inbound';
