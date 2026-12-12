-- Marketing opt-in, opt-out and lead capture (carrier-compliant SMS + email).
--   * marketing_contacts       one row per person (qualified-lead record + current consent per channel)
--   * consent_events           append-only, hash-chained proof of every opt-in, opt-out and HELP request
--   * marketing_suppressions   do-not-contact list keyed by a hash of the phone/email; survives account deletion
--   * marketing_sends          every marketing message attempted (frequency cap + delivery status)
--   * sms_inbound_messages     every inbound text to our number, de-duplicated by Twilio MessageSid
-- Consent is per channel: SMS order/delivery texts, SMS offers and email offers are separate opt-ins.

create type consent_channel as enum ('sms_transactional', 'sms_marketing', 'email_marketing');
create type consent_status  as enum ('opted_in', 'opted_out', 'never');
create type consent_method  as enum ('web_form', 'signup', 'checkout', 'order_delivered', 'profile', 'sms_keyword', 'sms_reply_stop', 'sms_reply_start',
                                     'email_link', 'email_one_click', 'web_unsubscribe', 'provider_complaint', 'provider_bounce', 'admin', 'import');

create table marketing_contacts (
  id                         uuid primary key default gen_random_uuid(),
  user_id                    uuid references users(id) on delete set null,
  first_name                 text check (first_name is null or length(first_name) <= 80),
  last_name                  text check (last_name is null or length(last_name) <= 80),
  email                      text check (email is null or length(email) <= 254),
  phone_e164                 text check (phone_e164 is null or phone_e164 ~ '^\+1[2-9][0-9]{2}[2-9][0-9]{6}$'),
  zip                        text check (zip is null or zip ~ '^[0-9]{5}$'),
  -- null = not checked (no geocoder configured), true/false = inside/outside an active farm's delivery radius.
  in_service_area            boolean,
  interested_as              text[] not null default '{}',
  interests                  text[] not null default '{}',
  source                     text not null check (source ~ '^[a-z_]{2,40}$'),
  utm                        jsonb not null default '{}',
  lead_score                 integer not null default 0 check (lead_score between 0 and 100),
  lead_status                text not null default 'new' check (lead_status in ('new', 'engaged', 'customer', 'waitlist', 'unsubscribed')),
  sms_transactional          consent_status not null default 'never',
  sms_marketing              consent_status not null default 'never',
  email_marketing            consent_status not null default 'never',
  -- STOP turns off every text; START restores marketing only if it was on before the STOP.
  sms_marketing_before_stop  boolean not null default false,
  sms_marketing_opted_in_at  timestamptz,
  sms_opted_out_at           timestamptz,
  email_opted_in_at          timestamptz,
  email_opted_out_at         timestamptz,
  timezone                   text not null default 'America/New_York' check (length(timezone) between 1 and 64),
  last_marketing_sms_at      timestamptz,
  created_at                 timestamptz not null default now(),
  updated_at                 timestamptz not null default now(),
  constraint marketing_contact_reachable check (email is not null or phone_e164 is not null or user_id is not null)
);
create unique index marketing_contacts_email_uq on marketing_contacts (lower(email)) where email is not null;
create unique index marketing_contacts_phone_uq on marketing_contacts (phone_e164) where phone_e164 is not null;
create unique index marketing_contacts_user_uq on marketing_contacts (user_id) where user_id is not null;
create index marketing_contacts_sms_idx on marketing_contacts (sms_marketing, created_at desc);
create index marketing_contacts_email_idx on marketing_contacts (email_marketing, created_at desc);

create table consent_events (
  id                    bigserial primary key,
  contact_id            uuid not null references marketing_contacts(id),
  user_id               uuid,
  channel               consent_channel not null,
  action                text not null check (action in ('opt_in', 'opt_out', 'help', 'confirmation_sent')),
  method                consent_method not null,
  consent_version       text not null,
  -- The exact disclosure the person saw (web) or the exact text they sent / we sent (SMS).
  consent_text          text not null,
  consent_text_sha256   text not null,
  phone_e164            text,
  email                 text,
  page_url              text check (page_url is null or length(page_url) <= 2000),
  ip                    text,
  user_agent            text check (user_agent is null or length(user_agent) <= 500),
  provider_message_sid  text,
  actor_admin_id        uuid references users(id),
  reason                text,
  created_at            timestamptz not null default now(),
  prev_hash             text not null,
  row_hash              text not null
);
create index consent_events_contact_idx on consent_events (contact_id, id desc);
create unique index consent_events_sid_uq on consent_events (provider_message_sid, channel, action) where provider_message_sid is not null;

-- Same tamper-evidence as admin_audit_logs: each row hashes the previous row's hash plus its own content.
create or replace function app.consent_event_row_hash(prev text, r consent_events) returns text language sql immutable as $$
  select encode(sha256(convert_to(concat_ws('|', prev, r.contact_id::text, coalesce(r.user_id::text, ''), r.channel::text, r.action, r.method::text,
    r.consent_version, r.consent_text_sha256, coalesce(r.phone_e164, ''), coalesce(r.email, ''), coalesce(r.page_url, ''), coalesce(r.ip, ''),
    coalesce(r.user_agent, ''), coalesce(r.provider_message_sid, ''), coalesce(r.actor_admin_id::text, ''), coalesce(r.reason, ''),
    to_char(r.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')), 'UTF8')), 'hex')
$$;

create or replace function app.consent_event_chain() returns trigger language plpgsql as $$
declare prev text;
begin
  perform pg_advisory_xact_lock(4851275);
  select row_hash into prev from consent_events order by id desc limit 1;
  new.created_at := now();
  new.consent_text_sha256 := encode(sha256(convert_to(new.consent_text, 'UTF8')), 'hex');
  new.prev_hash := coalesce(prev, 'genesis');
  new.row_hash := app.consent_event_row_hash(new.prev_hash, new);
  return new;
end $$;
create trigger consent_events_chain before insert on consent_events for each row execute function app.consent_event_chain();

create or replace function app.consent_events_immutable() returns trigger language plpgsql as $$
begin
  raise exception 'consent_events is append-only: it is the proof of opt-in and opt-out' using errcode = 'insufficient_privilege';
end $$;
create trigger consent_events_no_update before update or delete on consent_events for each row execute function app.consent_events_immutable();
create trigger consent_events_no_truncate before truncate on consent_events for each statement execute function app.consent_events_immutable();

create table marketing_suppressions (
  value_hash  text not null,
  channel     text not null check (channel in ('sms', 'email')),
  reason      text not null check (reason in ('stop', 'unsubscribe', 'complaint', 'hard_bounce', 'admin', 'account_deleted')),
  created_at  timestamptz not null default now(),
  primary key (value_hash, channel)
);

create table marketing_sends (
  id           uuid primary key default gen_random_uuid(),
  contact_id   uuid not null references marketing_contacts(id),
  channel      text not null check (channel in ('sms', 'email')),
  kind         text not null check (kind in ('confirmation', 'welcome', 'campaign', 'keyword_reply')),
  status       text not null check (status in ('sent', 'skipped', 'failed', 'blocked')),
  blocked_reason text,
  provider_id  text,
  created_at   timestamptz not null default now()
);
create index marketing_sends_contact_idx on marketing_sends (contact_id, created_at desc);

create table sms_inbound_messages (
  message_sid   text primary key,
  from_e164     text not null,
  body          text not null,
  keyword       text,
  received_at   timestamptz not null default now()
);

alter table marketing_contacts enable row level security;
alter table consent_events enable row level security;
alter table marketing_suppressions enable row level security;
alter table marketing_sends enable row level security;
alter table sms_inbound_messages enable row level security;
-- People can read their own marketing record and consent history; every write goes through the server.
grant select on marketing_contacts, consent_events to harvestrun_api;
create policy marketing_contacts_self on marketing_contacts for select using (user_id = app.uid());
create policy consent_events_self on consent_events for select using (user_id = app.uid());

-- Existing users who gave a phone at signup "for delivery texts" keep order texts (recorded as an import).
-- Nobody is opted into marketing by this migration.
with phones as (
  select u.id, u.full_name, u.timezone,
         case when regexp_replace(u.phone, '[^0-9]', '', 'g') ~ '^[2-9][0-9]{2}[2-9][0-9]{6}$' then '+1' || regexp_replace(u.phone, '[^0-9]', '', 'g')
              when regexp_replace(u.phone, '[^0-9]', '', 'g') ~ '^1[2-9][0-9]{2}[2-9][0-9]{6}$' then '+' || regexp_replace(u.phone, '[^0-9]', '', 'g') end as e164
    from users u
    left join user_preferences p on p.user_id = u.id
   where u.phone is not null and u.deleted_at is null and coalesce(p.sms_order_updates, true)
), ins as (
  insert into marketing_contacts (user_id, first_name, phone_e164, source, sms_transactional, timezone)
  select distinct on (e164) id, split_part(full_name, ' ', 1), e164, 'import', 'opted_in', timezone from phones where e164 is not null
  order by e164, id
  on conflict do nothing
  returning id, user_id, phone_e164
)
insert into consent_events (contact_id, user_id, channel, action, method, consent_version, consent_text, consent_text_sha256, phone_e164, prev_hash, row_hash)
select id, user_id, 'sms_transactional', 'opt_in', 'import', 'pre-2026-12-v1',
       'Phone number provided at HarvestRun signup in the field "Mobile (for delivery texts)", before separate SMS consent checkboxes existed.', '', phone_e164, '', ''
  from ins;
