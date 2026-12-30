-- Skema tiruan minimal untuk tes lokal CRM (bukan produksi).
create table products (id uuid primary key default gen_random_uuid(), user_id uuid, nama text, durasi_konsumsi_hari integer);
create table conversations (id uuid primary key default gen_random_uuid(), user_id uuid, status text);
create table orders_new (id uuid primary key default gen_random_uuid(), user_id uuid, customer_id uuid, conversation_id uuid,
  product_id uuid, qty integer, status text, status_tracking text, sampai boolean default false, sampai_at timestamptz,
  created_at timestamptz default now());
