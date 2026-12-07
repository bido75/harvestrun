-- HarvestRun demo seed (SPEC §5). Idempotent: safe to run repeatedly.
-- Passwords are set by `npm run db:seed` (scripts/db.mjs), never stored here.
-- Customer drop-off: Elkton, MD (39.6068, -75.8333). Shepherd Farms ~14 mi north, Lea Farms ~9 mi west.

insert into users (id, email, phone, full_name, email_verified_at) values
  ('a0000000-0000-4000-8000-000000000001', 'jordan@demo.harvestrun.app', '+15555550101', 'Jordan Rivera', now()),
  ('a0000000-0000-4000-8000-000000000002', 'sam@demo.harvestrun.app',    '+15555550102', 'Sam Shepherd',  now()),
  ('a0000000-0000-4000-8000-000000000003', 'lea@demo.harvestrun.app',    '+15555550103', 'Lea Thompson',  now()),
  ('a0000000-0000-4000-8000-000000000004', 'marcus@demo.harvestrun.app', '+15555550104', 'Marcus Bell',   now()),
  ('a0000000-0000-4000-8000-000000000005', 'ana@demo.harvestrun.app',    '+15555550105', 'Ana Cruz',      now()),
  ('a0000000-0000-4000-8000-000000000009', 'admin@demo.harvestrun.app',  '+15555550109', 'Ops Admin',     now())
on conflict (id) do nothing;

insert into user_roles (user_id, role) values
  ('a0000000-0000-4000-8000-000000000001', 'customer'),
  ('a0000000-0000-4000-8000-000000000002', 'farmer'),
  ('a0000000-0000-4000-8000-000000000003', 'farmer'),
  ('a0000000-0000-4000-8000-000000000003', 'customer'),
  ('a0000000-0000-4000-8000-000000000004', 'gig_worker'),
  ('a0000000-0000-4000-8000-000000000004', 'customer'),
  ('a0000000-0000-4000-8000-000000000005', 'gig_worker'),
  ('a0000000-0000-4000-8000-000000000009', 'admin')
on conflict do nothing;

-- 'ledger' is the test-ledger placeholder; it only counts while STRIPE_SECRET_KEY is unset (add a real card in Stripe mode).
insert into customer_profiles (user_id, onboarded_at, cold_chain_notes, default_payment_method, payment_method_label) values
  ('a0000000-0000-4000-8000-000000000001', now(), 'Leave cooler bags in the shaded porch bin', 'ledger', 'Ledger test account (no card)'),
  ('a0000000-0000-4000-8000-000000000004', now(), null, 'ledger', 'Ledger test account (no card)')
on conflict do nothing;

insert into customer_addresses (id, user_id, label, address, location, gate_notes, is_default) values
  ('a1000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'Home', '210 Main St, Elkton, MD 21921',
   st_makepoint(-75.8333, 39.6068)::geography, 'Side gate code 4411', true)
on conflict do nothing;

insert into farms (id, owner_id, name, tagline, description, location, address, usda_inspection_number, inspection_verified_at,
                   fsma_attested_at, cold_storage_attested_at, wps_attested_at, payout_commission_rate, supports_hybrid_pick,
                   operating_hours, pickup_instructions) values
  ('b0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000002', 'Shepherd Farms',
   'Livestock & Meat · Pasture-raised goat',
   'Family-run rotational grazing farm. Cuts are processed at a USDA-inspected facility, vacuum-sealed and held below 38°F for insulated courier pickup.',
   st_makepoint(-75.8333, 39.8097)::geography, '1200 Shepherd Ln, Cecil County, MD', 'USDA-EST-4492', now(),
   null, now(), now(), 0.10, false, 'Mon–Sat 7 AM – 6 PM', 'Pull up to the red cold-room door behind the barn.'),
  ('b0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000003', 'Lea Farms',
   'Orchard & Berries · Pick & Deliver available',
   'Picked at dawn, or harvested on demand by local gig farm hands and driven straight to your porch.',
   st_makepoint(-76.0022, 39.6068)::geography, '45 Orchard Rd, Rising Sun, MD', null, null,
   now(), now(), now(), 0.10, true, 'Daily 6 AM – 7 PM', 'Packing shed next to the farm stand.')
on conflict (id) do nothing;

insert into farm_compliance_docs (id, farm_id, doc_type, inspection_number, status, reviewer_id, reviewed_at, review_notes) values
  ('b1000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', 'usda_grant_of_inspection', 'USDA-EST-4492',
   'approved', 'a0000000-0000-4000-8000-000000000009', now(), 'Seeded: FSIS grant verified'),
  ('b1000000-0000-4000-8000-000000000002', 'b0000000-0000-4000-8000-000000000002', 'fsma_attestation', null,
   'approved', 'a0000000-0000-4000-8000-000000000009', now(), 'Seeded: produce safety attestation')
on conflict do nothing;

insert into worker_profiles (user_id, vehicle_type, vehicle_description, background_status, cooler_status, has_insulated_cooler,
                             cooler_verified_at, labor_status, labor_safety_ack_at, farm_labor_approved, contractor_agreement_at,
                             current_location, location_updated_at, is_online, rating, rating_count) values
  ('a0000000-0000-4000-8000-000000000004', 'suv', '2019 Subaru Outback', 'clear', 'approved', true, now() - interval '30 days',
   'approved', now() - interval '30 days', true, now() - interval '30 days', st_makepoint(-75.85, 39.62)::geography, now(), true, 4.9, 87),
  ('a0000000-0000-4000-8000-000000000005', 'sedan', '2016 Honda Civic', 'clear', 'none', false, null,
   'none', null, false, now() - interval '2 days', st_makepoint(-75.80, 39.60)::geography, now(), true, 4.7, 12)
on conflict do nothing;

insert into inventory_items (id, farm_id, name, emoji, category, unit, unit_price_cents, is_variable_weight, estimated_weight_lbs,
                             requires_cold_chain, prep_lead_minutes, stock_quantity, is_available) values
  ('c0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001', 'Pasture-Raised Goat Meat Cuts', '🥩', 'meat', 'lb', 1700, true, 5.0, true, 90, 12, true),
  ('c0000000-0000-4000-8000-000000000002', 'b0000000-0000-4000-8000-000000000001', 'Cubed Goat Stew Meat',          '🍖', 'meat', 'lb', 1200, true, 3.0, true, 60, 20, true),
  ('c0000000-0000-4000-8000-000000000003', 'b0000000-0000-4000-8000-000000000002', 'Fresh Strawberries (1-lb Clamshell)', '🍓', 'produce', 'each', 650, false, null, true, 25, 40, true),
  ('c0000000-0000-4000-8000-000000000004', 'b0000000-0000-4000-8000-000000000002', 'Honeycrisp Apples (5-lb Bag)',   '🍎', 'produce', 'each', 1200, false, null, false, 15, 50, true),
  ('c0000000-0000-4000-8000-000000000005', 'b0000000-0000-4000-8000-000000000002', 'Pasture-Raised Eggs',            '🥚', 'eggs', 'dozen', 750, false, null, true, 10, 24, true),
  ('c0000000-0000-4000-8000-000000000006', 'b0000000-0000-4000-8000-000000000002', 'Whole Lamb Share (custom-exempt)', '🐑', 'meat', 'lb', 1100, true, 30.0, true, 1440, 2, false)
on conflict (id) do nothing;

-- Active goat order awaiting weight finalization: 5.0 lb × $17 = $85.00; 14 mi express = $4.99 + $13.30.
insert into orders (id, customer_id, farm_id, status, mode, delivery_address, delivery_location, delivery_notes,
                    subtotal_cents, delivery_fee_cents, service_fee_cents, tip_cents, pick_fee_cents,
                    authorized_amount_cents, distance_miles, distance_source, eta_minutes, requires_cold_chain, total_estimated_weight_lbs) values
  ('d0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001',
   'pending', 'express_delivery', '210 Main St, Elkton, MD 21921', st_makepoint(-75.8333, 39.6068)::geography, 'Side gate code 4411',
   8500, 1829, 510, 700, 0, 12891, 14.0, 'estimate', 32, true, 5.0)
on conflict (id) do nothing;

insert into order_items (id, order_id, item_id, quantity, unit_price_cents, is_variable_weight, estimated_weight_lbs, final_line_total_cents) values
  ('e0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000001', 'c0000000-0000-4000-8000-000000000001', 1, 1700, true, 5.0, 8500)
on conflict (id) do nothing;

insert into order_events (order_id, type, actor_id, data)
select 'd0000000-0000-4000-8000-000000000001', 'placed', 'a0000000-0000-4000-8000-000000000001', '{"seed": true}'
where not exists (select 1 from order_events where order_id = 'd0000000-0000-4000-8000-000000000001');

insert into payments (order_id, payer_id, provider, provider_intent_id, status, amount_authorized_cents)
values ('d0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'ledger', 'ledger_pi_seed_goat_0001', 'requires_capture', 12891)
on conflict do nothing;

-- Open 4-hour strawberry shift at $18/hr, starting next hour.
insert into farm_shifts (id, farm_id, title, description, task_type, pay_type, rate_cents, estimated_hours, requires_cooler_vehicle,
                         requires_heavy_lifting, wps_confirmed, water_shade_confirmed, start_time, end_time, status) values
  ('f0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000002', 'Strawberry Harvest & Packing',
   'Pick ripe berries into flats and pack clamshells in the shade tent.', 'harvest', 'hourly', 1800, 4.0, false, true, true, true,
   date_trunc('hour', now()) + interval '1 hour', date_trunc('hour', now()) + interval '5 hours', 'open')
on conflict (id) do nothing;

-- MASTER_SPEC columns (0008). Demo records only; real accounts go through onboarding, Checkr and admin review.
update farms set onboarding_status = 'approved'
 where id in ('b0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000002') and onboarding_status <> 'approved';
update farm_compliance_docs set expires_at = (current_date + interval '1 year')::date
 where id = 'b1000000-0000-4000-8000-000000000001' and expires_at is null;
insert into farm_compliance_docs (id, farm_id, doc_type, status, reviewer_id, reviewed_at, review_notes, expires_at) values
  ('b1000000-0000-4000-8000-000000000003', 'b0000000-0000-4000-8000-000000000001', 'liability_insurance', 'approved',
   'a0000000-0000-4000-8000-000000000009', now(), 'Seeded: $1M general liability', (current_date + interval '1 year')::date),
  ('b1000000-0000-4000-8000-000000000004', 'b0000000-0000-4000-8000-000000000002', 'liability_insurance', 'approved',
   'a0000000-0000-4000-8000-000000000009', now(), 'Seeded: $1M general liability', (current_date + interval '1 year')::date)
on conflict do nothing;

-- Seeded workers stand in for people who already passed Checkr (placeholder ids) and a VIN check.
update worker_profiles set vin = '4S4BSANC5K3200001', vehicle_make = 'SUBARU', vehicle_model = 'Outback', vehicle_year = 2019,
       vehicle_body_class = 'Sport Utility Vehicle (SUV)/Multi-Purpose Vehicle (MPV)', vehicle_verified = true,
       checkr_candidate_id = 'seed_candidate_marcus', checkr_report_id = 'seed_report_marcus', checkr_result = 'clear',
       last_selfie_verified_at = now() - interval '3 days', emergency_contact_name = 'Dana Bell', emergency_contact_phone = '+15555550111'
 where user_id = 'a0000000-0000-4000-8000-000000000004' and vin is null;
update worker_profiles set vin = '2HGFC2F59GH500002', vehicle_make = 'HONDA', vehicle_model = 'Civic', vehicle_year = 2016,
       vehicle_body_class = 'Sedan/Saloon', vehicle_verified = true,
       checkr_candidate_id = 'seed_candidate_ana', checkr_report_id = 'seed_report_ana', checkr_result = 'clear',
       last_selfie_verified_at = now() - interval '1 day'
 where user_id = 'a0000000-0000-4000-8000-000000000005' and vin is null;
update users set w9_status = 'submitted', w9_legal_name = full_name, w9_tax_classification = 'individual', w9_tin_last4 = '0000', w9_signed_at = now()
 where id in ('a0000000-0000-4000-8000-000000000004', 'a0000000-0000-4000-8000-000000000005') and w9_status = 'not_started';
update users set w9_status = 'submitted', w9_legal_name = full_name, w9_tax_classification = 'llc', w9_tin_last4 = '0000', w9_signed_at = now()
 where id in ('a0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000003') and w9_status = 'not_started';

-- Module 7 (0012): admin sub-roles. The demo admin is a super admin; three more demo admins show the other roles.
insert into users (id, email, phone, full_name, email_verified_at) values
  ('a0000000-0000-4000-8000-00000000000a', 'compliance@demo.harvestrun.app', '+15555550110', 'Casey Compliance', now()),
  ('a0000000-0000-4000-8000-00000000000b', 'dispatch@demo.harvestrun.app',   '+15555550111', 'Devon Dispatch',   now()),
  ('a0000000-0000-4000-8000-00000000000c', 'support@demo.harvestrun.app',    '+15555550112', 'Sky Support',      now())
on conflict (id) do nothing;
insert into user_roles (user_id, role) values
  ('a0000000-0000-4000-8000-00000000000a', 'admin'),
  ('a0000000-0000-4000-8000-00000000000b', 'admin'),
  ('a0000000-0000-4000-8000-00000000000c', 'admin')
on conflict do nothing;
insert into admin_roles (user_id, sub_role) values
  ('a0000000-0000-4000-8000-000000000009', 'super_admin'),
  ('a0000000-0000-4000-8000-00000000000a', 'compliance_officer'),
  ('a0000000-0000-4000-8000-00000000000b', 'dispatch_ops'),
  ('a0000000-0000-4000-8000-00000000000c', 'support_agent')
on conflict do nothing;

-- Seeded drivers have verified auto insurance and licences on file (placeholder policy numbers).
update worker_profiles set insurance_policy_number = 'DEMO-AUTO-0004', insurance_expires_at = (current_date + interval '200 days')::date, insurance_status = 'approved',
       license_expires_at = (current_date + interval '3 years')::date, license_status = 'approved'
 where user_id = 'a0000000-0000-4000-8000-000000000004' and insurance_policy_number is null;
update worker_profiles set insurance_policy_number = 'DEMO-AUTO-0005', insurance_expires_at = (current_date + interval '20 days')::date, insurance_status = 'approved',
       license_expires_at = (current_date + interval '2 years')::date, license_status = 'approved'
 where user_id = 'a0000000-0000-4000-8000-000000000005' and insurance_policy_number is null;
