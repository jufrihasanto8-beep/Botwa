#!/bin/sh
# Tes lokal CRM tahap 2 di Postgres kosong (bukan produksi).
# Pakai: PGHOST=/tmp/pgt PGPORT=55432 PGUSER=postgres sh sql/test/run-crm-jadwal.sh
set -e
cd "$(dirname "$0")/../.."
DB=botwa_crm_test
psql -q -c "DROP DATABASE IF EXISTS $DB" -c "CREATE DATABASE $DB"
psql -q -v ON_ERROR_STOP=1 -d $DB -f sql/test/crm-stub-schema.sql
psql -q -v ON_ERROR_STOP=1 -d $DB -f sql/2026-12-30-crm-jadwal-fu.sql
psql -q -v ON_ERROR_STOP=1 -d $DB -f sql/2026-12-30-crm-jadwal-fu.sql   # jalankan ulang: harus aman
psql -q -v ON_ERROR_STOP=1 -d $DB -f sql/test/crm-jadwal-test.sql
psql -q -v ON_ERROR_STOP=1 -d $DB -f sql/2026-12-30-crm-rule-multi-produk.sql
psql -q -v ON_ERROR_STOP=1 -d $DB -f sql/2026-12-30-crm-rule-multi-produk.sql   # jalankan ulang: harus aman
psql -q -v ON_ERROR_STOP=1 -d $DB -f sql/test/crm-rule-multi-test.sql
psql -q -v ON_ERROR_STOP=1 -d $DB -f sql/2026-12-30-crm-pengirim.sql
psql -q -v ON_ERROR_STOP=1 -d $DB -f sql/2026-12-30-crm-pengirim.sql   # jalankan ulang: harus aman
psql -q -v ON_ERROR_STOP=1 -d $DB -f sql/test/crm-pengirim-test.sql
psql -q -v ON_ERROR_STOP=1 -d $DB -f sql/2026-12-30-crm-promo.sql
psql -q -v ON_ERROR_STOP=1 -d $DB -f sql/2026-12-30-crm-promo.sql   # jalankan ulang: harus aman
psql -q -v ON_ERROR_STOP=1 -d $DB -f sql/2026-12-30-crm-promo-hadiah.sql
psql -q -v ON_ERROR_STOP=1 -d $DB -f sql/2026-12-30-crm-promo-hadiah.sql   # jalankan ulang: harus aman
psql -q -v ON_ERROR_STOP=1 -d $DB -f sql/2027-01-02-crm-jam-ikut-sampai.sql
psql -q -v ON_ERROR_STOP=1 -d $DB -f sql/2027-01-02-crm-jam-ikut-sampai.sql   # jalankan ulang: harus aman
psql -q -v ON_ERROR_STOP=1 -d $DB -f sql/test/crm-jam-test.sql
echo "OK tes SQL CRM lulus"
