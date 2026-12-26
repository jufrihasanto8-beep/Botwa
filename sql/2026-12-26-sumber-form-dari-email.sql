-- Benerin label chat yang sebenarnya lead form (email form udah nyambung, is_form_lead = true)
-- tapi kolom sumber masih 'inbound' karena customer chat duluan sebelum email kebaca.
-- Cek dulu jumlahnya:
--   select count(*) from conversations where sumber = 'inbound' and state->>'is_form_lead' = 'true';
update conversations
set sumber = 'form'
where sumber = 'inbound'
  and state->>'is_form_lead' = 'true';
