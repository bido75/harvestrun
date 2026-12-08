-- Zero-touch QR pickup. The farmer seals, counts and logs the holding temperature; the courier only
-- scans and cross-checks. The finalized manifest is frozen on the order so the QR, the courier's
-- read-only screen and Gemma's cross-check all read the same record.
alter table orders
  add column if not exists package_count           integer check (package_count is null or package_count between 1 and 200),
  add column if not exists farmer_verified_temp_f  numeric(4,1) check (farmer_verified_temp_f is null or farmer_verified_temp_f between -40 and 120),
  add column if not exists pickup_manifest         jsonb,
  add column if not exists pickup_qr_scanned_at    timestamptz,
  -- 'ai' = Gemma matched the photo to the manifest; 'manual' = the courier ticked the cross-check list.
  add column if not exists pickup_crosscheck       text check (pickup_crosscheck is null or pickup_crosscheck in ('ai', 'manual'));

-- A cold-chain order can't be handed over warmer than 40°F (the farm's own reading).
alter table orders add constraint orders_farmer_temp_cold_chain
  check (not requires_cold_chain or farmer_verified_temp_f is null or farmer_verified_temp_f <= 40) not valid;
alter table orders validate constraint orders_farmer_temp_cold_chain;
