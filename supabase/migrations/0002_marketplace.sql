-- HarvestRun production schema, part 2: farms, workers, inventory, orders, shifts, money, trust & safety.

create table farms (
  id                     uuid primary key default gen_random_uuid(),
  owner_id               uuid not null references users(id),
  name                   text not null,
  tagline                text,
  description            text,
  location               geography(point, 4326) not null,
  address                text not null,
  service_radius_miles   numeric(5,1) not null default 25 check (service_radius_miles > 0),
  operating_hours        text,
  pickup_instructions    text,
  usda_inspection_number text,
  inspection_verified_at timestamptz,         -- set when an admin approves an inspection certificate
  fsma_attested_at       timestamptz,
  cold_storage_attested_at timestamptz,
  wps_attested_at        timestamptz,         -- EPA Worker Protection Standard attestation
  payout_commission_rate numeric(5,4) not null default 0.10 check (payout_commission_rate between 0 and 1),
  supports_express       boolean not null default true,
  supports_batch         boolean not null default true,
  supports_hybrid_pick   boolean not null default false,
  is_active              boolean not null default true,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);
create index farms_location_gix on farms using gist (location);
create index farms_owner_idx on farms (owner_id);

create table farm_compliance_docs (
  id                uuid primary key default gen_random_uuid(),
  farm_id           uuid not null references farms(id) on delete cascade,
  doc_type          text not null check (doc_type in ('usda_grant_of_inspection', 'state_meat_inspection', 'fsma_attestation', 'cold_storage', 'other')),
  upload_id         uuid references uploads(id),
  inspection_number text,
  status            review_status not null default 'pending',
  reviewer_id       uuid references users(id),
  reviewed_at       timestamptz,
  review_notes      text,
  created_at        timestamptz not null default now()
);
create index farm_compliance_docs_pending on farm_compliance_docs (created_at) where status = 'pending';

create table worker_profiles (
  user_id                 uuid primary key references users(id) on delete cascade,
  vehicle_type            vehicle_type not null default 'sedan',
  vehicle_description     text,
  license_last4           text,
  background_status       text not null default 'not_started' check (background_status in ('not_started', 'pending', 'clear', 'consider')),
  cooler_status           review_status not null default 'none',
  cooler_upload_id        uuid references uploads(id),
  has_insulated_cooler    boolean not null default false,   -- true only once an admin approves
  cooler_verified_at      timestamptz,
  labor_status            review_status not null default 'none',
  labor_safety_ack_at     timestamptz,
  farm_labor_approved     boolean not null default false,   -- true only once an admin approves
  contractor_agreement_at timestamptz,
  current_location        geography(point, 4326),
  location_accuracy_m     numeric(7,1),
  location_updated_at     timestamptz,
  is_online               boolean not null default false,
  rating                  numeric(3,2) not null default 5.0,
  rating_count            integer not null default 0
);
create index worker_profiles_location_gix on worker_profiles using gist (current_location) where is_online;

create table inventory_items (
  id                   uuid primary key default gen_random_uuid(),
  farm_id              uuid not null references farms(id) on delete cascade,
  name                 text not null,
  description          text,
  emoji                text,
  category             item_category not null,
  unit                 pricing_unit not null,
  unit_price_cents     integer not null check (unit_price_cents > 0),
  is_variable_weight   boolean not null default false,
  estimated_weight_lbs numeric(6,2),
  requires_cold_chain  boolean not null default false,
  prep_lead_minutes    integer not null default 15 check (prep_lead_minutes >= 0),
  stock_quantity       integer not null default 0 check (stock_quantity >= 0),
  is_available         boolean not null default true,
  archived_at          timestamptz,
  updated_at           timestamptz not null default now(),
  constraint variable_weight_priced_per_lb check (not is_variable_weight or (unit = 'lb' and estimated_weight_lbs > 0))
);
create index inventory_items_farm_idx on inventory_items (farm_id) where is_available and archived_at is null;

create table orders (
  id                         uuid primary key default gen_random_uuid(),
  customer_id                uuid not null references users(id),
  farm_id                    uuid not null references farms(id),
  driver_id                  uuid references users(id),
  status                     order_status not null default 'pending',
  mode                       fulfillment_mode not null,
  delivery_address           text not null,
  delivery_location          geography(point, 4326) not null,
  delivery_notes             text,
  scheduled_window_start     timestamptz,
  scheduled_window_end       timestamptz,
  subtotal_cents             integer not null check (subtotal_cents >= 0),
  delivery_fee_cents         integer not null check (delivery_fee_cents >= 0),
  pick_fee_cents             integer not null default 0 check (pick_fee_cents >= 0),
  service_fee_cents          integer not null check (service_fee_cents >= 0),
  tip_cents                  integer not null default 0 check (tip_cents >= 0),
  authorized_amount_cents    integer not null,
  captured_amount_cents      integer,
  refunded_amount_cents      integer not null default 0,
  distance_miles             numeric(6,1) not null,
  distance_source            text not null check (distance_source in ('mapbox', 'estimate')),
  eta_minutes                integer,
  requires_cold_chain        boolean not null default false,
  total_estimated_weight_lbs numeric(7,2) not null default 0,
  pickup_qr_token            text unique,
  pickup_temperature_f       numeric(4,1),
  cooler_photo_upload_id     uuid references uploads(id),
  delivery_photo_upload_id   uuid references uploads(id),
  claim_expires_at           timestamptz,   -- lease: worker must start the trip before this or the gig is re-dispatched
  claim_acknowledged_at      timestamptz,
  driver_location            geography(point, 4326),
  driver_location_at         timestamptz,
  ready_at                   timestamptz,
  picked_up_at               timestamptz,
  delivered_at               timestamptz,
  cancelled_at               timestamptz,
  cancel_reason              text,
  idempotency_key            text,
  created_at                 timestamptz not null default now(),
  constraint batch_has_window check (mode <> 'scheduled_batch' or (scheduled_window_start is not null and scheduled_window_end is not null)),
  constraint capture_within_hold check (captured_amount_cents is null or captured_amount_cents <= authorized_amount_cents)
);
create index orders_farm_status_idx on orders (farm_id, status);
create index orders_customer_idx on orders (customer_id, created_at desc);
create index orders_driver_idx on orders (driver_id) where driver_id is not null;
create index orders_dispatch_idx on orders (status) where driver_id is null;
create index orders_delivery_gix on orders using gist (delivery_location);
create unique index orders_idempotency on orders (customer_id, idempotency_key) where idempotency_key is not null;

create table order_items (
  id                     uuid primary key default gen_random_uuid(),
  order_id               uuid not null references orders(id) on delete cascade,
  item_id                uuid not null references inventory_items(id),
  quantity               integer not null check (quantity > 0),
  unit_price_cents       integer not null,
  is_variable_weight     boolean not null default false,
  estimated_weight_lbs   numeric(7,2),
  final_weight_lbs       numeric(7,2),
  final_line_total_cents integer not null
);
create index order_items_order_idx on order_items (order_id);

create table order_events (
  id         bigint generated always as identity primary key,
  order_id   uuid not null references orders(id) on delete cascade,
  type       text not null,
  actor_id   uuid references users(id),
  data       jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index order_events_order_idx on order_events (order_id, id);

create table location_pings (
  id          bigint generated always as identity primary key,
  worker_id   uuid not null references users(id),
  order_id    uuid references orders(id) on delete cascade,
  location    geography(point, 4326) not null,
  accuracy_m  numeric(7,1),
  created_at  timestamptz not null default now()
);
create index location_pings_order_idx on location_pings (order_id, id desc);

create table farm_shifts (
  id                        uuid primary key default gen_random_uuid(),
  farm_id                   uuid not null references farms(id) on delete cascade,
  worker_id                 uuid references users(id),
  title                     text not null,
  description               text,
  task_type                 shift_task_type not null,
  pay_type                  shift_pay_type not null,
  rate_cents                integer not null check (rate_cents > 0),
  estimated_hours           numeric(4,1) not null check (estimated_hours > 0 and estimated_hours <= 16),
  estimated_crates          integer check (estimated_crates >= 0),
  requires_cooler_vehicle   boolean not null default false,
  requires_heavy_lifting    boolean not null default false,
  wps_confirmed             boolean not null,
  water_shade_confirmed     boolean not null,
  start_time                timestamptz not null,
  end_time                  timestamptz not null,
  status                    shift_status not null default 'open',
  claim_expires_at          timestamptz,     -- must clock in before this or the shift re-opens
  total_worker_payout_cents integer,
  platform_fee_cents        integer,
  cancelled_at              timestamptz,
  cancel_reason             text,
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now(),
  constraint wps_clearance_required check (wps_confirmed and water_shade_confirmed),
  constraint shift_window_valid check (end_time > start_time)
);
create index farm_shifts_open_idx on farm_shifts (start_time) where status = 'open';
create index farm_shifts_farm_idx on farm_shifts (farm_id, status);
create index farm_shifts_worker_idx on farm_shifts (worker_id) where worker_id is not null;

create table shift_timecards (
  id                   uuid primary key default gen_random_uuid(),
  shift_id             uuid not null unique references farm_shifts(id) on delete cascade,
  worker_id            uuid not null references users(id),
  clock_in_at          timestamptz not null,
  clock_in_location    geography(point, 4326) not null,
  clock_in_accuracy_m  numeric(7,1),
  clock_in_distance_m  numeric(9,1) not null,
  clock_out_at         timestamptz,
  clock_out_location   geography(point, 4326),
  clock_out_accuracy_m numeric(7,1),
  clock_out_distance_m numeric(9,1),
  crates_logged        integer check (crates_logged >= 0),
  approved_hours       numeric(5,2),
  approved_crates      integer,
  approved_by          uuid references users(id),
  approved_at          timestamptz,
  adjustment_note      text,
  constraint clock_order check (clock_out_at is null or clock_out_at >= clock_in_at)
);

-- Payment intents for orders (customer) and shift billing (farm). Mirrors Stripe state.
create table payments (
  id                    uuid primary key default gen_random_uuid(),
  order_id              uuid references orders(id),
  shift_id              uuid references farm_shifts(id),
  payer_id              uuid not null references users(id),
  provider              text not null check (provider in ('stripe', 'ledger')),
  provider_intent_id    text unique,
  provider_charge_id    text,
  status                text not null check (status in ('requires_payment_method', 'requires_confirmation', 'requires_action', 'requires_capture', 'processing', 'succeeded', 'canceled', 'failed')),
  amount_authorized_cents integer not null,
  amount_captured_cents integer not null default 0,
  amount_refunded_cents integer not null default 0,
  currency              text not null default 'usd',
  last_error            text,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  constraint one_purpose check ((order_id is null) <> (shift_id is null))
);
create unique index payments_order_key on payments (order_id) where order_id is not null;
create unique index payments_shift_key on payments (shift_id) where shift_id is not null;

create table refunds (
  id                 uuid primary key default gen_random_uuid(),
  payment_id         uuid not null references payments(id),
  amount_cents       integer not null check (amount_cents > 0),
  reason             text not null,
  provider_refund_id text,
  status             text not null default 'pending' check (status in ('pending', 'succeeded', 'failed')),
  created_by         uuid references users(id),
  created_at         timestamptz not null default now()
);

-- Every movement of money to a party. Pending until the Stripe transfer (or ledger settlement) succeeds.
create table payout_ledger (
  id                   uuid primary key default gen_random_uuid(),
  user_id              uuid references users(id),     -- null = platform
  kind                 text not null check (kind in ('delivery_fee', 'tip', 'farm_wage', 'farmer_payout', 'platform_commission', 'platform_service_fee', 'platform_labor_fee', 'stripe_fee', 'insurance_reserve', 'reversal')),
  amount_cents         integer not null,
  order_id             uuid references orders(id),
  shift_id             uuid references farm_shifts(id),
  status               text not null default 'pending' check (status in ('pending', 'settled', 'failed', 'reversed')),
  provider             text not null check (provider in ('stripe', 'ledger', 'internal')),
  provider_transfer_id text unique,
  last_error           text,
  created_at           timestamptz not null default now(),
  settled_at           timestamptz,
  constraint ledger_one_source check ((order_id is null) <> (shift_id is null))
);
create index payout_ledger_user_idx on payout_ledger (user_id, created_at desc);
create unique index payout_ledger_once on payout_ledger (coalesce(order_id, shift_id), kind, coalesce(user_id, '00000000-0000-0000-0000-000000000000'::uuid)) where kind <> 'reversal';

create table reviews (
  id          uuid primary key default gen_random_uuid(),
  order_id    uuid not null references orders(id),
  author_id   uuid not null references users(id),
  target_type text not null check (target_type in ('farm', 'worker')),
  target_id   uuid not null,
  rating      integer not null check (rating between 1 and 5),
  comment     text,
  created_at  timestamptz not null default now(),
  unique (order_id, author_id, target_type)
);

create table disputes (
  id              uuid primary key default gen_random_uuid(),
  order_id        uuid references orders(id),
  shift_id        uuid references farm_shifts(id),
  reporter_id     uuid not null references users(id),
  category        text not null check (category in ('missing_item', 'damaged', 'warm_item', 'weight_discrepancy', 'no_show', 'safety', 'other')),
  description     text not null,
  requested_refund_cents integer check (requested_refund_cents >= 0),
  status          text not null default 'open' check (status in ('open', 'investigating', 'resolved_refund', 'resolved_no_action', 'rejected')),
  resolution_note text,
  resolved_by     uuid references users(id),
  resolved_at     timestamptz,
  created_at      timestamptz not null default now(),
  constraint dispute_subject check ((order_id is null) <> (shift_id is null))
);
create index disputes_open_idx on disputes (created_at) where status in ('open', 'investigating');
