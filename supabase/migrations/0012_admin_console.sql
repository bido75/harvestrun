-- Module 7: Admin, Trust & Safety and Compliance console.
--   * admin sub-roles (RBAC) and step-up re-authentication on sessions
--   * append-only, hash-chained admin_audit_logs
--   * granular farm capabilities (produce / meat / labor shifts), resubmission requests, WPS attestation docs
--   * worker auto insurance + driver's licence tracking, driving lockout, FCRA adverse-action workflow
--   * compliance reminders (30/14/3 days) and payout holds
-- Existing names stay: user_role 'admin' is still the gate into the console; the sub-role says what an
-- admin may do inside it.

-- ---------------------------------------------------------------------------
-- RBAC: admin sub-roles
-- ---------------------------------------------------------------------------
create table admin_roles (
  user_id    uuid not null references users(id) on delete cascade,
  sub_role   text not null check (sub_role in ('super_admin', 'compliance_officer', 'dispatch_ops', 'support_agent')),
  granted_by uuid references users(id),
  granted_at timestamptz not null default now(),
  primary key (user_id, sub_role)
);
-- Every existing admin keeps full access.
insert into admin_roles (user_id, sub_role) select user_id, 'super_admin' from user_roles where role = 'admin' on conflict do nothing;

-- Step-up: sensitive admin actions need a fresh password / one-time-code check on this session.
alter table sessions add column step_up_at timestamptz;

-- ---------------------------------------------------------------------------
-- Append-only, tamper-evident audit log for every admin (and automated compliance) action
-- ---------------------------------------------------------------------------
create table admin_audit_logs (
  id             bigint generated always as identity primary key,
  admin_id       uuid references users(id),          -- null = automated (compliance watchdog)
  actor_sub_role text,
  action_type    text not null,
  target_type    text not null,
  target_id      text not null,
  reason_code    text,
  note           text,
  previous_state jsonb,
  new_state      jsonb,
  ip_address     text,
  created_at     timestamptz not null default now(),
  prev_hash      text not null,
  row_hash       text not null
);
create index admin_audit_logs_target_idx on admin_audit_logs (target_type, target_id, id desc);
create index admin_audit_logs_admin_idx on admin_audit_logs (admin_id, id desc);
create index admin_audit_logs_action_idx on admin_audit_logs (action_type, id desc);

-- Each row carries the SHA-256 of the previous row's hash plus its own content, so any edit or
-- deletion made around the triggers (e.g. by a superuser) breaks the chain and shows up in verify.
create or replace function app.admin_audit_row_hash(prev text, r admin_audit_logs) returns text language sql immutable as $$
  select encode(sha256(convert_to(concat_ws('|', prev, r.admin_id::text, r.action_type, r.target_type, r.target_id,
    coalesce(r.reason_code, ''), coalesce(r.note, ''), coalesce(r.previous_state::text, ''), coalesce(r.new_state::text, ''),
    coalesce(r.ip_address, ''), to_char(r.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')), 'UTF8')), 'hex')
$$;

create or replace function app.admin_audit_chain() returns trigger language plpgsql as $$
declare prev text;
begin
  -- Serialize writers so the chain has no forks.
  perform pg_advisory_xact_lock(4851274);
  select row_hash into prev from admin_audit_logs order by id desc limit 1;
  new.created_at := now();
  new.prev_hash := coalesce(prev, 'genesis');
  new.row_hash := app.admin_audit_row_hash(new.prev_hash, new);
  return new;
end $$;
create trigger admin_audit_logs_chain before insert on admin_audit_logs for each row execute function app.admin_audit_chain();

create or replace function app.admin_audit_immutable() returns trigger language plpgsql as $$
begin
  raise exception 'admin_audit_logs is append-only' using errcode = 'insufficient_privilege';
end $$;
create trigger admin_audit_logs_no_update before update or delete on admin_audit_logs for each row execute function app.admin_audit_immutable();
create trigger admin_audit_logs_no_truncate before truncate on admin_audit_logs for each statement execute function app.admin_audit_immutable();

alter table admin_audit_logs enable row level security;
alter table admin_roles enable row level security;
grant select on admin_audit_logs, admin_roles to harvestrun_api;
create policy admin_audit_read on admin_audit_logs for select using (app.is_admin());
create policy admin_roles_read on admin_roles for select using (user_id = app.uid() or app.is_admin());

-- ---------------------------------------------------------------------------
-- Farms: granular capabilities, suspension, resubmission
-- ---------------------------------------------------------------------------
alter table farms
  add column can_sell_produce      boolean not null default true,
  add column can_sell_meat         boolean not null default true,   -- also needs a verified, unexpired inspection
  add column can_post_labor_shifts boolean not null default true,   -- also needs the WPS attestation
  add column suspended_at          timestamptz,
  add column suspension_reason     text;

alter table farm_compliance_docs drop constraint if exists farm_compliance_docs_doc_type_check;
alter table farm_compliance_docs add constraint farm_compliance_docs_doc_type_check
  check (doc_type in ('usda_grant_of_inspection', 'state_meat_inspection', 'fsma_attestation', 'wps_attestation', 'liability_insurance', 'cold_storage', 'other'));
alter table farm_compliance_docs
  add column reason_code           text,
  add column resubmission_requested boolean not null default false;
create index farm_compliance_docs_expiry_idx on farm_compliance_docs (expires_at) where status = 'approved' and expires_at is not null;

-- Meat needs both a verified inspection and the capability switch.
create or replace function app.farm_meat_verified(p_farm uuid) returns boolean language sql stable as $$
  select exists (select 1 from farms f where f.id = p_farm
                 and f.can_sell_meat and f.suspended_at is null
                 and coalesce(trim(f.usda_inspection_number), '') <> ''
                 and f.inspection_verified_at is not null)
     and not exists (select 1 from farm_compliance_docs d
                      where d.farm_id = p_farm and d.status = 'approved'
                        and d.doc_type in ('usda_grant_of_inspection', 'state_meat_inspection')
                        and d.expires_at is not null and d.expires_at < current_date
                        and not exists (select 1 from farm_compliance_docs d2
                                         where d2.farm_id = p_farm and d2.status = 'approved'
                                           and d2.doc_type in ('usda_grant_of_inspection', 'state_meat_inspection')
                                           and (d2.expires_at is null or d2.expires_at >= current_date)))
$$;

create or replace function app.guard_meat_listing() returns trigger language plpgsql as $$
declare f farms%rowtype;
begin
  if new.is_available and new.archived_at is null then
    if new.category = 'meat' and not app.farm_meat_verified(new.farm_id) then
      raise exception 'Meat can only be listed once the farm''s USDA or state inspection is verified' using errcode = 'check_violation';
    end if;
    if new.category <> 'meat' then
      select * into f from farms where id = new.farm_id;
      if not f.can_sell_produce or f.suspended_at is not null then
        raise exception 'This farm is not cleared to sell produce, eggs or dairy right now' using errcode = 'check_violation';
      end if;
    end if;
  end if;
  new.updated_at := now();
  return new;
end $$;

create or replace function app.guard_order_item() returns trigger language plpgsql as $$
declare
  i inventory_items%rowtype;
  f farms%rowtype;
  o_farm uuid;
begin
  select * into i from inventory_items where id = new.item_id;
  select farm_id into o_farm from orders where id = new.order_id;
  if i.farm_id <> o_farm then
    raise exception 'All items in an order must come from the order''s farm' using errcode = 'check_violation';
  end if;
  if i.category = 'meat' and not app.farm_meat_verified(i.farm_id) then
    raise exception 'This farm cannot sell meat until its inspection is verified' using errcode = 'check_violation';
  end if;
  if i.category <> 'meat' then
    select * into f from farms where id = i.farm_id;
    if not f.can_sell_produce or f.suspended_at is not null then
      raise exception 'This farm is not cleared to sell produce, eggs or dairy right now' using errcode = 'check_violation';
    end if;
  end if;
  return new;
end $$;

-- ---------------------------------------------------------------------------
-- Gig workers: auto insurance, driver's licence, driving lockout, FCRA adverse action
-- ---------------------------------------------------------------------------
alter table worker_profiles
  add column insurance_policy_number text,
  add column insurance_expires_at    date,
  add column insurance_upload_id     uuid references uploads(id),
  add column insurance_status        review_status not null default 'none',
  add column license_upload_id       uuid references uploads(id),
  add column license_expires_at      date,
  add column license_status          review_status not null default 'none',
  add column driving_suspended_at    timestamptz,
  add column driving_suspended_reason text,
  add column fcra_stage              text not null default 'none'
    check (fcra_stage in ('none', 'assessment', 'pre_adverse_sent', 'adverse_sent', 'cleared', 'cancelled')),
  add column fcra_assessment         jsonb,
  add column fcra_adverse_action_id  text,
  add column fcra_pre_adverse_at     timestamptz,
  add column fcra_post_notice_at     timestamptz,
  add column fcra_adverse_at         timestamptz;
create index worker_profiles_insurance_exp_idx on worker_profiles (insurance_expires_at) where insurance_expires_at is not null;
create index worker_profiles_license_exp_idx on worker_profiles (license_expires_at) where license_expires_at is not null;

-- Delivery gigs stop when driving is locked out (expired insurance or licence). Farm shifts are unaffected.
create or replace function app.worker_block_reason(p_worker uuid, p_cold boolean, p_weight numeric, p_mode fulfillment_mode)
returns text language plpgsql stable as $$
declare w worker_profiles%rowtype;
begin
  select * into w from worker_profiles where user_id = p_worker;
  if not found then return 'Finish gig worker onboarding first'; end if;
  if w.contractor_agreement_at is null then return 'Accept the independent contractor agreement first'; end if;
  if w.background_status <> 'clear' then return 'Your background check is not clear yet'; end if;
  if w.driving_suspended_at is not null then
    return 'Driving gigs are paused: ' || coalesce(w.driving_suspended_reason, 'update your auto insurance or driver''s licence');
  end if;
  if w.next_selfie_required then return 'Take a quick selfie check before claiming more gigs'; end if;
  if not w.is_online then return 'Go online to claim gigs'; end if;
  if p_cold and not w.has_insulated_cooler then return 'Cold-chain order: a verified insulated cooler is required'; end if;
  if p_weight > 40 and (w.vehicle_type = 'sedan' or not w.vehicle_verified) then
    return 'Bulk order (over 40 lbs): a VIN-verified SUV, pickup truck or van is required';
  end if;
  if p_mode = 'hybrid_pick_deliver' and not w.farm_labor_approved then return 'Pick & Deliver gigs need Farm Labor approval'; end if;
  return null;
end $$;

-- Defence in depth: compliance-controlled columns change only through admin (service) code paths.
-- (One function per table: plpgsql cannot reference a column the row type does not have.)
create or replace function app.guard_farm_compliance_columns() returns trigger language plpgsql as $$
begin
  if current_user <> 'harvestrun_api' or app.is_admin() then return new; end if;
  if new.can_sell_produce is distinct from old.can_sell_produce or new.can_sell_meat is distinct from old.can_sell_meat
     or new.can_post_labor_shifts is distinct from old.can_post_labor_shifts or new.suspended_at is distinct from old.suspended_at
     or new.payout_commission_rate is distinct from old.payout_commission_rate then
    raise exception 'Only HarvestRun compliance can change farm capabilities' using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;
create or replace function app.guard_worker_compliance_columns() returns trigger language plpgsql as $$
begin
  if current_user <> 'harvestrun_api' or app.is_admin() then return new; end if;
  if new.driving_suspended_at is distinct from old.driving_suspended_at or new.insurance_status is distinct from old.insurance_status
     or new.license_status is distinct from old.license_status or new.fcra_stage is distinct from old.fcra_stage
     or new.has_insulated_cooler is distinct from old.has_insulated_cooler or new.farm_labor_approved is distinct from old.farm_labor_approved
     or new.background_status is distinct from old.background_status then
    raise exception 'Only HarvestRun compliance can change verification status' using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;
create trigger farms_compliance_guard before update on farms for each row execute function app.guard_farm_compliance_columns();
create trigger worker_profiles_compliance_guard before update on worker_profiles for each row execute function app.guard_worker_compliance_columns();

-- ---------------------------------------------------------------------------
-- Geofence override: dispatch can record a clock-in/out despite rural GPS drift, with a reason
-- ---------------------------------------------------------------------------
alter table shift_timecards
  add column geofence_override_by     uuid references users(id),
  add column geofence_override_reason text;

create or replace function app.guard_timecard() returns trigger language plpgsql as $$
declare farm_loc geography;
begin
  select f.location into farm_loc from farm_shifts s join farms f on f.id = s.farm_id where s.id = new.shift_id;
  if tg_op = 'INSERT' then
    new.clock_in_distance_m := round(st_distance(farm_loc, new.clock_in_location)::numeric, 1);
    if new.clock_in_distance_m > 200 and new.geofence_override_by is null then
      raise exception 'Clock-in must be within 200 m of the farm (you are % m away)', new.clock_in_distance_m using errcode = 'check_violation';
    end if;
  end if;
  if tg_op = 'UPDATE' and new.clock_out_location is not null and old.clock_out_location is null then
    new.clock_out_distance_m := round(st_distance(farm_loc, new.clock_out_location)::numeric, 1);
    if new.clock_out_distance_m > 200 and new.geofence_override_by is null then
      raise exception 'Clock-out must be within 200 m of the farm (you are % m away)', new.clock_out_distance_m using errcode = 'check_violation';
    end if;
  end if;
  return new;
end $$;

-- ---------------------------------------------------------------------------
-- Payout holds (disputes) and compliance reminders
-- ---------------------------------------------------------------------------
alter table payout_ledger drop constraint if exists payout_ledger_status_check;
alter table payout_ledger add constraint payout_ledger_status_check check (status in ('pending', 'held', 'settled', 'failed', 'reversed'));
alter table payout_ledger
  add column hold_reason text,
  add column held_by     uuid references users(id),
  add column held_at     timestamptz;

-- One reminder per item, threshold and expiry date: re-running the cron never double-sends, and a
-- renewed document (new expiry date) starts a fresh cycle.
create table compliance_reminders (
  id           bigint generated always as identity primary key,
  subject_type text not null check (subject_type in ('farm_compliance_doc', 'worker_insurance', 'worker_license', 'worker_cooler')),
  subject_id   text not null,
  user_id      uuid not null references users(id),
  expires_on   date not null,
  threshold_days integer not null check (threshold_days in (30, 14, 3)),
  sent_at      timestamptz not null default now(),
  unique (subject_type, subject_id, expires_on, threshold_days)
);
alter table compliance_reminders enable row level security;
