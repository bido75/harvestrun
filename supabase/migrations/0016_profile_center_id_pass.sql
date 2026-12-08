-- Profile & Preferences center and the avatar-activated Digital ID Pass.
--
-- Badge IDs are HR-<role letter>-<number>: HR-C-1001 (member), HR-W-1001 (independent partner) share the
-- person's number; HR-F-1001 is the farm's own number (one farmer can run several farms).
-- The pass QR is a 60-second HMAC token checked by the server; no personal data rides in it.

create sequence if not exists user_badge_seq start 1001;
create sequence if not exists farm_badge_seq start 1001;
-- Farms are created as the signed-in farmer (RLS), so the API role needs the sequences behind the defaults.
grant usage on sequence user_badge_seq, farm_badge_seq to harvestrun_api;

alter table users
  add column if not exists badge_number             integer unique default nextval('user_badge_seq'),
  add column if not exists avatar_upload_id         uuid references uploads(id),
  -- A cleared gig worker's portrait is locked; a new one waits here until an admin approves the live selfie.
  add column if not exists pending_avatar_upload_id uuid references uploads(id),
  add column if not exists timezone                 text not null default 'America/New_York' check (length(timezone) between 1 and 64),
  add column if not exists language                 text not null default 'en' check (language in ('en', 'es')),
  add column if not exists pending_email            text,
  add column if not exists deleted_at               timestamptz;
update users set badge_number = nextval('user_badge_seq') where badge_number is null;
alter table users alter column badge_number set not null;

alter table farms add column if not exists badge_number integer unique default nextval('farm_badge_seq');
update farms set badge_number = nextval('farm_badge_seq') where badge_number is null;
alter table farms alter column badge_number set not null;

alter table uploads drop constraint if exists uploads_kind_check;
alter table uploads add constraint uploads_kind_check
  check (kind in ('cooler_verification', 'cooler_pickup', 'delivery_proof', 'compliance_doc', 'selfie', 'chat_image', 'substitution', 'livestock_photo', 'avatar', 'other'));

alter table selfie_checks drop constraint if exists selfie_checks_reason_check;
alter table selfie_checks add constraint selfie_checks_reason_check
  check (reason in ('gig_count', 'new_device', 'manual', 'initial', 'avatar_change'));

-- One row per user, created on first save. Every column is read by code: notify() (channels, quiet
-- hours), checkout (fulfillment and tip defaults) and the worker gig board (radius, gig types).
create table if not exists user_preferences (
  user_id                   uuid primary key references users(id) on delete cascade,
  push_order_updates        boolean not null default true,
  sms_order_updates         boolean not null default true,
  push_shift_alerts         boolean not null default true,
  sms_shift_alerts          boolean not null default true,
  push_compliance           boolean not null default true,
  sms_compliance            boolean not null default true,
  push_payouts              boolean not null default true,
  sms_payouts               boolean not null default false,
  quiet_hours_start         time,
  quiet_hours_end           time,
  default_fulfillment_mode  fulfillment_mode,
  default_tip_cents         integer check (default_tip_cents is null or default_tip_cents between 0 and 5000),
  max_dispatch_radius_miles integer not null default 25 check (max_dispatch_radius_miles between 5 and 50),
  preferred_gig_types       text not null default 'both' check (preferred_gig_types in ('deliveries', 'farm_shifts', 'both')),
  updated_at                timestamptz not null default now(),
  constraint quiet_hours_pair check ((quiet_hours_start is null) = (quiet_hours_end is null))
);
alter table user_preferences enable row level security;
grant select, insert, update on user_preferences to harvestrun_api;
create policy preferences_self on user_preferences for all using (user_id = app.uid()) with check (user_id = app.uid());

-- Every scan of a pass QR, valid or not. Written by the server (service role) after it checks the token.
create table if not exists digital_id_verifications (
  id               uuid primary key default gen_random_uuid(),
  subject_user_id  uuid references users(id),
  subject_role     user_role,
  subject_farm_id  uuid references farms(id),
  verifier_user_id uuid not null references users(id),
  verified_at      timestamptz not null default now(),
  location         geography(point, 4326),
  result           text not null check (result in ('valid', 'expired', 'invalid', 'inactive')),
  token_nonce      text
);
create index if not exists digital_id_verifications_subject_idx on digital_id_verifications (subject_user_id, verified_at desc);
create index if not exists digital_id_verifications_verifier_idx on digital_id_verifications (verifier_user_id, verified_at desc);
alter table digital_id_verifications enable row level security;
grant select on digital_id_verifications to harvestrun_api;
create policy id_verifications_parties on digital_id_verifications for select
  using (subject_user_id = app.uid() or verifier_user_id = app.uid() or app.is_admin());
