// Out-of-stock substitutions (MASTER_SPEC module 2). The farm (or the Pick & Deliver worker on a
// hybrid order) proposes a swap, an adjustment or a removal for one line; the order moves to
// substitution_pending and the customer has 10 minutes to approve. A rejection or a timeout drops
// the line (it is never captured, so the customer is not charged for it) and the order continues.
import { priceSubstitution, SUBSTITUTION_WINDOW_MINUTES, type SubstitutionKind } from '@/domain/substitution';
import { serviceFeeCents } from '@/domain/pricing';
import { asService, many, one, type Db } from '../db';
import { conflict, forbidden, invalid, notFound } from '../errors';
import { audit } from '../http';
import * as pay from '../providers/payments';
import { notify } from './notify';

interface LockedOrder {
  id: string; status: string; mode: string; customer_id: string; driver_id: string | null; farm_id: string; owner_id: string; farm_name: string;
  delivery_fee_cents: number; pick_fee_cents: number; tip_cents: number; tax_cents: number; authorized_amount_cents: number;
}

async function lockOrder(c: Db, orderId: string) {
  const o = await one<LockedOrder>(c,
    `select o.id, o.status, o.mode, o.customer_id, o.driver_id, o.farm_id, f.owner_id, f.name as farm_name, o.delivery_fee_cents, o.pick_fee_cents,
            o.tip_cents, o.tax_cents, o.authorized_amount_cents
       from orders o join farms f on f.id = o.farm_id where o.id = $1 for update of o`, [orderId]);
  if (!o) throw notFound('Order');
  return o;
}

export interface ProposeInput { order_item_id: string; kind: SubstitutionKind; substitute_item_id?: string | null; quantity?: number | null; weight_lbs?: number | null; note?: string | null }

export async function propose(userId: string, orderId: string, p: ProposeInput, ip: string) {
  await asService(async (c) => {
    const o = await lockOrder(c, orderId);
    const hybridWorker = o.mode === 'hybrid_pick_deliver' && o.driver_id === userId;
    if (o.owner_id !== userId && !hybridWorker) throw forbidden('Only the farm (or the Pick & Deliver worker) can propose a substitution');
    if (!['pending', 'preparing', 'substitution_pending'].includes(o.status)) throw conflict('Substitutions are only possible before the order is packed');
    const line = await one<{ id: string; item_id: string; quantity: number; unit_price_cents: number; is_variable_weight: boolean; estimated_weight_lbs: number | null;
      final_line_total_cents: number; substitution_status: string; name: string }>(c,
      `select oi.*, i.name from order_items oi join inventory_items i on i.id = oi.item_id where oi.id = $1 and oi.order_id = $2 for update of oi`, [p.order_item_id, orderId]);
    if (!line) throw notFound('Order line');
    if (line.substitution_status !== 'none') throw conflict('This line already had a substitution');
    if (await one(c, 'select 1 from livestock_animals where item_id = $1', [line.item_id])) throw invalid('A chosen animal cannot be substituted. Cancel the order instead so the hold is released.');

    let supplied = { id: line.item_id, name: line.name, unit_price_cents: line.unit_price_cents, is_variable_weight: line.is_variable_weight };
    if (p.kind === 'swap') {
      if (!p.substitute_item_id || p.substitute_item_id === line.item_id) throw invalid('Choose a different item to swap in');
      if (await one(c, 'select 1 from livestock_animals where item_id = $1', [p.substitute_item_id])) throw invalid('A live animal cannot be swapped in; the customer picks their own animal');
      const s = await one<{ id: string; name: string; farm_id: string; unit_price_cents: number; is_variable_weight: boolean; is_available: boolean; archived_at: string | null; stock_quantity: number }>(c,
        'select * from inventory_items where id = $1', [p.substitute_item_id]);
      if (!s || s.farm_id !== o.farm_id || !s.is_available || s.archived_at) throw invalid('That item is not available from this farm');
      if (s.stock_quantity < (p.quantity ?? 1)) throw conflict(`Only ${s.stock_quantity} left of ${s.name}`);
      supplied = s;
    }
    if (p.kind === 'adjust' && !p.weight_lbs && (!p.quantity || p.quantity >= line.quantity)) throw invalid('An adjustment lowers the quantity or sets a new weight');
    let priced;
    try {
      priced = priceSubstitution({ kind: p.kind, unit_price_cents: supplied.unit_price_cents, is_variable_weight: supplied.is_variable_weight, quantity: p.quantity ?? (p.kind === 'adjust' ? line.quantity : 1), weight_lbs: p.weight_lbs });
    } catch (e) { throw invalid((e as Error).message); }

    // The new estimated total must still fit inside the card hold (the hold is never raised).
    const others = await one<{ s: number }>(c, `select coalesce(sum(case when substitution_status = 'proposed' then proposed_line_total_cents else final_line_total_cents end), 0)::int s
                                                  from order_items where order_id = $1 and id <> $2`, [orderId, line.id]);
    const subtotal = others!.s + priced.line_total_cents;
    const total = subtotal + o.delivery_fee_cents + o.pick_fee_cents + serviceFeeCents(subtotal) + o.tip_cents + o.tax_cents;
    if (total > o.authorized_amount_cents) throw invalid(`That swap costs more than the customer's card hold allows (${(o.authorized_amount_cents / 100).toFixed(2)} USD). Offer a smaller amount.`);

    await c.query(
      `update order_items set substitution_status = 'proposed', substitution_kind = $2, substituted_item_id = $3, substitution_note = $4, proposed_quantity = $5,
         proposed_weight_lbs = $6, proposed_unit_price_cents = $7, proposed_line_total_cents = $8, substitution_proposed_by = $9,
         substitution_expires_at = now() + make_interval(mins => $10), original_line_total_cents = final_line_total_cents where id = $1`,
      [line.id, p.kind, p.kind === 'swap' ? supplied.id : null, p.note ?? null, priced.quantity, priced.weight_lbs, priced.unit_price_cents, priced.line_total_cents, userId, SUBSTITUTION_WINDOW_MINUTES]);
    if (o.status !== 'substitution_pending') await c.query("update orders set status = 'substitution_pending' where id = $1", [orderId]);
    await c.query("insert into order_events (order_id, type, actor_id, data) values ($1, 'substitution_proposed', $2, $3)",
      [orderId, userId, JSON.stringify({ order_item_id: line.id, kind: p.kind, substitute: p.kind === 'swap' ? supplied.name : null, line_total_cents: priced.line_total_cents })]);
    const what = p.kind === 'remove' ? `${line.name} is out of stock and would be removed`
      : p.kind === 'swap' ? `${line.name} is out; ${o.farm_name} suggests ${supplied.name} (${(priced.line_total_cents / 100).toFixed(2)} USD)`
      : `${line.name} adjusted to ${priced.weight_lbs ? `${priced.weight_lbs} lb` : `${priced.quantity}`} (${(priced.line_total_cents / 100).toFixed(2)} USD)`;
    await notify(c, o.customer_id, 'substitution', 'Approve a change to your order', `${what}. Reply within ${SUBSTITUTION_WINDOW_MINUTES} minutes or the item is refunded.`, { order_id: orderId, order_item_id: line.id });
    await audit(c, userId, 'order.substitution_proposed', 'order', orderId, { order_item_id: line.id, kind: p.kind }, ip);
  }, userId);
  return pending(orderId);
}

/** Customer decision (or the timeout, with system = true). */
export async function decide(userId: string | null, orderId: string, orderItemId: string, approve: boolean, ip?: string) {
  const result = await asService(async (c) => {
    const o = await lockOrder(c, orderId);
    if (userId && o.customer_id !== userId) throw forbidden('Only the customer can answer this');
    const line = await one<{ id: string; item_id: string; quantity: number; substitution_status: string; substitution_kind: SubstitutionKind; substituted_item_id: string | null;
      proposed_quantity: number | null; proposed_weight_lbs: number | null; proposed_unit_price_cents: number | null; proposed_line_total_cents: number; expired: boolean }>(c,
      `select *, substitution_expires_at < now() as expired from order_items where id = $1 and order_id = $2 for update`, [orderItemId, orderId]);
    if (!line) throw notFound('Order line');
    if (line.substitution_status !== 'proposed') throw conflict('This change was already decided');
    const timedOut = line.expired && approve && !!userId;
    const accept = approve && !timedOut;

    if (accept && line.substitution_kind === 'swap') {
      const dec = await c.query('update inventory_items set stock_quantity = stock_quantity - $2, updated_at = now() where id = $1 and stock_quantity >= $2', [line.substituted_item_id, line.proposed_quantity]);
      if (dec.rowCount !== 1) return { error: 'The substitute just sold out' } as const;
    }
    if (accept) {
      const removal = line.substitution_kind === 'remove';
      await c.query(
        `update order_items set substitution_status = 'approved', substitution_decided_at = now(),
           quantity = coalesce($2, quantity), unit_price_cents = coalesce($3, unit_price_cents), final_line_total_cents = $4,
           final_weight_lbs = coalesce($5, final_weight_lbs), estimated_weight_lbs = coalesce($5, estimated_weight_lbs),
           is_variable_weight = case when $6 then false else is_variable_weight end
         where id = $1`,
        [line.id, removal ? null : line.proposed_quantity, removal ? null : line.proposed_unit_price_cents, line.proposed_line_total_cents,
         line.proposed_weight_lbs, removal || line.proposed_weight_lbs !== null || line.substitution_kind === 'swap']);
    } else {
      await c.query(`update order_items set substitution_status = 'rejected_refunded', substitution_decided_at = now(), final_line_total_cents = 0, is_variable_weight = false where id = $1`, [line.id]);
    }

    const left = await one<{ proposed: number; subtotal: number }>(c,
      `select count(*) filter (where substitution_status = 'proposed')::int as proposed, coalesce(sum(final_line_total_cents) filter (where substitution_status <> 'proposed'), 0)::int as subtotal
         from order_items where order_id = $1`, [orderId]);
    let next = o.status;
    if (left!.proposed === 0) {
      if (left!.subtotal === 0) {
        // Nothing left to deliver: void the hold and close the order.
        const p = await one<{ id: string; provider_intent_id: string }>(c, 'select id, provider_intent_id from payments where order_id = $1', [orderId]);
        if (p) { await pay.cancelHold(p.provider_intent_id); await c.query("update payments set status = 'canceled', updated_at = now() where id = $1", [p.id]); }
        await c.query("update orders set status = 'cancelled', cancelled_at = now(), cancel_reason = 'Every item was unavailable', subtotal_cents = 0, service_fee_cents = 0, driver_id = null where id = $1", [orderId]);
        next = 'cancelled';
      } else {
        await c.query("update orders set status = 'preparing', subtotal_cents = $2, service_fee_cents = $3 where id = $1", [orderId, left!.subtotal, serviceFeeCents(left!.subtotal)]);
        next = 'preparing';
      }
    }
    const outcome = accept ? 'approved' : timedOut || !userId ? 'timed_out_refunded' : 'rejected_refunded';
    await c.query("insert into order_events (order_id, type, actor_id, data) values ($1, 'substitution_decided', $2, $3)", [orderId, userId, JSON.stringify({ order_item_id: line.id, outcome })]);
    const msg = accept ? 'The customer approved the change.' : outcome === 'timed_out_refunded' ? 'No answer in 10 minutes: the item was dropped and refunded.' : 'The customer declined: drop the item; it is refunded.';
    await notify(c, o.owner_id, 'order_update', 'Substitution answered', msg, { order_id: orderId });
    if (o.driver_id && o.mode === 'hybrid_pick_deliver') await notify(c, o.driver_id, 'order_update', 'Substitution answered', msg, { order_id: orderId });
    if (!userId) await notify(c, o.customer_id, 'order_update', 'Item refunded', 'You did not answer in time, so the unavailable item was removed. You are not charged for it.', { order_id: orderId });
    if (next === 'cancelled') await notify(c, o.customer_id, 'order_update', 'Order cancelled', 'Nothing in your order was available. Your card hold was released.', { order_id: orderId });
    await audit(c, userId, `order.substitution_${outcome}`, 'order', orderId, { order_item_id: line.id }, ip);
    return { outcome, status: next, timedOut } as const;
  }, userId ?? undefined);
  if ('error' in result) throw conflict(result.error!);
  if (result.timedOut) throw conflict('The 10-minute window ended, so the item was refunded');
  return { outcome: result.outcome, order_status: result.status, lines: (await pending(orderId)).lines };
}

/** Lines of an order with their substitution state (for the customer prompt and the farm view). */
export async function pending(orderId: string) {
  const lines = await asService((c) => many(c,
    `select oi.id, oi.item_id, i.name, oi.quantity, oi.final_line_total_cents, oi.substitution_status, oi.substitution_kind, oi.substitution_note,
            oi.substituted_item_id, s.name as substitute_name, oi.proposed_quantity, oi.proposed_weight_lbs, oi.proposed_line_total_cents,
            oi.original_line_total_cents, oi.substitution_expires_at
       from order_items oi join inventory_items i on i.id = oi.item_id left join inventory_items s on s.id = oi.substituted_item_id
      where oi.order_id = $1 order by oi.id`, [orderId]));
  return { order_id: orderId, lines };
}

/** Watchdog: auto-refund every proposal older than the window. */
export async function expireSubstitutions() {
  const due = await asService((c) => many<{ order_id: string; id: string }>(c,
    "select order_id, id from order_items where substitution_status = 'proposed' and substitution_expires_at < now() order by substitution_expires_at limit 100"));
  let n = 0;
  for (const d of due) {
    try { await decide(null, d.order_id, d.id, false); n++; } catch { /* decided concurrently */ }
  }
  return n;
}
