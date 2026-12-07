-- HarvestRun production schema, part 4: Row-Level Security.
-- The API runs each user request inside a transaction that does
--   set local role harvestrun_api; select set_config('app.user_id', <uid>, true);
-- so these policies apply to every user-scoped query. Server-side jobs (settlement,
-- webhooks, dispatch locks) run as the owning role after the API has authorized them.

do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'harvestrun_api') then
    create role harvestrun_api nologin;
  end if;
end $$;
grant harvestrun_api to current_user;
grant usage on schema public, app to harvestrun_api;
grant execute on all functions in schema app to harvestrun_api;

create or replace function app.has_role(r user_role) returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from user_roles where user_id = app.uid() and role = r)
$$;
create or replace function app.is_admin() returns boolean language sql stable as $$ select app.has_role('admin') $$;
create or replace function app.owns_farm(p_farm uuid) returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from farms where id = p_farm and owner_id = app.uid())
$$;
create or replace function app.can_see_order(p_order uuid) returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from orders o join farms f on f.id = o.farm_id
                  where o.id = p_order and (o.customer_id = app.uid() or o.driver_id = app.uid() or f.owner_id = app.uid()))
         or app.is_admin()
$$;

-- Display names only (no emails/phones) for counterparties.
create or replace view app.user_names as select id, full_name from users;
grant select on app.user_names to harvestrun_api;

alter table users                enable row level security;
alter table user_roles           enable row level security;
alter table sessions             enable row level security;
alter table auth_codes           enable row level security;
alter table customer_profiles    enable row level security;
alter table customer_addresses   enable row level security;
alter table push_tokens          enable row level security;
alter table uploads              enable row level security;
alter table audit_log            enable row level security;
alter table idempotency_keys     enable row level security;
alter table webhook_events       enable row level security;
alter table notifications        enable row level security;
alter table farms                enable row level security;
alter table farm_compliance_docs enable row level security;
alter table worker_profiles      enable row level security;
alter table inventory_items      enable row level security;
alter table orders               enable row level security;
alter table order_items          enable row level security;
alter table order_events         enable row level security;
alter table location_pings       enable row level security;
alter table farm_shifts          enable row level security;
alter table shift_timecards      enable row level security;
alter table payments             enable row level security;
alter table refunds              enable row level security;
alter table payout_ledger        enable row level security;
alter table reviews              enable row level security;
alter table disputes             enable row level security;

grant select, update on users to harvestrun_api;
grant select on user_roles to harvestrun_api;
grant select, insert, update, delete on customer_profiles, customer_addresses, push_tokens to harvestrun_api;
grant select, insert on uploads to harvestrun_api;
grant select on audit_log to harvestrun_api;
grant select, update on notifications to harvestrun_api;
grant select, insert, update on farms, farm_compliance_docs, worker_profiles, inventory_items to harvestrun_api;
grant select, insert, update on orders, order_items, farm_shifts, shift_timecards, disputes to harvestrun_api;
grant select, insert on order_events, location_pings, reviews to harvestrun_api;
grant select on payments, refunds, payout_ledger to harvestrun_api;
grant usage on all sequences in schema public to harvestrun_api;

-- identity
create policy users_self on users for select using (id = app.uid() or app.is_admin());
create policy users_self_update on users for update using (id = app.uid()) with check (id = app.uid());
create policy roles_self on user_roles for select using (user_id = app.uid() or app.is_admin());
create policy customer_profiles_self on customer_profiles for all using (user_id = app.uid()) with check (user_id = app.uid());
create policy addresses_self on customer_addresses for all using (user_id = app.uid()) with check (user_id = app.uid());
create policy push_self on push_tokens for all using (user_id = app.uid()) with check (user_id = app.uid());
create policy uploads_owner on uploads for select using (owner_id = app.uid() or app.is_admin());
create policy uploads_insert on uploads for insert with check (owner_id = app.uid());
create policy audit_admin on audit_log for select using (app.is_admin());
create policy notifications_self on notifications for select using (user_id = app.uid());
create policy notifications_read on notifications for update using (user_id = app.uid()) with check (user_id = app.uid());

-- farms & compliance
create policy farms_read on farms for select using (is_active or owner_id = app.uid() or app.is_admin());
create policy farms_create on farms for insert with check (owner_id = app.uid() and app.has_role('farmer'));
create policy farms_owner_update on farms for update using (owner_id = app.uid() or app.is_admin()) with check (owner_id = app.uid() or app.is_admin());
create policy compliance_owner on farm_compliance_docs for select using (app.owns_farm(farm_id) or app.is_admin());
create policy compliance_submit on farm_compliance_docs for insert with check (app.owns_farm(farm_id) and status = 'pending');
create policy compliance_review on farm_compliance_docs for update using (app.is_admin());

-- workers
create policy workers_self on worker_profiles for select using (user_id = app.uid() or app.is_admin());
create policy workers_create on worker_profiles for insert with check (user_id = app.uid() and app.has_role('gig_worker'));
create policy workers_update on worker_profiles for update using (user_id = app.uid() or app.is_admin()) with check (user_id = app.uid() or app.is_admin());

-- inventory
create policy items_read on inventory_items for select using ((is_available and archived_at is null) or app.owns_farm(farm_id) or app.is_admin());
create policy items_owner_insert on inventory_items for insert with check (app.owns_farm(farm_id));
create policy items_owner_update on inventory_items for update using (app.owns_farm(farm_id)) with check (app.owns_farm(farm_id));

-- orders
create policy orders_parties on orders for select using (
  customer_id = app.uid() or driver_id = app.uid() or app.owns_farm(farm_id) or app.is_admin()
  or (driver_id is null and status in ('pending', 'preparing', 'ready_for_pickup') and app.has_role('gig_worker')));
create policy orders_customer_insert on orders for insert with check (customer_id = app.uid() and app.has_role('customer'));
create policy orders_farmer_update on orders for update using (app.owns_farm(farm_id));
create policy orders_driver_update on orders for update using (driver_id = app.uid());
create policy order_items_read on order_items for select using (exists (select 1 from orders o where o.id = order_id));
create policy order_items_insert on order_items for insert with check (exists (select 1 from orders o where o.id = order_id and o.customer_id = app.uid()));
create policy order_items_farmer on order_items for update using (exists (select 1 from orders o where o.id = order_id and app.owns_farm(o.farm_id)));
create policy order_events_read on order_events for select using (app.can_see_order(order_id));
create policy order_events_write on order_events for insert with check (app.can_see_order(order_id) and actor_id = app.uid());
create policy pings_write on location_pings for insert with check (worker_id = app.uid());
create policy pings_read on location_pings for select using (worker_id = app.uid() or (order_id is not null and app.can_see_order(order_id)));

-- shifts
create policy shifts_farmer on farm_shifts for all using (app.owns_farm(farm_id) or app.is_admin()) with check (app.owns_farm(farm_id) or app.is_admin());
create policy shifts_worker_read on farm_shifts for select using (worker_id = app.uid() or (status = 'open' and app.has_role('gig_worker')));
create policy shifts_worker_update on farm_shifts for update using (worker_id = app.uid());
create policy timecards_worker on shift_timecards for all using (worker_id = app.uid()) with check (worker_id = app.uid());
create policy timecards_farmer on shift_timecards for select using (exists (select 1 from farm_shifts s where s.id = shift_id and app.owns_farm(s.farm_id)) or app.is_admin());
create policy timecards_farmer_update on shift_timecards for update using (exists (select 1 from farm_shifts s where s.id = shift_id and app.owns_farm(s.farm_id)));

-- money (read-only to users; written by the settlement engine)
create policy payments_read on payments for select using (payer_id = app.uid() or (order_id is not null and app.can_see_order(order_id)) or app.is_admin());
create policy refunds_read on refunds for select using (app.is_admin() or exists (select 1 from payments p where p.id = payment_id and p.payer_id = app.uid()));
create policy ledger_read on payout_ledger for select using (user_id = app.uid() or app.is_admin());

-- trust & safety
create policy reviews_read on reviews for select using (true);
create policy reviews_write on reviews for insert with check (author_id = app.uid() and app.can_see_order(order_id));
create policy disputes_read on disputes for select using (
  reporter_id = app.uid() or app.is_admin()
  or (order_id is not null and app.can_see_order(order_id))
  or (shift_id is not null and exists (select 1 from farm_shifts s where s.id = shift_id and (s.worker_id = app.uid() or app.owns_farm(s.farm_id)))));
create policy disputes_open on disputes for insert with check (reporter_id = app.uid() and status = 'open');
create policy disputes_admin on disputes for update using (app.is_admin());
