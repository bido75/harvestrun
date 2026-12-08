-- Live livestock selection (farm-to-table): individual animals listed by ear tag, a buyer-specific
-- cut sheet, a pre-slaughter bill of sale, and the choice between farm butchering + cold-chain
-- delivery or live-animal pickup by a gig hauler with a verified pickup truck.
--
-- An animal is an inventory item (category 'livestock', unit 'each', stock 1) plus one row here, so it
-- rides the existing checkout, card-hold, capture, QR, dispatch and settlement paths unchanged.

create table livestock_animals (
  item_id                 uuid primary key references inventory_items(id) on delete cascade,
  farm_id                 uuid not null references farms(id) on delete cascade,
  ear_tag                 text not null check (length(trim(ear_tag)) between 1 and 24),
  species                 text not null check (species in ('goat', 'lamb', 'sheep', 'cattle', 'pig', 'poultry')),
  breed                   text not null check (length(trim(breed)) between 1 and 80),
  sex                     text check (sex is null or length(sex) <= 40),
  age_months              integer check (age_months is null or age_months between 0 and 240),
  live_weight_lbs         numeric(7,1) not null check (live_weight_lbs > 0 and live_weight_lbs <= 3000),
  dressed_yield_pct       numeric(4,1) not null default 47 check (dressed_yield_pct between 30 and 75),
  price_basis             text not null default 'per_head' check (price_basis in ('per_head', 'per_lb_live')),
  price_per_lb_live_cents integer check (price_per_lb_live_cents is null or price_per_lb_live_cents > 0),
  photo_upload_id         uuid references uploads(id),
  slaughter_path          text not null default 'custom_exempt' check (slaughter_path in ('custom_exempt', 'usda_plant')),
  allows_butcher_delivery boolean not null default true,
  allows_live_pickup      boolean not null default true,
  status                  text not null default 'available' check (status in ('available', 'reserved', 'in_processing', 'sold')),
  reserved_order_id       uuid references orders(id),
  updated_at              timestamptz not null default now(),
  constraint livestock_fulfillment_offered check (allows_butcher_delivery or allows_live_pickup),
  constraint livestock_per_lb_priced check (price_basis = 'per_head' or price_per_lb_live_cents is not null)
);
create unique index livestock_animals_tag_uq on livestock_animals (farm_id, lower(ear_tag));
create index livestock_animals_order_idx on livestock_animals (reserved_order_id) where reserved_order_id is not null;

alter table livestock_animals enable row level security;
grant select, insert, update on livestock_animals to harvestrun_api;
-- Listings are public to signed-in users (like inventory); only the farm writes them.
create policy livestock_read on livestock_animals for select using (true);
create policy livestock_owner_insert on livestock_animals for insert with check (app.owns_farm(farm_id));
create policy livestock_owner_update on livestock_animals for update using (app.owns_farm(farm_id)) with check (app.owns_farm(farm_id));

-- "Picked this morning" on produce cards.
alter table inventory_items add column if not exists harvested_at timestamptz;

-- Per-line buyer choices for an animal.
alter table order_items
  add column if not exists cut_sheet                 jsonb,
  add column if not exists processing_fee_cents      integer not null default 0 check (processing_fee_cents >= 0),
  add column if not exists est_dressed_weight_lbs    numeric(7,1),
  add column if not exists final_dressed_weight_lbs  numeric(7,1),
  add column if not exists animal_price_cents        integer;

-- Order-level fulfillment choice for live animals, and the ownership record taken before slaughter.
alter table orders
  add column if not exists livestock_fulfillment       text check (livestock_fulfillment is null or livestock_fulfillment in ('butcher_delivery', 'live_pickup')),
  add column if not exists requires_livestock_hauler   boolean not null default false,
  add column if not exists bill_of_sale                jsonb;

alter table orders add constraint orders_bill_of_sale_for_livestock
  check (livestock_fulfillment is null or bill_of_sale is not null) not valid;
alter table orders validate constraint orders_bill_of_sale_for_livestock;

-- Listing photos for animals.
alter table uploads drop constraint if exists uploads_kind_check;
alter table uploads add constraint uploads_kind_check
  check (kind in ('cooler_verification', 'cooler_pickup', 'delivery_proof', 'compliance_doc', 'selfie', 'chat_image', 'substitution', 'livestock_photo', 'other'));

-- Live-animal transport needs a VIN-verified pickup truck (stock crate or livestock trailer).
create or replace function app.livestock_block_reason(p_worker uuid, p_hauler boolean)
returns text language sql stable as $$
  select case
    when not coalesce(p_hauler, false) then null
    when exists (select 1 from worker_profiles w where w.user_id = p_worker and w.vehicle_type = 'pickup_truck' and w.vehicle_verified) then null
    else 'Live animal transport: a VIN-verified pickup truck with a stock crate or livestock trailer is required'
  end
$$;
grant execute on function app.livestock_block_reason(uuid, boolean) to harvestrun_api;

-- Defence in depth: the claim itself is refused for a worker without the rig.
create or replace function app.guard_livestock_claim() returns trigger language plpgsql as $$
declare reason text;
begin
  reason := app.livestock_block_reason(new.driver_id, new.requires_livestock_hauler);
  if reason is not null then
    raise exception '%', reason using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger orders_livestock_claim before update of driver_id on orders
  for each row when (new.driver_id is not null and new.driver_id is distinct from old.driver_id and new.requires_livestock_hauler)
  execute function app.guard_livestock_claim();
