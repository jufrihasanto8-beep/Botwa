#!/bin/sh
# Tes lokal migration tahan order + blacklist COD di Postgres kosong (bukan produksi).
# Pakai: PGHOST=/tmp/pgt PGPORT=55432 PGUSER=postgres sh sql/test/run-tahan-order.sh
set -e
cd "$(dirname "$0")/../.."
DB=botwa_tahan_test
psql -q -c "DROP DATABASE IF EXISTS $DB" -c "CREATE DATABASE $DB"
psql -q -v ON_ERROR_STOP=1 -d $DB -f sql/test/stub-schema.sql
psql -q -v ON_ERROR_STOP=1 -d $DB -f sql/test/seed-sebelum-migration.sql
psql -q -v ON_ERROR_STOP=1 -d $DB -f sql/2026-12-16-tahan-order-blacklist-cod.sql
psql -q -v ON_ERROR_STOP=1 -d $DB -f sql/2026-12-16-tahan-order-blacklist-cod.sql   # jalankan ulang: harus aman
psql -q -v ON_ERROR_STOP=1 -d $DB -f sql/test/tahan-order-test.sql
echo "OK semua tes SQL lulus"
