-- 1) Progressive background checks: an Approved Worker (Tier 2) can take standard deliveries before the check is
--    done. Policy-covered gig kinds need a clear check only once the worker has completed
--    compliance_settings.background_check_after_gigs gigs. High-risk kinds (livestock hauls, equipment) still need
--    it from the first gig. Mirrors src/domain/worker-gates.ts (backgroundCheckRequired / tierGateReason).
-- 2) Backup phone verification (OTP fallback): how a phone was verified, and an audit trail of every attempt.

-- ---------------------------------------------------------------------------
-- 1. Progressive background checks
-- ---------------------------------------------------------------------------
alter table compliance_settings
  add column if not exists background_check_after_gigs integer not null default 10
    check (background_check_after_gigs between 0 and 1000);

create or replace function app.background_check_required(p_kind text, p_completed_gigs integer) returns boolean language sql stable as $$
  select case
    when not app.background_check_required(p_kind) then false
    when p_kind in ('livestock_haul', 'equipment') then true
    else coalesce(p_completed_gigs, 0) >= coalesce((select background_check_after_gigs from compliance_settings where id), 10)
  end
$$;

create or replace function app.worker_tier_block_reason(p_worker uuid, p_kind text, p_states text[] default '{}')
returns text language plpgsql stable as $$
declare
  w worker_profiles%rowtype;
  u users%rowtype;
  missing text;
  grace boolean;
  after_gigs integer;
begin
  select * into w from worker_profiles where user_id = p_worker;
  if not found then return 'Finish gig worker onboarding first'; end if;
  select * into u from users where id = p_worker;
  if u.is_suspended then return 'Your account is suspended pending a compliance review'; end if;
  if w.contractor_agreement_at is null then return 'Accept the independent contractor agreement first'; end if;
  select string_agg(o.title, ', ' order by o.title) into missing
    from app.outstanding_legal_docs(p_worker, 'gig_worker', array_append(coalesce(p_states, '{}'::text[]), u.state_code::text), true) o;
  if missing is not null then return 'Accept the updated agreements first: ' || missing; end if;
  -- Legacy grace keeps the old rules (background clear for every paid gig) instead of Tier 2, never fewer checks.
  grace := not w.tier2_active_worker and coalesce(w.tier_grace_until >= current_date, false);
  if not w.tier2_active_worker and not grace then
    return 'Approved Worker (Tier 2) needed: ' || coalesce(w.tier2_missing[1], 'finish onboarding');
  end if;
  if (grace or app.background_check_required(p_kind, w.completed_gigs)) and w.background_status <> 'clear' then
    after_gigs := coalesce((select background_check_after_gigs from compliance_settings where id), 10);
    if grace or p_kind in ('livestock_haul', 'equipment') or after_gigs <= 0 then
      return 'Your background check is not clear yet';
    end if;
    return format('You have completed %s gigs. Finish your background check to keep taking these gigs (needed after %s)', w.completed_gigs, after_gigs);
  end if;
  if p_kind in ('delivery', 'hybrid_pick_deliver', 'livestock_haul') then
    if w.driving_suspended_at is not null then
      return 'Driving gigs are paused: ' || coalesce(w.driving_suspended_reason, 'update your auto insurance or driver''s licence');
    end if;
    if not grace and (w.license_status <> 'approved' or w.insurance_status <> 'approved'
       or coalesce(w.license_expires_at, current_date) < current_date or coalesce(w.insurance_expires_at, current_date) < current_date) then
      return 'Delivery gigs need an approved driver''s licence and auto insurance';
    end if;
  end if;
  if p_kind = 'equipment' then
    if not w.equipment_operator_approved then return 'Equipment gigs need equipment operator approval'; end if;
    if not w.tier3_trusted_worker then return 'Equipment gigs need the Trusted Worker (Tier 3) badge'; end if;
  end if;
  return null;
end $$;

-- ---------------------------------------------------------------------------
-- 2. Backup phone verification
-- ---------------------------------------------------------------------------
-- users.phone already holds the E.164 number and users.phone_verified_at the verification time; no duplicate
-- phone_e164 column. phone_verified is derived so it can never disagree with phone_verified_at.
alter table users
  add column if not exists phone_verified_via text
    check (phone_verified_via in ('sms_code', 'otp_fallback')),
  add column if not exists phone_verified boolean generated always as (phone_verified_at is not null) stored;
update users set phone_verified_via = 'sms_code' where phone_verified_at is not null and phone_verified_via is null;

create table if not exists otp_verification_events (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid references users(id) on delete set null,   -- null for unauthenticated recovery of an unknown number
  phone_e164  text not null check (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  purpose     text not null check (purpose in ('onboarding', 'phone_change', 'recovery', 'mfa_fallback')),
  provider    text not null,                                    -- twilio_verify | firebase_phone | primary_sms
  channel     text,                                             -- sms | call
  status      text not null check (status in ('started', 'verified', 'rejected', 'rate_limited', 'provider_error')),
  reason      text,
  ip_address  inet,
  user_agent  text,
  created_at  timestamptz not null default now()
);
create index if not exists otp_events_phone_idx on otp_verification_events (phone_e164, created_at desc);
create index if not exists otp_events_user_idx on otp_verification_events (user_id, created_at desc) where user_id is not null;
create index if not exists otp_events_ip_idx on otp_verification_events (ip_address, created_at desc);
alter table otp_verification_events enable row level security;
grant select on otp_verification_events to harvestrun_api;
create policy otp_events_read on otp_verification_events for select using (user_id = app.uid() or app.is_admin());
