-- MASTER_SPEC slice 3: sales tax collected through Stripe Tax is recorded in the ledger as a
-- platform-held liability (remitted to the state), never as revenue.
alter table payout_ledger drop constraint if exists payout_ledger_kind_check;
alter table payout_ledger add constraint payout_ledger_kind_check check (kind in (
  'delivery_fee', 'tip', 'farm_wage', 'farmer_payout', 'platform_commission', 'platform_service_fee',
  'platform_labor_fee', 'stripe_fee', 'insurance_reserve', 'reversal', 'sales_tax'));

-- Substitution decisions are looked up per order.
create index if not exists order_items_order_substitution_idx on order_items (order_id) where substitution_status = 'proposed';
