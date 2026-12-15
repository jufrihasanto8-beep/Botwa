-- Skema minimal tiruan BotWa untuk tes lokal migration (bukan untuk produksi).
-- Jalankan: sql/test/run-tahan-order.sh
CREATE EXTENSION IF NOT EXISTS pgcrypto;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
END $$;
CREATE TABLE companies (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text, aktif boolean, assigned_user_ids uuid[]);
CREATE TABLE products (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, nama text, sku text);
CREATE TABLE customers (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, wa_number text, nama text);
CREATE TABLE conversations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, customer_id uuid, state jsonb DEFAULT '{}'::jsonb, last_msg_at timestamptz);
CREATE TABLE orders_new (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, customer_id uuid, conversation_id uuid,
  product_id uuid, metode text, status text DEFAULT 'pending', status_tracking text, no_resi text,
  mengantar_status text DEFAULT 'pending', customer_nama text, customer_phone text,
  tracking_events jsonb, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
