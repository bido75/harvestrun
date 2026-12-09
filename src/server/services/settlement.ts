// Split payouts. Ledger rows are written inside the business transaction (exactly once, enforced by a
// unique index); the actual Stripe transfers run afterwards and are retried until they succeed.
import { orderSplit, PRICING } from '@/domain/pricing';
import { asService, many, one, type Db } from '../db';
import { log } from '../http';
import * as pay from '../providers/payments';

export const STRIPE_PCT = 0.029;
export const STRIPE_FIXED_CENTS = 30;
export const INSURANCE_RESERVE_RATE = 0.012; // % of food GMV (auto + spoilage)
export const OAI_CENTS_PER_HOUR = 65; // occupational accident insurance on farm shifts

export const stripeFeeCents = (chargedCents: number) => Math.round(chargedCents * STRIPE_PCT) + STRIPE_FIXED_CENTS;

/** Spreadsheet Scenario A/B: platform take minus card processing and insurance reserve. */
export function platformNetForOrder(o: { subtotal_cents: number; service_fee_cents: number; commission_rate: number; charged_cents: number }) {
  const take = Math.round(o.subtotal_cents * o.commission_rate) + o.service_fee_cents;
  const stripe = stripeFeeCents(o.charged_cents);
  const reserve = Math.round(o.subtotal_cents * INSURANCE_RESERVE_RATE);
  return { take, stripe_fee: stripe, insurance_reserve: reserve, net: take - stripe - reserve };
}

/** Spreadsheet Scenario C. */
export function platformNetForShift(workerPayoutCents: number, hours: number) {
  const fee = Math.round(workerPayoutCents * PRICING.LABOR_MARKUP_RATE);
  const billed = workerPayoutCents + fee;
  const stripe = stripeFeeCents(billed);
  const oai = Math.round(hours * OAI_CENTS_PER_HOUR);
  return { take: fee, stripe_fee: stripe, insurance_reserve: oai, net: fee - stripe - oai };
}

async function entry(c: Db, e: { user_id: string | null; kind: string; amount: number; order_id?: string; shift_id?: string; provider: 'stripe' | 'ledger' | 'internal' }) {
  if (e.amount === 0) return;
  await c.query(
    `insert into payout_ledger (user_id, kind, amount_cents, order_id, shift_id, provider, status, settled_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict do nothing`,
    [e.user_id, e.kind, e.amount, e.order_id ?? null, e.shift_id ?? null, e.provider,
     e.provider === 'internal' ? 'settled' : 'pending', e.provider === 'internal' ? new Date() : null],
  );
}

export async function writeOrderLedger(c: Db, orderId: string) {
  const o = await one<{ subtotal_cents: number; delivery_fee_cents: number; pick_fee_cents: number; service_fee_cents: number; tip_cents: number;
    captured_amount_cents: number; payout_commission_rate: number; owner_id: string; driver_id: string; provider: 'stripe' | 'ledger';
    driver_base_guarantee_cents: number | null; batch_guarantee_share_cents: number | null; batch_route_id: string | null }>(
    c,
    `select o.*, f.payout_commission_rate, f.owner_id, p.provider from orders o join farms f on f.id = o.farm_id
       join payments p on p.order_id = o.id where o.id = $1`,
    [orderId],
  );
  // Guarantee snapshotted at checkout, or the order's share of its batch route's guarantee.
  const s = orderSplit({ ...o!, commission_rate: o!.payout_commission_rate, driver_guarantee_cents: (o!.batch_route_id ? o!.batch_guarantee_share_cents : null) ?? o!.driver_base_guarantee_cents });
  const net = platformNetForOrder({ ...o!, commission_rate: o!.payout_commission_rate, charged_cents: o!.captured_amount_cents });
  await entry(c, { user_id: o!.owner_id, kind: 'farmer_payout', amount: s.farmer_payout_cents, order_id: orderId, provider: o!.provider });
  await entry(c, { user_id: o!.driver_id, kind: 'delivery_fee', amount: s.worker_delivery_cents, order_id: orderId, provider: o!.provider });
  await entry(c, { user_id: o!.driver_id, kind: 'tip', amount: s.worker_tip_cents, order_id: orderId, provider: o!.provider });
  await entry(c, { user_id: null, kind: 'platform_commission', amount: s.platform_revenue_cents + s.driver_guarantee_topup_cents - o!.service_fee_cents, order_id: orderId, provider: 'internal' });
  // The platform pays what lifts the driver to the guaranteed floor (already inside the driver's delivery_fee row).
  await entry(c, { user_id: null, kind: 'driver_guarantee_topup', amount: -s.driver_guarantee_topup_cents, order_id: orderId, provider: 'internal' });
  await entry(c, { user_id: null, kind: 'platform_service_fee', amount: o!.service_fee_cents, order_id: orderId, provider: 'internal' });
  await entry(c, { user_id: null, kind: 'sales_tax', amount: s.sales_tax_cents, order_id: orderId, provider: 'internal' });
  await entry(c, { user_id: null, kind: 'stripe_fee', amount: -net.stripe_fee, order_id: orderId, provider: 'internal' });
  await entry(c, { user_id: null, kind: 'insurance_reserve', amount: -net.insurance_reserve, order_id: orderId, provider: 'internal' });
  return s;
}

export async function writeShiftLedger(c: Db, shiftId: string, workerId: string, workerPayout: number, hours: number, provider: 'stripe' | 'ledger') {
  const net = platformNetForShift(workerPayout, hours);
  await entry(c, { user_id: workerId, kind: 'farm_wage', amount: workerPayout, shift_id: shiftId, provider });
  await entry(c, { user_id: null, kind: 'platform_labor_fee', amount: net.take, shift_id: shiftId, provider: 'internal' });
  await entry(c, { user_id: null, kind: 'stripe_fee', amount: -net.stripe_fee, shift_id: shiftId, provider: 'internal' });
  await entry(c, { user_id: null, kind: 'insurance_reserve', amount: -net.insurance_reserve, shift_id: shiftId, provider: 'internal' });
}

/**
 * Push pending payouts to Connect accounts. Safe to call repeatedly (idempotency key per ledger row).
 * Rows stay pending (with last_error) until the recipient finishes Stripe onboarding.
 */
export async function processPendingTransfers(filter: { orderId?: string; shiftId?: string; userId?: string } = {}) {
  const rows = await asService((c) =>
    many<{ id: string; user_id: string; amount_cents: number; kind: string; order_id: string | null; shift_id: string | null; provider: string;
      stripe_account_id: string | null; stripe_payouts_enabled: boolean; charge_id: string | null }>(
      c,
      `select l.*, u.stripe_account_id, u.stripe_payouts_enabled, p.provider_charge_id as charge_id
         from payout_ledger l join users u on u.id = l.user_id
         left join payments p on (p.order_id = l.order_id or p.shift_id = l.shift_id)
        where l.status = 'pending' and l.amount_cents > 0
          and ($1::uuid is null or l.order_id = $1) and ($2::uuid is null or l.shift_id = $2) and ($3::uuid is null or l.user_id = $3)
        order by l.created_at limit 200`,
      [filter.orderId ?? null, filter.shiftId ?? null, filter.userId ?? null],
    ),
  );
  for (const r of rows) {
    try {
      if (r.provider === 'stripe' && (!r.stripe_account_id || !r.stripe_payouts_enabled)) {
        await asService((c) => c.query("update payout_ledger set last_error = 'Recipient has not finished Stripe payout setup' where id = $1", [r.id]));
        continue;
      }
      const t = r.provider === 'stripe'
        ? await pay.transfer({ destination: r.stripe_account_id!, amountCents: r.amount_cents, group: r.order_id ?? r.shift_id!, sourceCharge: r.charge_id, idempotencyKey: `ledger_${r.id}`, description: `HarvestRun ${r.kind.replace('_', ' ')}` })
        : { id: `ledger_tr_${r.id}` };
      await asService((c) => c.query("update payout_ledger set status = 'settled', settled_at = now(), provider_transfer_id = $2, last_error = null where id = $1", [r.id, t.id]));
    } catch (e) {
      log('error', { msg: 'transfer failed', ledger_id: r.id, error: String(e) });
      await asService((c) => c.query('update payout_ledger set last_error = $2 where id = $1', [r.id, String((e as Error).message ?? e).slice(0, 500)]));
    }
  }
  return rows.length;
}
