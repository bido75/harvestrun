-- MASTER_SPEC gap list (slices 1-4): columns and tables the spec names that the first build did not
-- have, plus the rules that use them. Existing names are kept where they already mean the same thing
-- (user_roles = users.roles, background_status = bg_check_status, location_pings = driver_telemetry,
-- shift 'pending_approval'/'completed' = spec 'submitted'/'approved').

-- ---------------------------------------------------------------------------
-- Identity: active role, W-9 certification, device ids for selfie re-checks
-- ---------------------------------------------------------------------------
alter table users
  add column active_role          user_role,
  add column w9_status            text not null default 'not_started' check (w9_status in ('not_started', 'submitted', 'verified')),
  add column w9_legal_name        text,
  add column w9_tax_classification text check (w9_tax_classification in ('individual', 'sole_proprietor', 'llc', 'c_corp', 's_corp', 'partnership', 'other')),
  add column w9_tin_last4         text check (w9_tin_last4 ~ '^[0-9]{4}$'),   -- full TIN is collected by Stripe Connect, never stored here
  add column w9_signed_at         timestamptz;

create or replace view app.user_role_arrays as
  select u.id as user_id, coalesce(array_agg(r.role order by r.role) filter (where r.role is not null), '{}') as roles
    from users u left join user_roles r on r.user_id = u.id group by u.id;

alter table sessions add column device_id text;

alter table customer_addresses
  add column gate_code      text,
  add column drop_off_notes text;

-- ---------------------------------------------------------------------------
-- Farms: onboarding status, insurance + expiring compliance documents
-- ---------------------------------------------------------------------------
alter table farms
  add column onboarding_status text not null default 'pending_docs'
    check (onboarding_status in ('pending_docs', 'under_review', 'approved', 'rejected')),
  add column onboarding_note   text,
  add column fsma_compliant boolean generated always as (fsma_attested_at is not null) stored,
  add column wps_attested   boolean generated always as (wps_attested_at is not null) stored;
update farms set onboarding_status = 'approved' where fsma_attested_at is not null or inspection_verified_at is not null;

alter table farm_compliance_docs drop constraint if exists farm_compliance_docs_doc_type_check;
alter table farm_compliance_docs add constraint farm_compliance_docs_doc_type_check
  check (doc_type in ('usda_grant_of_inspection', 'state_meat_inspection', 'fsma_attestation', 'liability_insurance', 'cold_storage', 'other'));
alter table farm_compliance_docs add column expires_at date;

alter table uploads drop constraint if exists uploads_kind_check;
alter table uploads add constraint uploads_kind_check
  check (kind in ('cooler_verification', 'cooler_pickup', 'delivery_proof', 'compliance_doc', 'selfie', 'chat_image', 'substitution', 'other'));

-- An inspection certificate past its expiry date no longer verifies meat.
create or replace function app.farm_meat_verified(p_farm uuid) returns boolean language sql stable as $$
  select exists (select 1 from farms f where f.id = p_farm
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

-- ---------------------------------------------------------------------------
-- Gig workers: VIN, Checkr, selfie re-verification, strikes, emergency contact
-- ---------------------------------------------------------------------------
alter table worker_profiles drop constraint if exists worker_profiles_background_status_check;
alter table worker_profiles add constraint worker_profiles_background_status_check
  check (background_status in ('not_started', 'invitation_sent', 'pending', 'clear', 'consider', 'suspended'));
alter table worker_profiles
  add column bg_check_status         text generated always as (background_status) stored,
  add column vin                     text check (vin ~ '^[A-HJ-NPR-Z0-9]{17}$'),
  add column vehicle_make            text,
  add column vehicle_model           text,
  add column vehicle_year            integer,
  add column vehicle_body_class      text,
  add column vehicle_verified        boolean not null default false,
  add column vehicle_verify_note     text,
  add column checkr_candidate_id     text unique,
  add column checkr_invitation_id    text,
  add column checkr_invitation_url   text,
  add column checkr_report_id        text,
  add column checkr_result           text,
  add column checkr_adjudication     text check (checkr_adjudication in ('engaged', 'pre_adverse_action', 'post_adverse_action')),
  add column background_updated_at   timestamptz,
  add column last_selfie_verified_at timestamptz,
  add column next_selfie_required    boolean not null default false,
  add column completed_gigs          integer not null default 0,
  add column strike_count            integer not null default 0 check (strike_count >= 0),
  add column emergency_contact_name  text,
  add column emergency_contact_phone text;

-- ---------------------------------------------------------------------------
-- Orders: tax, batching, watchdog bookkeeping, substitutions, cancellation fees
-- ---------------------------------------------------------------------------
create table batch_routes (
  id                         uuid primary key default gen_random_uuid(),
  driver_id                  uuid references users(id),
  status                     text not null default 'forming' check (status in ('forming', 'assigned', 'in_progress', 'completed', 'cancelled')),
  optimized_stops            jsonb not null default '[]',
  order_ids                  uuid[] not null default '{}',
  total_miles                numeric(7,1) not null default 0,
  total_minutes              integer not null default 0,
  max_cold_chain_transit_min integer,
  total_payout_cents         integer not null default 0,
  total_weight_lbs           numeric(8,1) not null default 0,
  vehicle_required           vehicle_type not null default 'sedan',
  needs_cooler               boolean not null default false,
  scheduled_window_start     timestamptz,
  scheduled_window_end       timestamptz,
  created_at                 timestamptz not null default now(),
  assigned_at                timestamptz,
  completed_at               timestamptz
);
create index batch_routes_open_idx on batch_routes (status) where status in ('forming', 'assigned', 'in_progress');

alter table orders
  add column batch_route_id         uuid references batch_routes(id),
  add column tax_cents              integer not null default 0 check (tax_cents >= 0),
  add column tax_source             text not null default 'none' check (tax_source in ('none', 'stripe_tax')),
  add column assigned_at            timestamptz,
  add column prep_started_at        timestamptz,
  add column prep_alerted_at        timestamptz,
  add column eta_alert_sent_at      timestamptz,
  add column route_eta_at           timestamptz,
  add column dispatch_priority      integer not null default 0,
  add column redispatch_count       integer not null default 0,
  add column cancellation_fee_cents integer not null default 0 check (cancellation_fee_cents >= 0);
create index orders_batch_idx on orders (batch_route_id) where batch_route_id is not null;

-- spec name for the order's road distance
create or replace view app.order_road_miles as select id, distance_miles as road_miles from orders;

alter table order_items
  add column substitution_status      text not null default 'none' check (substitution_status in ('none', 'proposed', 'approved', 'rejected_refunded')),
  add column substitution_kind        text check (substitution_kind in ('swap', 'adjust', 'remove')),
  add column substituted_item_id      uuid references inventory_items(id),
  add column substitution_note        text,
  add column proposed_quantity        integer check (proposed_quantity > 0),
  add column proposed_weight_lbs      numeric(7,2) check (proposed_weight_lbs > 0),
  add column proposed_unit_price_cents integer,
  add column proposed_line_total_cents integer check (proposed_line_total_cents >= 0),
  add column substitution_proposed_by uuid references users(id),
  add column substitution_expires_at  timestamptz,
  add column substitution_decided_at  timestamptz,
  add column original_line_total_cents integer;
create index order_items_substitution_idx on order_items (substitution_expires_at) where substitution_status = 'proposed';

alter table farm_shifts add column escalated_at timestamptz;

-- Telemetry: speed/heading on the existing GPS history, exposed under the spec's name.
alter table location_pings
  add column speed_mph numeric(5,1) check (speed_mph >= 0 and speed_mph < 200),
  add column heading   numeric(5,1) check (heading >= 0 and heading < 360);
create or replace view app.driver_telemetry as
  select id, worker_id, order_id, location, speed_mph, heading, created_at as recorded_at from location_pings;

-- Two-way ratings with tags; drivers can rate the farm and the customer.
alter table reviews drop constraint if exists reviews_target_type_check;
alter table reviews add constraint reviews_target_type_check check (target_type in ('farm', 'worker', 'customer'));
alter table reviews add column tags text[] not null default '{}';

alter table disputes add column evidence_upload_ids uuid[] not null default '{}';

alter table webhook_events add column provider text not null default 'stripe' check (provider in ('stripe', 'checkr', 'twilio'));

-- ---------------------------------------------------------------------------
-- Trust & safety tables
-- ---------------------------------------------------------------------------
create table masked_threads (
  id                uuid primary key default gen_random_uuid(),
  order_id          uuid unique references orders(id) on delete cascade,
  shift_id          uuid unique references farm_shifts(id) on delete cascade,
  participants      uuid[] not null,
  proxy_session_sid text,          -- Twilio Conversations SID when configured
  status            text not null default 'open' check (status in ('open', 'closed')),
  closes_at         timestamptz,
  closed_at         timestamptz,
  created_at        timestamptz not null default now(),
  constraint thread_subject check ((order_id is null) <> (shift_id is null))
);

create table masked_messages (
  id         uuid primary key default gen_random_uuid(),
  thread_id  uuid not null references masked_threads(id) on delete cascade,
  sender_id  uuid not null references users(id),
  body       text check (char_length(body) <= 2000),
  upload_id  uuid references uploads(id),
  created_at timestamptz not null default now(),
  constraint message_has_content check (coalesce(trim(body), '') <> '' or upload_id is not null)
);
create index masked_messages_thread_idx on masked_messages (thread_id, created_at);

create table selfie_checks (
  id          uuid primary key default gen_random_uuid(),
  worker_id   uuid not null references users(id) on delete cascade,
  upload_id   uuid not null references uploads(id),
  reason      text not null check (reason in ('gig_count', 'new_device', 'manual', 'initial')),
  status      text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  reviewed_by uuid references users(id),
  reviewed_at timestamptz,
  note        text,
  created_at  timestamptz not null default now()
);
create index selfie_checks_pending_idx on selfie_checks (created_at) where status = 'pending';

create table safety_incidents (
  id                        uuid primary key default gen_random_uuid(),
  reporter_id               uuid not null references users(id),
  kind                      text not null check (kind in ('sos', 'injury', 'harassment', 'vehicle', 'animal', 'weather', 'other')),
  order_id                  uuid references orders(id),
  shift_id                  uuid references farm_shifts(id),
  location                  geography(point, 4326),
  location_accuracy_m       numeric(7,1),
  farm_address              text,
  notes                     text,
  status                    text not null default 'open' check (status in ('open', 'acknowledged', 'resolved')),
  emergency_contact_notified text,  -- sent | skipped | failed
  acknowledged_by           uuid references users(id),
  acknowledged_at           timestamptz,
  resolved_by               uuid references users(id),
  resolved_at               timestamptz,
  resolution_note           text,
  created_at                timestamptz not null default now()
);
create index safety_incidents_open_idx on safety_incidents (created_at) where status <> 'resolved';

-- ---------------------------------------------------------------------------
-- Rules updated for the new status and checks
-- ---------------------------------------------------------------------------
create or replace function app.worker_block_reason(p_worker uuid, p_cold boolean, p_weight numeric, p_mode fulfillment_mode)
returns text language plpgsql stable as $$
declare w worker_profiles%rowtype;
begin
  select * into w from worker_profiles where user_id = p_worker;
  if not found then return 'Finish gig worker onboarding first'; end if;
  if w.contractor_agreement_at is null then return 'Accept the independent contractor agreement first'; end if;
  if w.background_status <> 'clear' then return 'Your background check is not clear yet'; end if;
  if w.next_selfie_required then return 'Take a quick selfie check before claiming more gigs'; end if;
  if not w.is_online then return 'Go online to claim gigs'; end if;
  if p_cold and not w.has_insulated_cooler then return 'Cold-chain order: a verified insulated cooler is required'; end if;
  if p_weight > 40 and (w.vehicle_type = 'sedan' or not w.vehicle_verified) then
    return 'Bulk order (over 40 lbs): a VIN-verified SUV, pickup truck or van is required';
  end if;
  if p_mode = 'hybrid_pick_deliver' and not w.farm_labor_approved then return 'Pick & Deliver gigs need Farm Labor approval'; end if;
  return null;
end $$;

create or replace function app.guard_order_update() returns trigger language plpgsql as $$
declare reason text;
begin
  if new.status is distinct from old.status then
    if not (
      (old.status = 'pending'              and new.status in ('preparing', 'substitution_pending', 'ready_for_pickup', 'cancelled')) or
      (old.status = 'preparing'            and new.status in ('substitution_pending', 'ready_for_pickup', 'cancelled')) or
      (old.status = 'substitution_pending' and new.status in ('preparing', 'cancelled')) or
      (old.status = 'ready_for_pickup'     and new.status in ('in_transit', 'cancelled')) or
      (old.status = 'in_transit'           and new.status = 'delivered') or
      (old.status = 'delivered'            and new.status in ('refunded', 'disputed')) or
      (old.status = 'disputed'             and new.status in ('refunded', 'delivered')) or
      (old.status = 'cancelled'            and new.status = 'refunded')
    ) then
      raise exception 'Invalid order transition % -> %', old.status, new.status using errcode = 'check_violation';
    end if;
    if new.status = 'ready_for_pickup' and (new.pickup_qr_token is null or new.captured_amount_cents is null) then
      raise exception 'Capture payment and issue a pickup code before dispatch' using errcode = 'check_violation';
    end if;
    if new.status = 'ready_for_pickup' and exists (select 1 from order_items where order_id = new.id and substitution_status = 'proposed') then
      raise exception 'Wait for the customer to answer the substitution first' using errcode = 'check_violation';
    end if;
    if new.status = 'in_transit' then
      if new.driver_id is null then raise exception 'No driver assigned' using errcode = 'check_violation'; end if;
      if new.requires_cold_chain and (new.pickup_temperature_f is null or new.pickup_temperature_f > 40) then
        raise exception 'Cold-chain pickup requires a cooler temperature at or below 40F' using errcode = 'check_violation';
      end if;
      if new.requires_cold_chain and new.cooler_photo_upload_id is null then
        raise exception 'Cold-chain pickup requires a cooler photo' using errcode = 'check_violation';
      end if;
    end if;
    if new.status = 'delivered' and new.delivery_photo_upload_id is null then
      raise exception 'Delivery requires a drop-off photo' using errcode = 'check_violation';
    end if;
  end if;

  if new.driver_id is not null and new.driver_id is distinct from old.driver_id then
    reason := app.worker_block_reason(new.driver_id, new.requires_cold_chain, new.total_estimated_weight_lbs, new.mode);
    if reason is not null then raise exception '%', reason using errcode = 'check_violation'; end if;
  end if;
  return new;
end $$;

create or replace function app.claim_order(p_order uuid, p_worker uuid, p_lease_minutes integer default 10)
returns orders language plpgsql as $$
declare o orders%rowtype;
begin
  update orders set driver_id = p_worker,
                    claim_expires_at = now() + make_interval(mins => p_lease_minutes),
                    claim_acknowledged_at = null,
                    assigned_at = now()
   where id = p_order and driver_id is null and status in ('pending', 'preparing', 'substitution_pending', 'ready_for_pickup')
  returning * into o;
  if not found then
    raise exception 'This delivery was just claimed by someone else or is no longer available' using errcode = 'lock_not_available';
  end if;
  insert into order_events (order_id, type, actor_id, data) values (p_order, 'claimed', p_worker, jsonb_build_object('lease_until', o.claim_expires_at));
  return o;
end $$;

create or replace function app.release_stale_claims() returns integer language plpgsql as $$
declare n integer := 0; m integer := 0; r record;
begin
  -- A claim whose worker never started the trip: unassign, strike, boost and re-broadcast.
  for r in select id, driver_id from orders
            where driver_id is not null and claim_acknowledged_at is null and batch_route_id is null
              and claim_expires_at < now() and status in ('pending', 'preparing', 'substitution_pending', 'ready_for_pickup')
            for update skip locked
  loop
    update orders set driver_id = null, claim_expires_at = null, assigned_at = null,
                      dispatch_priority = dispatch_priority + 1, redispatch_count = redispatch_count + 1
     where id = r.id;
    update worker_profiles set strike_count = strike_count + 1 where user_id = r.driver_id;
    insert into order_events (order_id, type, data)
      values (r.id, 'claim_expired_redispatched', jsonb_build_object('previous_driver', r.driver_id, 'reason', 'trip not started before the claim lease ended'));
    n := n + 1;
  end loop;

  update farm_shifts s set worker_id = null, status = 'open', claim_expires_at = null, updated_at = now()
   where s.status = 'claimed' and s.claim_expires_at < now() and s.end_time > now()
     and not exists (select 1 from shift_timecards t where t.shift_id = s.id);
  get diagnostics m = row_count;
  return n + m;
end $$;

-- Selfie gate: every 15 completed gigs the worker must re-verify before going online again.
create or replace function app.count_completed_gig(p_worker uuid) returns void language sql as $$
  update worker_profiles
     set completed_gigs = completed_gigs + 1,
         next_selfie_required = next_selfie_required or ((completed_gigs + 1) % 15 = 0),
         is_online = case when (completed_gigs + 1) % 15 = 0 then false else is_online end
   where user_id = p_worker
$$;

create or replace function app.farms_within_radius(
  p_lat double precision, p_lng double precision, p_radius_miles double precision default 25,
  p_category item_category default null, p_mode fulfillment_mode default null
) returns table (farm_id uuid, distance_miles double precision)
language sql stable as $$
  select f.id,
         round((st_distance(f.location, st_makepoint(p_lng, p_lat)::geography) / 1609.344)::numeric, 1)::double precision
    from farms f
   where f.is_active and f.onboarding_status = 'approved'
     and st_dwithin(f.location, st_makepoint(p_lng, p_lat)::geography, least(p_radius_miles, f.service_radius_miles) * 1609.344)
     and (p_mode is null
          or (p_mode = 'express_delivery' and f.supports_express)
          or (p_mode = 'scheduled_batch' and f.supports_batch)
          or (p_mode = 'hybrid_pick_deliver' and f.supports_hybrid_pick))
     and exists (select 1 from inventory_items i
                  where i.farm_id = f.id and i.is_available and i.archived_at is null and i.stock_quantity > 0
                    and (p_category is null or i.category = p_category)
                    and (i.category <> 'meat' or app.farm_meat_verified(f.id)))
   order by 2
$$;

create or replace function app.emit_change() returns trigger language plpgsql as $$
declare
  audience uuid[];
  bc text := null;
  rec record := new;
begin
  if tg_table_name = 'orders' then
    select array_remove(array[rec.customer_id, rec.driver_id, f.owner_id], null) into audience from farms f where f.id = rec.farm_id;
    if rec.driver_id is null and rec.status in ('pending', 'preparing', 'substitution_pending', 'ready_for_pickup') then bc := 'workers'; end if;
    if tg_op = 'UPDATE' and old.driver_id is not null and old.driver_id is distinct from rec.driver_id then
      audience := audience || old.driver_id; bc := 'workers';
    end if;
  elsif tg_table_name = 'farm_shifts' then
    select array_remove(array[rec.worker_id, f.owner_id], null) into audience from farms f where f.id = rec.farm_id;
    if rec.status = 'open' or (tg_op = 'UPDATE' and old.status = 'open') then bc := 'workers'; end if;
  elsif tg_table_name = 'shift_timecards' then
    select array_remove(array[rec.worker_id, f.owner_id], null) into audience
      from farm_shifts s join farms f on f.id = s.farm_id where s.id = rec.shift_id;
  elsif tg_table_name = 'order_events' then
    select array_remove(array[o.customer_id, o.driver_id, f.owner_id], null) into audience
      from orders o join farms f on f.id = o.farm_id where o.id = rec.order_id;
  elsif tg_table_name = 'masked_messages' then
    select t.participants into audience from masked_threads t where t.id = rec.thread_id;
  elsif tg_table_name = 'batch_routes' then
    audience := array_remove(array[rec.driver_id], null);
    if rec.status = 'forming' then bc := 'workers'; end if;
  else  -- notifications, payout_ledger
    audience := array_remove(array[rec.user_id], null);
  end if;
  perform pg_notify('harvestrun_events', json_build_object(
    't', tg_table_name, 'id', rec.id, 'users', coalesce(audience, '{}'), 'broadcast', bc)::text);
  return null;
end $$;
create trigger masked_messages_emit after insert on masked_messages for each row execute function app.emit_change();
create trigger batch_routes_emit after insert or update on batch_routes for each row execute function app.emit_change();

do $$ begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table masked_messages, batch_routes;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- RLS for the new tables (writes go through the API's service context after authorization)
-- ---------------------------------------------------------------------------
alter table batch_routes     enable row level security;
alter table masked_threads   enable row level security;
alter table masked_messages  enable row level security;
alter table selfie_checks    enable row level security;
alter table safety_incidents enable row level security;

grant select on batch_routes, masked_threads, masked_messages, selfie_checks, safety_incidents to harvestrun_api;
grant insert on masked_messages to harvestrun_api;
grant select on app.user_role_arrays, app.driver_telemetry, app.order_road_miles to harvestrun_api;

create policy batch_routes_read on batch_routes for select using (
  driver_id = app.uid() or app.is_admin() or (status = 'forming' and app.has_role('gig_worker')));
create policy threads_read on masked_threads for select using (app.uid() = any(participants) or app.is_admin());
create policy messages_read on masked_messages for select using (
  exists (select 1 from masked_threads t where t.id = thread_id and (app.uid() = any(t.participants) or app.is_admin())));
create policy messages_write on masked_messages for insert with check (
  sender_id = app.uid() and exists (select 1 from masked_threads t where t.id = thread_id and t.status = 'open' and app.uid() = any(t.participants)));
create policy selfies_read on selfie_checks for select using (worker_id = app.uid() or app.is_admin());
create policy incidents_read on safety_incidents for select using (reporter_id = app.uid() or app.is_admin());

drop policy orders_parties on orders;
create policy orders_parties on orders for select using (
  customer_id = app.uid() or driver_id = app.uid() or app.owns_farm(farm_id) or app.is_admin()
  or (driver_id is null and status in ('pending', 'preparing', 'substitution_pending', 'ready_for_pickup') and app.has_role('gig_worker')));
