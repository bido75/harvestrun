-- MASTER_SPEC slice 4: the watchdog service now handles order claims itself (so it can strike the
-- driver, boost priority and notify the farm and customer in one place). The SQL helper keeps only
-- the shift lease, which the feed and shift screens still call on read.
create or replace function app.release_stale_claims() returns integer language plpgsql as $$
declare m integer := 0;
begin
  update farm_shifts s set worker_id = null, status = 'open', claim_expires_at = null, updated_at = now()
   where s.status = 'claimed' and s.claim_expires_at < now() and s.end_time > now()
     and not exists (select 1 from shift_timecards t where t.shift_id = s.id);
  get diagnostics m = row_count;
  return m;
end $$;

-- Two-way ratings: drivers and farms rate the customer too.
alter table users
  add column customer_rating       numeric(3,2),
  add column customer_rating_count integer not null default 0;

-- Who rated what, for the admin console and the "rate the other side" prompts.
create index if not exists reviews_target_idx on reviews (target_type, target_id);

-- Watchdog lookups.
create index if not exists orders_watchdog_claim_idx on orders (claim_expires_at) where driver_id is not null and claim_acknowledged_at is null;
create index if not exists orders_watchdog_prep_idx on orders (created_at) where prep_alerted_at is null and status in ('pending', 'preparing');
create index if not exists farm_shifts_escalation_idx on farm_shifts (start_time) where status = 'open' and escalated_at is null;
