-- HarvestRun production schema, part 1: extensions, enums, identity & auth.
-- Runs on Supabase or any Postgres 15+ with PostGIS. Money is integer cents.
create extension if not exists postgis;
create extension if not exists pgcrypto;

create schema if not exists app;

-- Request context. The API sets these per transaction (set_config(..., true)).
create or replace function app.uid() returns uuid language sql stable as $$
  select nullif(current_setting('app.user_id', true), '')::uuid
$$;

create type user_role        as enum ('customer', 'farmer', 'gig_worker', 'admin');
create type pricing_unit     as enum ('each', 'lb', 'oz', 'crate', 'dozen');
create type order_status     as enum ('pending', 'preparing', 'ready_for_pickup', 'in_transit', 'delivered', 'cancelled', 'refunded', 'disputed');
create type fulfillment_mode as enum ('express_delivery', 'scheduled_batch', 'hybrid_pick_deliver');
create type shift_pay_type   as enum ('hourly', 'per_crate');
create type shift_status     as enum ('open', 'claimed', 'in_progress', 'pending_approval', 'completed', 'cancelled');
create type item_category    as enum ('meat', 'produce', 'dairy', 'eggs');
create type vehicle_type     as enum ('sedan', 'suv', 'pickup_truck', 'refrigerated_van');
create type shift_task_type  as enum ('harvest', 'packing', 'livestock_prep', 'hybrid_pick_deliver');
create type review_status    as enum ('none', 'pending', 'approved', 'rejected');
create type auth_purpose     as enum ('login', 'verify_email', 'reset_password', 'verify_phone');

create table users (
  id                     uuid primary key default gen_random_uuid(),
  email                  text not null,
  phone                  text,
  full_name              text not null,
  password_hash          text,
  email_verified_at      timestamptz,
  phone_verified_at      timestamptz,
  stripe_customer_id     text unique,
  stripe_account_id      text unique,
  stripe_charges_enabled boolean not null default false,
  stripe_payouts_enabled boolean not null default false,
  stripe_details_submitted boolean not null default false,
  is_suspended           boolean not null default false,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);
create unique index users_email_key on users (lower(email));

create table user_roles (
  user_id    uuid not null references users(id) on delete cascade,
  role       user_role not null,
  granted_at timestamptz not null default now(),
  primary key (user_id, role)
);

create table sessions (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references users(id) on delete cascade,
  refresh_hash text not null unique,
  user_agent   text,
  ip           text,
  created_at   timestamptz not null default now(),
  last_used_at timestamptz not null default now(),
  expires_at   timestamptz not null,
  revoked_at   timestamptz
);
create index sessions_user_idx on sessions (user_id) where revoked_at is null;

create table auth_codes (
  id          uuid primary key default gen_random_uuid(),
  email       text,
  phone       text,
  purpose     auth_purpose not null,
  code_hash   text not null,
  attempts    integer not null default 0,
  expires_at  timestamptz not null,
  consumed_at timestamptz,
  created_at  timestamptz not null default now(),
  constraint auth_codes_target check (email is not null or phone is not null)
);
create index auth_codes_lookup on auth_codes (lower(email), purpose, created_at desc);

create table customer_profiles (
  user_id                  uuid primary key references users(id) on delete cascade,
  cold_chain_notes         text,
  allergen_notes           text,
  default_payment_method   text,      -- Stripe pm_… (or 'ledger' in ledger mode)
  payment_method_label     text,      -- e.g. "Visa •••• 4242"
  onboarded_at             timestamptz
);

create table customer_addresses (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references users(id) on delete cascade,
  label      text not null default 'Home',
  address    text not null,
  location   geography(point, 4326) not null,
  gate_notes text,
  is_default boolean not null default false,
  created_at timestamptz not null default now()
);
create index customer_addresses_user_idx on customer_addresses (user_id);
create unique index customer_addresses_one_default on customer_addresses (user_id) where is_default;

create table push_tokens (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references users(id) on delete cascade,
  token      text not null unique,
  platform   text not null,
  created_at timestamptz not null default now()
);

create table uploads (
  id         uuid primary key default gen_random_uuid(),
  owner_id   uuid not null references users(id),
  kind       text not null check (kind in ('cooler_verification', 'cooler_pickup', 'delivery_proof', 'compliance_doc', 'other')),
  storage    text not null check (storage in ('local', 's3')),
  object_key text not null unique,
  mime_type  text not null,
  bytes      integer not null check (bytes > 0 and bytes <= 10485760),
  sha256     text not null,
  created_at timestamptz not null default now()
);

create table audit_log (
  id          bigint generated always as identity primary key,
  actor_id    uuid references users(id),
  action      text not null,
  entity_type text not null,
  entity_id   text,
  data        jsonb not null default '{}',
  ip          text,
  created_at  timestamptz not null default now()
);
create index audit_log_entity_idx on audit_log (entity_type, entity_id);

create table idempotency_keys (
  user_id         uuid not null references users(id) on delete cascade,
  key             text not null,
  route           text not null,
  request_hash    text not null,
  response_status integer,
  response_body   jsonb,
  created_at      timestamptz not null default now(),
  primary key (user_id, key)
);

create table webhook_events (
  id           text primary key,     -- Stripe event id
  type         text not null,
  payload      jsonb not null,
  received_at  timestamptz not null default now(),
  processed_at timestamptz,
  attempts     integer not null default 0,
  last_error   text
);

create table notifications (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references users(id) on delete cascade,
  kind        text not null,
  title       text not null,
  body        text not null,
  data        jsonb not null default '{}',
  sms_status  text,        -- null | sent | failed | skipped
  push_status text,
  read_at     timestamptz,
  created_at  timestamptz not null default now()
);
create index notifications_user_idx on notifications (user_id, created_at desc);
