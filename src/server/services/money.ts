// Wallet (pending vs settled), reviews, disputes and admin refunds.
import { asService, asUser, many, one } from '../db';
import { conflict, forbidden, invalid, notFound } from '../errors';
import { audit } from '../http';
import * as pay from '../providers/payments';
import { notify } from './notify';
import { taxSummary } from '@/domain/tax';

export async function wallet(userId: string) {
  return asUser(userId, async (c) => {
    const totals = await one<{ pending: number; settled: number; failed: number }>(c,
      `select coalesce(sum(amount_cents) filter (where status = 'pending'), 0)::int as pending,
              coalesce(sum(amount_cents) filter (where status = 'settled'), 0)::int as settled,
              coalesce(sum(amount_cents) filter (where status = 'failed'), 0)::int as failed
         from payout_ledger where user_id = $1`, [userId]);
    const rows = await many(c,
      `select l.id, l.kind, l.amount_cents, l.status, l.provider, l.last_error, l.created_at, l.settled_at, l.order_id, l.shift_id,
              coalesce(f1.name, f2.name) as farm_name, s.title as shift_title
         from payout_ledger l
         left join orders o on o.id = l.order_id left join farms f1 on f1.id = o.farm_id
         left join farm_shifts s on s.id = l.shift_id left join farms f2 on f2.id = s.farm_id
        where l.user_id = $1 order by l.created_at desc limit 200`, [userId]);
    const acct = await one<{ stripe_account_id: string | null; stripe_payouts_enabled: boolean; w9_status: string | null }>(c, 'select stripe_account_id, stripe_payouts_enabled, w9_status from users where id = $1', [userId]);
    // Calendar-year totals for the 1099 summary (worker pay = NEC; farm sales = K).
    const year = new Date().getUTCFullYear();
    const ytd = await many<{ role: 'gig_worker' | 'farmer'; gross: number; tx: number }>(c,
      `select case when kind = 'farmer_payout' then 'farmer' else 'gig_worker' end as role,
              coalesce(sum(amount_cents), 0)::int as gross, count(distinct coalesce(order_id, shift_id))::int as tx
         from payout_ledger where user_id = $1 and status <> 'failed' and kind in ('delivery_fee', 'tip', 'farm_wage', 'farmer_payout', 'reversal')
          and created_at >= make_timestamptz($2, 1, 1, 0, 0, 0, 'UTC') group by 1`, [userId, year]);
    const tax = ytd.map((r) => taxSummary({ year, role: r.role, grossCents: r.gross, transactions: r.tx, w9OnFile: !!acct?.w9_status && acct.w9_status !== 'not_started' }));
    // Instant-wallet split: deliveries, farm shifts and tips (all time, excluding failed transfers).
    const by = await one<{ deliveries: number; shifts: number; tips: number }>(c,
      `select coalesce(sum(amount_cents) filter (where kind = 'delivery_fee'), 0)::int as deliveries,
              coalesce(sum(amount_cents) filter (where kind = 'farm_wage'), 0)::int as shifts,
              coalesce(sum(amount_cents) filter (where kind = 'tip'), 0)::int as tips
         from payout_ledger where user_id = $1 and status <> 'failed'`, [userId]);
    return { ...totals, by_kind: by, entries: rows, payouts_ready: !!acct?.stripe_payouts_enabled, provider: pay.provider(), tax };
  });
}

export async function review(userId: string, orderId: string, r: { target_type: 'farm' | 'worker'; rating: number; comment?: string | null }) {
  return asService(async (c) => {
    const o = await one<{ customer_id: string; status: string; farm_id: string; driver_id: string | null }>(c, 'select customer_id, status, farm_id, driver_id from orders where id = $1', [orderId]);
    if (!o || o.customer_id !== userId) throw notFound('Order');
    if (!['delivered', 'disputed', 'refunded'].includes(o.status)) throw conflict('You can rate after delivery');
    const target = r.target_type === 'farm' ? o.farm_id : o.driver_id;
    if (!target) throw invalid('No driver on this order');
    await c.query(`insert into reviews (order_id, author_id, target_type, target_id, rating, comment) values ($1,$2,$3,$4,$5,$6)
                   on conflict (order_id, author_id, target_type) do update set rating = excluded.rating, comment = excluded.comment`,
      [orderId, userId, r.target_type, target, r.rating, r.comment ?? null]);
    if (r.target_type === 'worker') {
      await c.query(`update worker_profiles w set rating = sub.avg, rating_count = sub.n
                       from (select round(avg(rating)::numeric, 2) avg, count(*)::int n from reviews where target_type = 'worker' and target_id = $1) sub
                      where w.user_id = $1`, [target]);
    }
  }, userId);
}

export async function openDispute(userId: string, d: { order_id?: string; shift_id?: string; category: string; description: string; requested_refund_cents?: number | null }, ip: string) {
  return asService(async (c) => {
    if (d.order_id) {
      const o = await one<{ customer_id: string; status: string; delivered_at: Date | null; captured_amount_cents: number | null; refunded_amount_cents: number; owner_id: string; driver_id: string | null }>(c,
        'select o.*, f.owner_id from orders o join farms f on f.id = o.farm_id where o.id = $1 for update of o', [d.order_id]);
      if (!o) throw notFound('Order');
      if (o.customer_id !== userId) throw forbidden('Only the customer can dispute an order');
      if (o.status !== 'delivered') throw conflict('Disputes can be opened on delivered orders');
      if (o.delivered_at && Date.now() - o.delivered_at.getTime() > 72 * 3600_000) throw conflict('Disputes must be opened within 72 hours of delivery');
      if ((d.requested_refund_cents ?? 0) > (o.captured_amount_cents ?? 0) - o.refunded_amount_cents) throw invalid('That is more than you paid');
      const row = await one<{ id: string }>(c, `insert into disputes (order_id, reporter_id, category, description, requested_refund_cents) values ($1,$2,$3,$4,$5) returning id`,
        [d.order_id, userId, d.category, d.description, d.requested_refund_cents ?? null]);
      await c.query("update orders set status = 'disputed' where id = $1", [d.order_id]);
      await c.query("insert into order_events (order_id, type, actor_id, data) values ($1, 'disputed', $2, $3)", [d.order_id, userId, JSON.stringify({ category: d.category })]);
      await notify(c, o.owner_id, 'dispute', 'Order disputed', d.category.replace(/_/g, ' '), { order_id: d.order_id, dispute_id: row!.id });
      await audit(c, userId, 'dispute.opened', 'dispute', row!.id, { order_id: d.order_id }, ip);
      return row;
    }
    if (d.shift_id) {
      const s = await one<{ worker_id: string | null; owner_id: string }>(c, 'select s.worker_id, f.owner_id from farm_shifts s join farms f on f.id = s.farm_id where s.id = $1', [d.shift_id]);
      if (!s || (s.worker_id !== userId && s.owner_id !== userId)) throw notFound('Shift');
      const row = await one<{ id: string }>(c, `insert into disputes (shift_id, reporter_id, category, description) values ($1,$2,$3,$4) returning id`,
        [d.shift_id, userId, d.category, d.description]);
      await audit(c, userId, 'dispute.opened', 'dispute', row!.id, { shift_id: d.shift_id }, ip);
      return row;
    }
    throw invalid('Choose an order or a shift');
  }, userId);
}

export async function myDisputes(userId: string) {
  return asUser(userId, (c) => many(c, 'select * from disputes where reporter_id = $1 order by created_at desc', [userId]));
}

/**
 * Refund part or all of a captured order. The refund is taken from the farmer's payout first; if that
 * payout already settled, a negative reversal row is booked against the farmer (recovered from future payouts).
 */
export async function refundOrder(adminId: string, orderId: string, amountCents: number, reason: string, ip: string) {
  return asService(async (c) => {
    const o = await one<{ status: string; customer_id: string; captured_amount_cents: number | null; refunded_amount_cents: number; owner_id: string }>(c,
      'select o.*, f.owner_id from orders o join farms f on f.id = o.farm_id where o.id = $1 for update of o', [orderId]);
    if (!o) throw notFound('Order');
    const p = await one<{ id: string; provider_intent_id: string; amount_captured_cents: number; amount_refunded_cents: number }>(c, 'select * from payments where order_id = $1 for update', [orderId]);
    const refundable = (o.captured_amount_cents ?? 0) - o.refunded_amount_cents;
    if (!p || refundable <= 0) throw conflict('Nothing to refund on this order');
    if (amountCents <= 0 || amountCents > refundable) throw invalid(`Refund must be between 0.01 and ${(refundable / 100).toFixed(2)} USD`);
    const n = await one<{ n: number }>(c, 'select count(*)::int n from refunds where payment_id = $1', [p.id]);
    const r = await pay.refund(p.provider_intent_id, amountCents, `refund_${orderId}_${n!.n + 1}`);
    await c.query('insert into refunds (payment_id, amount_cents, reason, provider_refund_id, status, created_by) values ($1,$2,$3,$4,$5,$6)',
      [p.id, amountCents, reason, r.id, r.status, adminId]);
    await c.query('update payments set amount_refunded_cents = amount_refunded_cents + $2, updated_at = now() where id = $1', [p.id, amountCents]);
    const full = amountCents === refundable;
    await c.query(`update orders set refunded_amount_cents = refunded_amount_cents + $2, status = case when $3 and status in ('delivered','disputed','cancelled') then 'refunded'::order_status
                     when status = 'disputed' then 'delivered'::order_status else status end where id = $1`, [orderId, amountCents, full]);
    // Claw back from the farmer: pending payout shrinks; settled payout gets a reversal row.
    const fp = await one<{ id: string; amount_cents: number; status: string }>(c, "select id, amount_cents, status from payout_ledger where order_id = $1 and kind = 'farmer_payout' for update", [orderId]);
    if (fp) {
      const take = Math.min(amountCents, fp.amount_cents);
      if (fp.status === 'pending') await c.query('update payout_ledger set amount_cents = amount_cents - $2 where id = $1', [fp.id, take]);
      else await c.query("insert into payout_ledger (user_id, kind, amount_cents, order_id, provider, status) values ($1, 'reversal', $2, $3, 'internal', 'pending')", [o.owner_id, -take, orderId]);
    }
    await c.query("insert into order_events (order_id, type, actor_id, data) values ($1, 'refunded', $2, $3)", [orderId, adminId, JSON.stringify({ amount_cents: amountCents, reason })]);
    await notify(c, o.customer_id, 'refund', 'Refund issued', `${(amountCents / 100).toFixed(2)} USD back to your card`, { order_id: orderId });
    await notify(c, o.owner_id, 'refund', 'Refund on an order', `${(amountCents / 100).toFixed(2)} USD: ${reason}`, { order_id: orderId });
    await audit(c, adminId, 'order.refunded', 'order', orderId, { amountCents, reason }, ip);
    return { refunded_cents: amountCents, full };
  }, adminId);
}

export async function resolveDispute(adminId: string, disputeId: string, res: { outcome: 'resolved_refund' | 'resolved_no_action' | 'rejected' | 'investigating'; refund_cents?: number; note: string }, ip: string) {
  const d = await asService((c) => one<{ order_id: string | null; status: string; reporter_id: string }>(c, 'select * from disputes where id = $1', [disputeId]));
  if (!d) throw notFound('Dispute');
  if (!['open', 'investigating'].includes(d.status)) throw conflict('Dispute already resolved');
  if (res.outcome === 'resolved_refund') {
    if (!d.order_id || !res.refund_cents) throw invalid('Enter the refund amount');
    await refundOrder(adminId, d.order_id, res.refund_cents, `dispute: ${res.note}`, ip);
  }
  await asService(async (c) => {
    await c.query(`update disputes set status = $2, resolution_note = $3, resolved_by = case when $2 = 'investigating' then null else $4::uuid end,
                     resolved_at = case when $2 = 'investigating' then null else now() end where id = $1`, [disputeId, res.outcome, res.note, adminId]);
    if (d.order_id && res.outcome !== 'investigating' && res.outcome !== 'resolved_refund') {
      await c.query("update orders set status = 'delivered' where id = $1 and status = 'disputed'", [d.order_id]);
    }
    await notify(c, d.reporter_id, 'dispute', 'Dispute update', `${res.outcome.replace(/_/g, ' ')}: ${res.note}`, { dispute_id: disputeId, order_id: d.order_id });
    await audit(c, adminId, 'dispute.' + res.outcome, 'dispute', disputeId, { note: res.note }, ip);
  }, adminId);
}
