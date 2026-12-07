-- HarvestRun production schema, part 3: guardrails, dispatch locking, geofencing, search and realtime fan-out.

-- ---------------------------------------------------------------------------
-- Food-safety: meat only from farms with an admin-verified inspection record
-- ---------------------------------------------------------------------------
create or replace function app.farm_meat_verified(p_farm uuid) returns boolean language sql stable as $$
  select exists (select 1 from farms f where f.id = p_farm
                 and coalesce(trim(f.usda_inspection_number), '') <> ''
                 and f.inspection_verified_at is not null)
$$;

create or replace function app.guard_meat_listing() returns trigger language plpgsql as $$
begin
  if new.category = 'meat' and new.is_available and new.archived_at is null and not app.farm_meat_verified(new.farm_id) then
    raise exception 'Meat can only be listed once the farm''s USDA or state inspection is verified'
      using errcode = 'check_violation';
  end if;
  new.updated_at := now();
  return new;
end $$;
create trigger inventory_items_meat_guard before insert or update on inventory_items
  for each row execute function app.guard_meat_listing();

create or replace function app.guard_order_item() returns trigger language plpgsql as $$
declare
  i inventory_items%rowtype;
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
  return new;
end $$;
create trigger order_items_guard before insert on order_items for each row execute function app.guard_order_item();

-- ---------------------------------------------------------------------------
-- Order state machine, cold chain, proof of delivery, claim eligibility
-- ---------------------------------------------------------------------------
create or replace function app.worker_block_reason(p_worker uuid, p_cold boolean, p_weight numeric, p_mode fulfillment_mode)
returns text language plpgsql stable as $$
declare w worker_profiles%rowtype;
begin
  select * into w from worker_profiles where user_id = p_worker;
  if not found then return 'Finish gig worker onboarding first'; end if;
  if w.contractor_agreement_at is null then return 'Accept the independent contractor agreement first'; end if;
  if w.background_status <> 'clear' then return 'Your background check is not clear yet'; end if;
  if not w.is_online then return 'Go online to claim gigs'; end if;
  if p_cold and not w.has_insulated_cooler then return 'Cold-chain order: a verified insulated cooler is required'; end if;
  if p_weight > 40 and w.vehicle_type = 'sedan' then return 'Bulk order (over 40 lbs): an SUV, pickup truck or refrigerated van is required'; end if;
  if p_mode = 'hybrid_pick_deliver' and not w.farm_labor_approved then return 'Pick & Deliver gigs need Farm Labor approval'; end if;
  return null;
end $$;

create or replace function app.guard_order_update() returns trigger language plpgsql as $$
declare reason text;
begin
  if new.status is distinct from old.status then
    if not (
      (old.status = 'pending'          and new.status in ('preparing', 'ready_for_pickup', 'cancelled')) or
      (old.status = 'preparing'        and new.status in ('ready_for_pickup', 'cancelled')) or
      (old.status = 'ready_for_pickup' and new.status in ('in_transit', 'cancelled')) or
      (old.status = 'in_transit'       and new.status = 'delivered') or
      (old.status = 'delivered'        and new.status in ('refunded', 'disputed')) or
      (old.status = 'disputed'         and new.status in ('refunded', 'delivered')) or
      (old.status = 'cancelled'        and new.status = 'refunded')
    ) then
      raise exception 'Invalid order transition % -> %', old.status, new.status using errcode = 'check_violation';
    end if;
    if new.status = 'ready_for_pickup' and (new.pickup_qr_token is null or new.captured_amount_cents is null) then
      raise exception 'Capture payment and issue a pickup code before dispatch' using errcode = 'check_violation';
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
create trigger orders_guard before update on orders for each row execute function app.guard_order_update();

-- ---------------------------------------------------------------------------
-- Atomic claiming with leases. The conditional UPDATE is the lock.
-- ---------------------------------------------------------------------------
create or replace function app.claim_order(p_order uuid, p_worker uuid, p_lease_minutes integer default 10)
returns orders language plpgsql as $$
declare o orders%rowtype;
begin
  update orders set driver_id = p_worker,
                    claim_expires_at = now() + make_interval(mins => p_lease_minutes),
                    claim_acknowledged_at = null
   where id = p_order and driver_id is null and status in ('pending', 'preparing', 'ready_for_pickup')
  returning * into o;
  if not found then
    raise exception 'This delivery was just claimed by someone else or is no longer available' using errcode = 'lock_not_available';
  end if;
  insert into order_events (order_id, type, actor_id, data) values (p_order, 'claimed', p_worker, jsonb_build_object('lease_until', o.claim_expires_at));
  return o;
end $$;

create or replace function app.claim_shift(p_shift uuid, p_worker uuid) returns farm_shifts language plpgsql as $$
declare
  w worker_profiles%rowtype;
  s farm_shifts%rowtype;
begin
  select * into w from worker_profiles where user_id = p_worker;
  if not found or w.contractor_agreement_at is null or w.background_status <> 'clear' then
    raise exception 'Finish gig worker onboarding first' using errcode = 'check_violation';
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

-- Re-dispatch gigs whose worker never started (called by the API on feed reads and by pg_cron if available).
create or replace function app.release_stale_claims() returns integer language plpgsql as $$
declare n integer := 0; m integer := 0;
begin
  with released as (
    update orders set driver_id = null, claim_expires_at = null
     where driver_id is not null and claim_acknowledged_at is null
       and claim_expires_at < now() and status in ('pending', 'preparing', 'ready_for_pickup')
    returning id
  )
  insert into order_events (order_id, type, data) select id, 'claim_expired_redispatched', '{}' from released;
  get diagnostics n = row_count;

  update farm_shifts s set worker_id = null, status = 'open', claim_expires_at = null, updated_at = now()
   where s.status = 'claimed' and s.claim_expires_at < now() and s.end_time > now()
     and not exists (select 1 from shift_timecards t where t.shift_id = s.id);
  get diagnostics m = row_count;
  return n + m;
end $$;

-- ---------------------------------------------------------------------------
-- 200 m geofence, enforced on the timecard rows themselves
-- ---------------------------------------------------------------------------
create or replace function app.guard_timecard() returns trigger language plpgsql as $$
declare farm_loc geography;
begin
  select f.location into farm_loc from farm_shifts s join farms f on f.id = s.farm_id where s.id = new.shift_id;
  if tg_op = 'INSERT' then
    new.clock_in_distance_m := round(st_distance(farm_loc, new.clock_in_location)::numeric, 1);
    if new.clock_in_distance_m > 200 then
      raise exception 'Clock-in must be within 200 m of the farm (you are % m away)', new.clock_in_distance_m using errcode = 'check_violation';
    end if;
  end if;
  if tg_op = 'UPDATE' and new.clock_out_location is not null and old.clock_out_location is null then
    new.clock_out_distance_m := round(st_distance(farm_loc, new.clock_out_location)::numeric, 1);
    if new.clock_out_distance_m > 200 then
      raise exception 'Clock-out must be within 200 m of the farm (you are % m away)', new.clock_out_distance_m using errcode = 'check_violation';
    end if;
  end if;
  return new;
end $$;
create trigger shift_timecards_geofence before insert or update on shift_timecards for each row execute function app.guard_timecard();

-- ---------------------------------------------------------------------------
-- Discovery
-- ---------------------------------------------------------------------------
create or replace function app.farms_within_radius(
  p_lat double precision, p_lng double precision, p_radius_miles double precision default 25,
  p_category item_category default null, p_mode fulfillment_mode default null
) returns table (farm_id uuid, distance_miles double precision)
language sql stable as $$
  select f.id,
         round((st_distance(f.location, st_makepoint(p_lng, p_lat)::geography) / 1609.344)::numeric, 1)::double precision
    from farms f
   where f.is_active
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

-- ---------------------------------------------------------------------------
-- Realtime fan-out: LISTEN harvestrun_events (SSE) or Supabase Realtime on these tables.
-- Payload: {t: table, id, users: [audience], broadcast: 'workers' | null}
-- ---------------------------------------------------------------------------
create or replace function app.emit_change() returns trigger language plpgsql as $$
declare
  audience uuid[];
  bc text := null;
  rec record := new;
begin
  if tg_table_name = 'orders' then
    select array_remove(array[rec.customer_id, rec.driver_id, f.owner_id], null) into audience from farms f where f.id = rec.farm_id;
    if rec.driver_id is null and rec.status in ('pending', 'preparing', 'ready_for_pickup') then bc := 'workers'; end if;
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
  else  -- notifications, payout_ledger
    audience := array_remove(array[rec.user_id], null);
  end if;
  perform pg_notify('harvestrun_events', json_build_object(
    't', tg_table_name, 'id', rec.id, 'users', coalesce(audience, '{}'), 'broadcast', bc)::text);
  return null;
end $$;

create trigger orders_emit after insert or update on orders for each row execute function app.emit_change();
create trigger farm_shifts_emit after insert or update on farm_shifts for each row execute function app.emit_change();
create trigger shift_timecards_emit after insert or update on shift_timecards for each row execute function app.emit_change();
create trigger order_events_emit after insert on order_events for each row execute function app.emit_change();
create trigger notifications_emit after insert on notifications for each row execute function app.emit_change();
create trigger payout_ledger_emit after insert or update on payout_ledger for each row execute function app.emit_change();

do $$ begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table orders, farm_shifts, shift_timecards, order_events, notifications, payout_ledger;
  end if;
end $$;
