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

-- ---------------------------------------------------------------------------
-- Live livestock selection (0013/0014). Shepherd Farms lists individual animals by ear tag.
-- Dressed weight ≈ live weight × yield: G-104 68 lb × 47% ≈ 32 lb, G-108 75 × 48% = 36 lb, L-202 82 × 49% ≈ 40 lb.
-- ---------------------------------------------------------------------------
update farms set tagline = 'Pasture-Raised Heritage Goat & Lamb · Live animals & butcher boxes'
 where id = 'b0000000-0000-4000-8000-000000000001' and tagline = 'Livestock & Meat · Pasture-raised goat';
update inventory_items set name = 'USDA-Inspected Goat Stew & Chop Box'
 where id = 'c0000000-0000-4000-8000-000000000001' and name = 'Pasture-Raised Goat Meat Cuts';
update inventory_items set name = 'Pasture-Raised Duck & Chicken Eggs (1 Dozen)', unit_price_cents = 700
 where id = 'c0000000-0000-4000-8000-000000000005' and name = 'Pasture-Raised Eggs';
update inventory_items set harvested_at = date_trunc('day', now()) + interval '6 hours'
 where id in ('c0000000-0000-4000-8000-000000000003', 'c0000000-0000-4000-8000-000000000004', 'c0000000-0000-4000-8000-000000000005') and harvested_at is null;

insert into inventory_items (id, farm_id, name, description, emoji, category, unit, unit_price_cents, is_variable_weight, estimated_weight_lbs,
                             requires_cold_chain, prep_lead_minutes, stock_quantity, is_available) values
  ('c0000000-0000-4000-8000-000000000010', 'b0000000-0000-4000-8000-000000000001', 'Boer Cross Buckling · Tag #G-104',
   'Weaned on pasture and browse, hand-checked daily.', '🐐', 'livestock', 'each', 25500, false, 68, false, 90, 1, true),
  ('c0000000-0000-4000-8000-000000000011', 'b0000000-0000-4000-8000-000000000001', 'Kiko Pasture Wether · Tag #G-108',
   'Hardy Kiko wether, grass-finished on rotational paddocks.', '🐐', 'livestock', 'each', 28000, false, 75, false, 90, 1, true),
  ('c0000000-0000-4000-8000-000000000012', 'b0000000-0000-4000-8000-000000000001', 'Katahdin Heritage Lamb · Tag #L-202',
   'Hair-sheep lamb: mild flavour, no wool. Raised on clover pasture.', '🐑', 'livestock', 'each', 31000, false, 82, false, 90, 1, true),
  ('c0000000-0000-4000-8000-000000000013', 'b0000000-0000-4000-8000-000000000001', 'Boer Doeling · Tag #G-099',
   'Reserved by Jordan Rivera for butcher & cold-chain delivery.', '🐐', 'livestock', 'each', 24000, false, 64, false, 90, 0, true)
on conflict (id) do nothing;

insert into livestock_animals (item_id, farm_id, ear_tag, species, breed, sex, age_months, live_weight_lbs, dressed_yield_pct,
                               price_basis, slaughter_path, allows_butcher_delivery, allows_live_pickup, status) values
  ('c0000000-0000-4000-8000-000000000010', 'b0000000-0000-4000-8000-000000000001', 'G-104', 'goat', 'Boer Cross', 'Buckling', 7, 68, 47, 'per_head', 'custom_exempt', true, true, 'available'),
  ('c0000000-0000-4000-8000-000000000011', 'b0000000-0000-4000-8000-000000000001', 'G-108', 'goat', 'Kiko Pasture', 'Wether', 9, 75, 48, 'per_head', 'custom_exempt', true, true, 'available'),
  ('c0000000-0000-4000-8000-000000000012', 'b0000000-0000-4000-8000-000000000001', 'L-202', 'lamb', 'Katahdin Heritage', 'Lamb', 8, 82, 49, 'per_head', 'usda_plant', true, true, 'available'),
  ('c0000000-0000-4000-8000-000000000013', 'b0000000-0000-4000-8000-000000000001', 'G-099', 'goat', 'Boer', 'Doeling', 8, 64, 47, 'per_head', 'custom_exempt', true, true, 'available')
on conflict (item_id) do nothing;

-- Pre-loaded animal order, being butchered: enter the dressed weight in the Farmer Portal to capture and mint the QR.
-- 64 lb × 47% = 30.1 lb dressed. Line = $240 animal + $45 + 30.1 × $1.50 processing = $330.15; 14 mi express $18.29;
-- service 6% $19.81; tip $7 → $375.25. Hold adds 15% of the per-lb processing ($6.77) + its service fee ($0.41) = $382.43.
insert into orders (id, customer_id, farm_id, status, mode, delivery_address, delivery_location, delivery_notes,
                    subtotal_cents, delivery_fee_cents, service_fee_cents, tip_cents, pick_fee_cents,
                    authorized_amount_cents, distance_miles, distance_source, eta_minutes, requires_cold_chain, total_estimated_weight_lbs,
                    livestock_fulfillment, requires_livestock_hauler, bill_of_sale) values
  ('d0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000001',
   'pending', 'express_delivery', '210 Main St, Elkton, MD 21921', st_makepoint(-75.8333, 39.6068)::geography, 'Side gate code 4411',
   33015, 1829, 1981, 700, 0, 38243, 14.0, 'estimate', 1472, true, 30.1, 'butcher_delivery', false,
   jsonb_build_object('buyer_name', 'Jordan Rivera', 'buyer_address', '210 Main St, Elkton, MD 21921', 'farm_name', 'Shepherd Farms',
     'ear_tags', jsonb_build_array('G-099'), 'fulfillment', 'butcher_delivery', 'accepted_at', now(),
     'statement', 'Jordan Rivera of 210 Main St, Elkton, MD 21921 buys live animal #G-099 from Shepherd Farms and takes ownership before slaughter. The animal is processed for the owner''s own use and is not for resale.'))
on conflict (id) do nothing;

insert into order_items (id, order_id, item_id, quantity, unit_price_cents, is_variable_weight, estimated_weight_lbs, final_line_total_cents,
                         cut_sheet, processing_fee_cents, est_dressed_weight_lbs, animal_price_cents) values
  ('e0000000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-000000000002', 'c0000000-0000-4000-8000-000000000013', 1, 24000, false, null, 33015,
   '{"cuts": ["curry_stew_cubes", "bone_in_chops_roasts"], "keep_offal": true, "notes": "Bone-in curry cubes about 2 inches, please."}', 9015, 30.1, 24000)
on conflict (id) do nothing;

insert into payments (order_id, payer_id, provider, provider_intent_id, status, amount_authorized_cents)
values ('d0000000-0000-4000-8000-000000000002', 'a0000000-0000-4000-8000-000000000001', 'ledger', 'ledger_pi_seed_goat_g099', 'requires_capture', 38243)
on conflict do nothing;

insert into order_events (order_id, type, actor_id, data)
select 'd0000000-0000-4000-8000-000000000002', 'placed', 'a0000000-0000-4000-8000-000000000001', '{"seed": true, "livestock_fulfillment": "butcher_delivery", "ear_tags": ["G-099"]}'
where not exists (select 1 from order_events where order_id = 'd0000000-0000-4000-8000-000000000002');

-- Move it into processing once (the status guard allows pending -> preparing).
update orders set status = 'preparing' where id = 'd0000000-0000-4000-8000-000000000002' and status = 'pending';
insert into order_events (order_id, type, actor_id)
select 'd0000000-0000-4000-8000-000000000002', 'preparing', 'a0000000-0000-4000-8000-000000000002'
where not exists (select 1 from order_events where order_id = 'd0000000-0000-4000-8000-000000000002' and type = 'preparing');
update livestock_animals set status = 'in_processing', reserved_order_id = 'd0000000-0000-4000-8000-000000000002'
 where item_id = 'c0000000-0000-4000-8000-000000000013' and status = 'available';

-- A hauler with a VIN-verified pickup truck, cooler and farm-labor approval (unlocks live-animal transport).
insert into users (id, email, phone, full_name, email_verified_at) values
  ('a0000000-0000-4000-8000-000000000006', 'ray@demo.harvestrun.app', '+15555550106', 'Ray Ortiz', now())
on conflict (id) do nothing;
insert into user_roles (user_id, role) values ('a0000000-0000-4000-8000-000000000006', 'gig_worker') on conflict do nothing;
insert into worker_profiles (user_id, vehicle_type, vehicle_description, background_status, cooler_status, has_insulated_cooler,
                             cooler_verified_at, labor_status, labor_safety_ack_at, farm_labor_approved, contractor_agreement_at,
                             current_location, location_updated_at, is_online, rating, rating_count) values
  ('a0000000-0000-4000-8000-000000000006', 'pickup_truck', '2018 Ford F-150 + 12 ft stock trailer', 'clear', 'approved', true, now() - interval '20 days',
   'approved', now() - interval '20 days', true, now() - interval '20 days', st_makepoint(-75.82, 39.70)::geography, now(), true, 4.8, 41)
on conflict do nothing;
update worker_profiles set vin = '1FTEW1EP5JFA00006', vehicle_make = 'FORD', vehicle_model = 'F-150', vehicle_year = 2018,
       vehicle_body_class = 'Pickup', vehicle_verified = true,
       checkr_candidate_id = 'seed_candidate_ray', checkr_report_id = 'seed_report_ray', checkr_result = 'clear',
       last_selfie_verified_at = now() - interval '2 days', insurance_policy_number = 'DEMO-AUTO-0006', insurance_expires_at = (current_date + interval '300 days')::date,
       insurance_status = 'approved', license_expires_at = (current_date + interval '4 years')::date, license_status = 'approved'
 where user_id = 'a0000000-0000-4000-8000-000000000006' and vin is null;
update users set w9_status = 'submitted', w9_legal_name = full_name, w9_tax_classification = 'individual', w9_tin_last4 = '0000', w9_signed_at = now()
 where id = 'a0000000-0000-4000-8000-000000000006' and w9_status = 'not_started';

-- ---------------------------------------------------------------------------
-- 0017: 3-tier verification. Seeded workers stand in for people who finished Tier 1 (phone, DOB, government
-- ID, selfie) and Tier 2 (W-9, payouts, emergency contact, GPS, agreement, an approved work track).
-- The Stripe payouts flag is a demo stand-in like the placeholder Checkr ids above.
-- ---------------------------------------------------------------------------
update farms set state_code = 'MD' where id in ('b0000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-000000000002') and state_code is null;
update users set phone_verified_at = coalesce(phone_verified_at, now()), state_code = coalesce(state_code, 'MD'),
       date_of_birth = coalesce(date_of_birth, case id when 'a0000000-0000-4000-8000-000000000004' then date '1991-03-14'
                                                 when 'a0000000-0000-4000-8000-000000000005' then date '1996-08-02' else date '1988-11-21' end),
       stripe_payouts_enabled = true
 where id in ('a0000000-0000-4000-8000-000000000004', 'a0000000-0000-4000-8000-000000000005', 'a0000000-0000-4000-8000-000000000006') and date_of_birth is null;
update worker_profiles set gps_permission_granted = true, gps_permission_at = coalesce(gps_permission_at, now()),
       identity_status = 'approved', identity_doc_type = 'drivers_license',
       emergency_contact_name = coalesce(emergency_contact_name, 'Demo Contact'), emergency_contact_phone = coalesce(emergency_contact_phone, '+15555550199')
 where user_id in ('a0000000-0000-4000-8000-000000000004', 'a0000000-0000-4000-8000-000000000005', 'a0000000-0000-4000-8000-000000000006')
   and not gps_permission_granted;
-- Cached tier flags for the seeded workers (the server recomputes them on every read and claim).
update worker_profiles set tier1_identity_verified = true, tier1_verified_at = coalesce(tier1_verified_at, now()),
       tier2_active_worker = true, tier2_verified_at = coalesce(tier2_verified_at, now()), tier2_missing = '{}'
 where user_id in ('a0000000-0000-4000-8000-000000000004', 'a0000000-0000-4000-8000-000000000005', 'a0000000-0000-4000-8000-000000000006')
   and not tier2_active_worker;
