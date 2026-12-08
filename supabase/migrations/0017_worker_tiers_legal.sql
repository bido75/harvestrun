-- 3-tier worker verification, legal agreement tracking, data-retention records and the background-check policy.
--
-- Tier flags are computed by the server (src/domain/worker-gates.ts, evaluateTiers) and cached here so the
-- claim guards below can enforce them atomically. The existing compliance columns stay the source of truth:
--   W-9 submitted        -> users.w9_status            payout account   -> users.stripe_payouts_enabled (ledger mode: always)
--   driver's licence     -> license_status / expiry    auto insurance   -> insurance_status / expiry
--   farm safety training -> farm_labor_approved        contractor agmt  -> contractor_agreement_at (+ worker_ica acceptance)
--   completed gigs       -> completed_gigs             customer rating  -> rating
-- Background checks are required per gig kind by compliance_settings.background_check_policy, never per tier.

-- ---------------------------------------------------------------------------
-- People and farms: identity basics, home/farm state, account suspension details
-- ---------------------------------------------------------------------------
alter table users
  add column if not exists date_of_birth     date check (date_of_birth > date '1900-01-01'),
  add column if not exists state_code        varchar(2) check (state_code ~ '^[A-Z]{2}$'),
  add column if not exists suspended_at      timestamptz,
  add column if not exists suspension_reason text;
update users set suspended_at = updated_at where is_suspended and suspended_at is null;

alter table farms add column if not exists state_code varchar(2) check (state_code ~ '^[A-Z]{2}$');
update farms set state_code = substring(address from ',\s*([A-Z]{2})(?:\s+\d{5}(?:-\d{4})?)?\s*(?:,|$)') where state_code is null;

-- ---------------------------------------------------------------------------
-- Worker tiers, government ID, GPS permission, equipment operator approval
-- ---------------------------------------------------------------------------
alter table worker_profiles
  add column if not exists tier1_identity_verified     boolean not null default false,
  add column if not exists tier1_verified_at           timestamptz,
  add column if not exists tier2_active_worker         boolean not null default false,
  add column if not exists tier2_verified_at           timestamptz,
  add column if not exists tier3_trusted_worker        boolean not null default false,
  add column if not exists tier3_verified_at           timestamptz,
  add column if not exists tier2_missing               text[] not null default '{}',
  add column if not exists tier_evaluated_at           timestamptz,
  add column if not exists lifetime_earnings_cents     bigint not null default 0,
  add column if not exists gps_permission_granted      boolean not null default false,
  add column if not exists gps_permission_at           timestamptz,
  -- Government ID for workers without a driver's licence (farm-only). A licence approved in the gear queue also counts.
  add column if not exists identity_status             review_status not null default 'none',
  add column if not exists identity_upload_id          uuid references uploads(id),
  add column if not exists identity_doc_type           text check (identity_doc_type in ('state_id', 'passport', 'drivers_license', 'other')),
  add column if not exists equipment_status            review_status not null default 'none',
  add column if not exists equipment_operator_approved boolean not null default false,
  add column if not exists equipment_experience        text,
  -- Workers already approved under the old rules keep those rules (background clear for every gig) until this
  -- date while they finish Tier 1/2, so turning tiers on does not take anyone's work away overnight.
  add column if not exists tier_grace_until            date;
update worker_profiles set tier_grace_until = current_date + 30
 where tier_grace_until is null and contractor_agreement_at is not null and background_status = 'clear';
create index if not exists worker_profiles_tier2_idx on worker_profiles (user_id) where tier2_active_worker;

-- Equipment shifts (tractors, forklifts, skid steers) need an approved operator with the Trusted Worker badge.
alter table farm_shifts add column if not exists requires_equipment boolean not null default false;

-- Compliance-controlled columns change only through admin/service code paths (extends 0012).
create or replace function app.guard_worker_compliance_columns() returns trigger language plpgsql as $$
begin
  if current_user <> 'harvestrun_api' or app.is_admin() then return new; end if;
  if new.driving_suspended_at is distinct from old.driving_suspended_at or new.insurance_status is distinct from old.insurance_status
     or new.license_status is distinct from old.license_status or new.fcra_stage is distinct from old.fcra_stage
     or new.has_insulated_cooler is distinct from old.has_insulated_cooler or new.farm_labor_approved is distinct from old.farm_labor_approved
     or new.background_status is distinct from old.background_status
     or new.tier1_identity_verified is distinct from old.tier1_identity_verified or new.tier2_active_worker is distinct from old.tier2_active_worker
     or new.tier3_trusted_worker is distinct from old.tier3_trusted_worker or new.tier2_missing is distinct from old.tier2_missing
     or new.identity_status is distinct from old.identity_status or new.equipment_status is distinct from old.equipment_status
     or new.equipment_operator_approved is distinct from old.equipment_operator_approved
     or new.tier_grace_until is distinct from old.tier_grace_until
     or new.lifetime_earnings_cents is distinct from old.lifetime_earnings_cents then
    raise exception 'Only HarvestRun compliance can change verification status' using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;

-- ---------------------------------------------------------------------------
-- Platform policy: which gig kinds need a clear background check
-- ---------------------------------------------------------------------------
create table if not exists compliance_settings (
  id                        boolean primary key default true check (id),
  background_check_policy   text not null default 'home_delivery_and_high_risk'
    check (background_check_policy in ('all_paid_gigs', 'home_delivery_and_high_risk', 'high_risk_only')),
  updated_by                uuid references users(id),
  updated_at                timestamptz not null default now()
);
insert into compliance_settings default values on conflict do nothing;
alter table compliance_settings enable row level security;
grant select on compliance_settings to harvestrun_api;
create policy compliance_settings_read on compliance_settings for select using (true);

-- p_kind: delivery | hybrid_pick_deliver | livestock_haul | farm_shift | equipment
create or replace function app.background_check_required(p_kind text) returns boolean language sql stable as $$
  select case coalesce((select background_check_policy from compliance_settings where id), 'home_delivery_and_high_risk')
    when 'all_paid_gigs' then true
    when 'high_risk_only' then p_kind in ('livestock_haul', 'equipment')
    else p_kind <> 'farm_shift'
  end
$$;

-- ---------------------------------------------------------------------------
-- Legal documents, versioned acceptances, retention records
-- ---------------------------------------------------------------------------
create table if not exists legal_documents (
  id            uuid primary key default gen_random_uuid(),
  doc_key       text not null check (doc_key ~ '^[a-z0-9_]+$'),
  state_code    varchar(2) check (state_code ~ '^[A-Z]{2}$'),
  version       text not null,
  title         text not null,
  body_markdown text not null,
  applies_to    text[] not null default '{gig_worker,farmer,customer}',
  is_active     boolean not null default true,
  -- Drafts are shown and can be accepted, but only enforced versions block onboarding and gig claims.
  enforced      boolean not null default false,
  published_at  timestamptz not null default now(),
  created_by    uuid references users(id),
  unique (doc_key, version),
  constraint legal_documents_addendum_state check ((doc_key like 'state_addendum_%') = (state_code is not null))
);
create index if not exists legal_documents_latest_idx on legal_documents (doc_key, published_at desc) where is_active;
alter table legal_documents enable row level security;
grant select on legal_documents to harvestrun_api;
create policy legal_documents_read on legal_documents for select using (true);

-- Never cascaded: acceptance evidence outlives the account (10-year legal retention).
create table if not exists user_legal_acceptances (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references users(id),
  document_id uuid not null references legal_documents(id),
  doc_key     text not null,
  version     text not null,
  state_code  varchar(2),
  role        text check (role in ('customer', 'farmer', 'gig_worker')),
  accepted_at timestamptz not null default now(),
  ip_address  inet,
  user_agent  text,
  unique (user_id, doc_key, version)
);
create index if not exists user_legal_acceptances_user_idx on user_legal_acceptances (user_id, accepted_at desc);
alter table user_legal_acceptances enable row level security;
grant select on user_legal_acceptances to harvestrun_api;
create policy legal_acceptances_self on user_legal_acceptances for select using (user_id = app.uid() or app.is_admin());

create table if not exists data_retention_records (
  id              uuid primary key default gen_random_uuid(),
  entity_type     text not null check (entity_type in ('identity', 'financial_tax', 'gig_telemetry', 'messages', 'incident', 'legal_insurance')),
  entity_id       uuid not null,
  retention_class text not null check (retention_class in ('7_years', '3_years', '10_years_plus')),
  retain_until    timestamptz not null,
  litigation_hold boolean not null default false,
  hold_reason     text,
  hold_set_by     uuid references users(id),
  hold_set_at     timestamptz,
  created_at      timestamptz not null default now(),
  unique (entity_type, entity_id),
  constraint retention_hold_reason check (not litigation_hold or hold_reason is not null)
);
create index if not exists data_retention_due_idx on data_retention_records (retain_until) where not litigation_hold;
alter table data_retention_records enable row level security;
create policy retention_admin on data_retention_records for select using (app.is_admin());

-- Latest active version of each document a role must accept for the given states (home state + gig state).
-- Addenda apply per distinct state; the default state terms apply where a state has no addendum or none is known.
create or replace function app.required_legal_docs(p_role text, p_states text[])
returns setof legal_documents language sql stable as $$
  with st as (select distinct upper(s) as s from unnest(coalesce(p_states, '{}'::text[])) s where s is not null),
  latest as (
    select distinct on (d.doc_key) d.* from legal_documents d
     where d.is_active and d.published_at <= now() and p_role = any(d.applies_to)
     order by d.doc_key, d.published_at desc)
  select l.* from latest l
   where (l.state_code is null and l.doc_key <> 'state_terms_default')
      or l.state_code in (select s from st)
      or (l.doc_key = 'state_terms_default'
          and (not exists (select 1 from st)
               or exists (select 1 from st where not exists (select 1 from latest a where a.state_code = st.s))))
$$;

create or replace function app.outstanding_legal_docs(p_user uuid, p_role text, p_states text[], p_enforced_only boolean default true)
returns table (document_id uuid, doc_key text, version text, title text) language sql stable as $$
  select d.id, d.doc_key, d.version, d.title from app.required_legal_docs(p_role, p_states) d
   where (not p_enforced_only or d.enforced)
     and not exists (select 1 from user_legal_acceptances a where a.user_id = p_user and a.doc_key = d.doc_key and a.version = d.version)
   order by d.doc_key
$$;

-- ---------------------------------------------------------------------------
-- The compliance claim gate (mirrors tierGateReason in src/domain/worker-gates.ts)
-- ---------------------------------------------------------------------------
create or replace function app.worker_tier_block_reason(p_worker uuid, p_kind text, p_states text[] default '{}')
returns text language plpgsql stable as $$
declare
  w worker_profiles%rowtype;
  u users%rowtype;
  missing text;
  grace boolean;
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
  if (grace or app.background_check_required(p_kind)) and w.background_status <> 'clear' then return 'Your background check is not clear yet'; end if;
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

-- Deliveries: the tier gate replaces the old "agreement + background clear" lines; gear checks are unchanged.
create or replace function app.worker_block_reason(p_worker uuid, p_cold boolean, p_weight numeric, p_mode fulfillment_mode, p_farm uuid, p_livestock boolean)
returns text language plpgsql stable as $$
declare
  w worker_profiles%rowtype;
  reason text;
begin
  select * into w from worker_profiles where user_id = p_worker;
  if not found then return 'Finish gig worker onboarding first'; end if;
  reason := app.worker_tier_block_reason(p_worker,
    case when coalesce(p_livestock, false) then 'livestock_haul' when p_mode = 'hybrid_pick_deliver' then 'hybrid_pick_deliver' else 'delivery' end,
    array[(select state_code::text from farms where id = p_farm)]);
  if reason is not null then return reason; end if;
  if w.next_selfie_required then return 'Take a quick selfie check before claiming more gigs'; end if;
  if not w.is_online then return 'Go online to claim gigs'; end if;
  if p_cold and not w.has_insulated_cooler then return 'Cold-chain order: a verified insulated cooler is required'; end if;
  if p_weight > 40 and (w.vehicle_type = 'sedan' or not w.vehicle_verified) then
    return 'Bulk order (over 40 lbs): a VIN-verified SUV, pickup truck or van is required';
  end if;
  if p_mode = 'hybrid_pick_deliver' and not w.farm_labor_approved then return 'Pick & Deliver gigs need Farm Labor approval'; end if;
  return null;
end $$;

create or replace function app.worker_block_reason(p_worker uuid, p_cold boolean, p_weight numeric, p_mode fulfillment_mode)
returns text language sql stable as $$
  select app.worker_block_reason(p_worker, p_cold, p_weight, p_mode, null::uuid, false)
$$;

-- The order guard (0008) checks the 4-argument form; this adds the farm's state addendum and the livestock kind.
create or replace function app.guard_order_claim_compliance() returns trigger language plpgsql as $$
declare reason text;
begin
  reason := app.worker_tier_block_reason(new.driver_id,
    case when coalesce(new.requires_livestock_hauler, false) then 'livestock_haul' when new.mode = 'hybrid_pick_deliver' then 'hybrid_pick_deliver' else 'delivery' end,
    array[(select state_code::text from farms where id = new.farm_id)]);
  if reason is not null then raise exception '%', reason using errcode = 'check_violation'; end if;
  return new;
end $$;
drop trigger if exists orders_compliance_claim on orders;
create trigger orders_compliance_claim before update of driver_id on orders
  for each row when (new.driver_id is not null and new.driver_id is distinct from old.driver_id)
  execute function app.guard_order_claim_compliance();

-- Farm shifts: Tier 2 instead of a blanket background check (the policy decides per kind); equipment shifts need Tier 3.
create or replace function app.claim_shift(p_shift uuid, p_worker uuid) returns farm_shifts language plpgsql as $$
declare
  w worker_profiles%rowtype;
  s farm_shifts%rowtype;
  reason text;
begin
  select * into w from worker_profiles where user_id = p_worker;
  if not found then
    raise exception 'Finish gig worker onboarding first' using errcode = 'check_violation';
  end if;
  select * into s from farm_shifts where id = p_shift;
  if found then
    reason := app.worker_tier_block_reason(p_worker,
      case when s.requires_equipment then 'equipment' when s.task_type = 'hybrid_pick_deliver' then 'hybrid_pick_deliver' else 'farm_shift' end,
      array[(select state_code::text from farms where id = s.farm_id)]);
    if reason is not null then raise exception '%', reason using errcode = 'check_violation'; end if;
  end if;
  if not w.farm_labor_approved then
    raise exception 'Farm shifts need Farm Labor approval' using errcode = 'check_violation';
  end if;
  update farm_shifts
     set worker_id = p_worker, status = 'claimed', updated_at = now(),
         claim_expires_at = greatest(start_time, now()) + interval '20 minutes'
   where id = p_shift and status = 'open' and worker_id is null and end_time > now()
     and (not requires_cooler_vehicle or w.has_insulated_cooler)
  returning * into s;
  if not found then
    raise exception 'This shift was just claimed, has ended, or needs a verified cooler vehicle' using errcode = 'lock_not_available';
  end if;
  return s;
end $$;

grant execute on all functions in schema app to harvestrun_api;
