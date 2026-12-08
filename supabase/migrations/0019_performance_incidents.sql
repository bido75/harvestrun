-- Pass 3 of the compliance upgrade: reputation monitoring and P1-P4 incident response.
--   * worker_reliability_events: no-shows, late pickups and worker cancellations, the facts the 90-day metrics read
--   * worker_profiles: 90-day metrics and a review flag (a flag costs Trusted Worker status, never Tier 2)
--   * safety_incidents: new kinds, P1-P4 severity with a response deadline, a subject, and a litigation hold
--   * incident_evidence_snapshots: point-in-time, hashed, append-only copies of the related records
--   * compliance_settings.auto_suspend_severe_reports: severe reports suspend the subject pending review

-- ---------------------------------------------------------------------------
-- Reliability events
-- ---------------------------------------------------------------------------
create table if not exists worker_reliability_events (
  id          bigint generated always as identity primary key,
  worker_id   uuid not null references users(id),
  kind        text not null check (kind in ('no_show', 'late', 'cancellation')),
  order_id    uuid references orders(id),
  shift_id    uuid references farm_shifts(id),
  note        text,
  created_at  timestamptz not null default now()
);
create index if not exists worker_reliability_events_worker_idx on worker_reliability_events (worker_id, created_at desc);
alter table worker_reliability_events enable row level security;
grant select on worker_reliability_events to harvestrun_api;
create policy reliability_read on worker_reliability_events for select using (worker_id = app.uid() or app.is_admin());

-- The last 90 days of released claims become events, so the metrics start from real history.
insert into worker_reliability_events (worker_id, kind, order_id, note, created_at)
select (e.data->>'previous_driver')::uuid,
       case e.type when 'pickup_late_redispatched' then 'late' else 'no_show' end,
       e.order_id, e.type, e.created_at
  from order_events e
 where e.type in ('claim_expired_redispatched', 'pickup_late_redispatched') and e.data ? 'previous_driver'
   and e.created_at > now() - interval '90 days'
   and exists (select 1 from users u where u.id = (e.data->>'previous_driver')::uuid);
insert into worker_reliability_events (worker_id, kind, order_id, note, created_at)
select e.actor_id, 'cancellation', e.order_id, e.type, e.created_at
  from order_events e
 where e.type = 'driver_released' and e.actor_id is not null and e.created_at > now() - interval '90 days';

-- Shift claims that lapse without a clock-in now leave a no-show behind (same release rule as 0010).
create or replace function app.release_stale_claims() returns integer language plpgsql as $$
declare m integer := 0;
begin
  with released as (
    select s.id, s.worker_id from farm_shifts s
     where s.status = 'claimed' and s.claim_expires_at < now() and s.end_time > now()
       and not exists (select 1 from shift_timecards t where t.shift_id = s.id)
     for update skip locked
  ), upd as (
    update farm_shifts s set worker_id = null, status = 'open', claim_expires_at = null, updated_at = now()
      from released r where s.id = r.id returning r.id, r.worker_id
  )
  insert into worker_reliability_events (worker_id, kind, shift_id, note)
  select worker_id, 'no_show', id, 'shift claim lapsed without a clock-in' from upd where worker_id is not null;
  get diagnostics m = row_count;
  return m;
end $$;

-- ---------------------------------------------------------------------------
-- Worker metrics and review flag
-- ---------------------------------------------------------------------------
alter table worker_profiles
  add column if not exists completion_rate        numeric(4,3),
  add column if not exists on_time_arrival_rate   numeric(4,3),
  add column if not exists cancellation_rate      numeric(4,3),
  add column if not exists customer_rating_avg    numeric(3,2),
  add column if not exists farmer_rating_avg      numeric(3,2),
  add column if not exists no_show_count_90d      integer not null default 0,
  add column if not exists metrics_evaluated_at   timestamptz,
  add column if not exists review_flagged_at      timestamptz,
  add column if not exists review_flag_reason     text,
  add column if not exists review_flag_source     text check (review_flag_source in ('performance', 'incident', 'admin'));

-- Compliance-controlled columns change only through admin/service code paths (extends 0017).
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
     or new.lifetime_earnings_cents is distinct from old.lifetime_earnings_cents
     or new.review_flagged_at is distinct from old.review_flagged_at or new.review_flag_reason is distinct from old.review_flag_reason
     or new.no_show_count_90d is distinct from old.no_show_count_90d or new.strike_count is distinct from old.strike_count then
    raise exception 'Only HarvestRun compliance can change verification status' using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;

-- ---------------------------------------------------------------------------
-- Incidents: kinds, P1-P4 severity, subject, litigation hold
-- ---------------------------------------------------------------------------
alter table safety_incidents drop constraint if exists safety_incidents_kind_check;
alter table safety_incidents add constraint safety_incidents_kind_check check (kind in (
  'sos', 'injury', 'harassment', 'vehicle', 'animal', 'weather', 'other',
  'identity_fraud', 'fraud', 'theft', 'threat_violence', 'delivery_tampering', 'safety_violation', 'equipment_violation', 'property_damage'));
alter table safety_incidents
  add column if not exists severity               text check (severity in ('P1', 'P2', 'P3', 'P4')),
  add column if not exists response_due_at        timestamptz,
  add column if not exists subject_user_id        uuid references users(id),
  add column if not exists subject_suspended      boolean not null default false,
  add column if not exists severity_set_by        uuid references users(id),
  add column if not exists litigation_hold        boolean not null default false,
  add column if not exists litigation_hold_at     timestamptz,
  add column if not exists litigation_hold_by     uuid references users(id),
  add column if not exists litigation_hold_reason text;
-- Existing incidents get the default severity for their kind (SOS and injuries are P1) and a hold while unresolved.
update safety_incidents set severity = case kind when 'sos' then 'P1' when 'injury' then 'P1' when 'harassment' then 'P2'
                                                 when 'vehicle' then 'P3' when 'animal' then 'P3' else 'P4' end
 where severity is null;
update safety_incidents set response_due_at = created_at + case severity when 'P1' then interval '0' when 'P2' then interval '1 hour'
                                                                         when 'P3' then interval '4 hours' else interval '24 hours' end
 where response_due_at is null;
update safety_incidents set litigation_hold = true, litigation_hold_at = now(), litigation_hold_reason = 'Open incident at migration'
 where status <> 'resolved' and not litigation_hold;
alter table safety_incidents alter column severity set not null;
create index if not exists safety_incidents_subject_idx on safety_incidents (subject_user_id) where subject_user_id is not null;
create index if not exists safety_incidents_due_idx on safety_incidents (response_due_at) where status <> 'resolved';
-- The subject sees reports about them only through admins; reporters still see their own.
drop policy if exists incidents_read on safety_incidents;
create policy incidents_read on safety_incidents for select using (reporter_id = app.uid() or app.is_admin());

-- ---------------------------------------------------------------------------
-- Evidence snapshots: append-only, hashed
-- ---------------------------------------------------------------------------
create table if not exists incident_evidence_snapshots (
  id           uuid primary key default gen_random_uuid(),
  incident_id  uuid not null references safety_incidents(id),
  part         text not null check (part in ('order', 'shift', 'gps', 'messages', 'photos', 'verification')),
  payload      jsonb not null,
  sha256       text not null,
  captured_by  uuid references users(id),
  captured_at  timestamptz not null default now()
);
create index if not exists incident_evidence_incident_idx on incident_evidence_snapshots (incident_id, captured_at);
alter table incident_evidence_snapshots enable row level security;
grant select on incident_evidence_snapshots to harvestrun_api;
create policy evidence_read on incident_evidence_snapshots for select using (app.is_admin());

create or replace function app.evidence_append_only() returns trigger language plpgsql as $$
begin
  raise exception 'Incident evidence is append-only' using errcode = 'insufficient_privilege';
end $$;
drop trigger if exists incident_evidence_append_only on incident_evidence_snapshots;
create trigger incident_evidence_append_only before update or delete on incident_evidence_snapshots
  for each row execute function app.evidence_append_only();

-- ---------------------------------------------------------------------------
-- Policy switch
-- ---------------------------------------------------------------------------
alter table compliance_settings add column if not exists auto_suspend_severe_reports boolean not null default true;

-- Every new incident gets the default severity for its kind, its response deadline and a litigation hold,
-- whichever code path files it (SOS button, report form, admin).
create or replace function app.incident_defaults() returns trigger language plpgsql as $$
begin
  new.severity := coalesce(new.severity, case new.kind
    when 'sos' then 'P1' when 'injury' then 'P1' when 'threat_violence' then 'P1'
    when 'vehicle' then 'P3' when 'animal' then 'P3' when 'property_damage' then 'P3'
    when 'weather' then 'P4' when 'other' then 'P4' else 'P2' end);
  new.response_due_at := coalesce(new.response_due_at, new.created_at + case new.severity when 'P1' then interval '0' when 'P2' then interval '1 hour'
                                                                                          when 'P3' then interval '4 hours' else interval '24 hours' end);
  if not new.litigation_hold then
    new.litigation_hold := true; new.litigation_hold_at := now(); new.litigation_hold_reason := coalesce(new.litigation_hold_reason, 'Automatic on incident creation');
  end if;
  return new;
end $$;
drop trigger if exists safety_incidents_defaults on safety_incidents;
create trigger safety_incidents_defaults before insert on safety_incidents for each row execute function app.incident_defaults();
