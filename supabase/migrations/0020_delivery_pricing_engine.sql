-- Delivery Pricing & Driver Guarantee Engine (src/domain/delivery-pricing.ts).
--   * orders: the pricing snapshot taken at checkout, so a later rate change never moves an old order's
--     fee or its driver's pay. Mode, delivery fee and tip were already stored (mode, delivery_fee_cents, tip_cents).
--   * batch_routes: the route-level guarantee taken when the loop is planned.
--   * payout_ledger: a platform entry for the amount it adds so a driver reaches the guaranteed floor.
--   * pricing_zone_flags: the adverse-weather switch that feeds the peak multiplier.
-- Existing rows keep working: every new column has a default or is nullable, and a null guarantee means
-- "pay the delivery fees", which is exactly how orders were paid before.

alter table orders
  add column if not exists pricing_multiplier          numeric(3,2) not null default 1.00 check (pricing_multiplier between 1.00 and 1.50),
  add column if not exists pricing_breakdown           jsonb,
  add column if not exists driver_base_guarantee_cents integer check (driver_base_guarantee_cents >= 0),
  add column if not exists driver_rush_bonus_cents     integer not null default 0 check (driver_rush_bonus_cents >= 0),
  add column if not exists est_route_minutes           integer check (est_route_minutes >= 0),
  -- Set while the order rides a batch route: its share of the route guarantee (replaces the checkout guarantee).
  add column if not exists batch_guarantee_share_cents integer check (batch_guarantee_share_cents >= 0);

alter table batch_routes
  add column if not exists pricing_multiplier          numeric(3,2) not null default 1.00,
  add column if not exists driver_base_guarantee_cents integer not null default 0,
  add column if not exists driver_rush_bonus_cents     integer not null default 0,
  add column if not exists driver_tip_cents            integer not null default 0,
  add column if not exists est_route_minutes           integer not null default 0;

alter table payout_ledger drop constraint if exists payout_ledger_kind_check;
alter table payout_ledger add constraint payout_ledger_kind_check check (kind in (
  'delivery_fee', 'tip', 'farm_wage', 'farmer_payout', 'platform_commission', 'platform_service_fee',
  'platform_labor_fee', 'stripe_fee', 'insurance_reserve', 'reversal', 'sales_tax', 'driver_guarantee_topup'));

create table if not exists pricing_zone_flags (
  zone            text primary key,
  adverse_weather boolean not null default false,
  note            text,
  updated_at      timestamptz not null default now()
);
insert into pricing_zone_flags (zone) values ('default') on conflict do nothing;
alter table pricing_zone_flags enable row level security;
grant select on pricing_zone_flags to harvestrun_api;
create policy pricing_zone_flags_read on pricing_zone_flags for select using (true);
