// Stripe webhook handling. Events are verified, de-duplicated in webhook_events, then applied.
import type Stripe from 'stripe';
import { asService, one } from '../db';
import { log } from '../http';
import { verifyWebhook, describePaymentMethod } from '../providers/payments';
import { notify } from './notify';
import { processPendingTransfers } from './settlement';

export async function handleStripe(raw: string, signature: string | null) {
  const event = verifyWebhook(raw, signature);
  const fresh = await asService((c) => one(c,
    `insert into webhook_events (id, type, payload) values ($1, $2, $3) on conflict do nothing returning id`,
    [event.id, event.type, raw]));
  if (!fresh) return { duplicate: true };
  try {
    await apply(event);
    await asService((c) => c.query("update webhook_events set processed_at = now(), attempts = attempts + 1 where id = $1", [event.id]));
  } catch (e) {
    await asService((c) => c.query("update webhook_events set last_error = $2, attempts = attempts + 1 where id = $1", [event.id, String(e).slice(0, 1000)]));
    // Let Stripe retry: remove the dedupe row so the retry is processed.
    await asService((c) => c.query("delete from webhook_events where id = $1 and processed_at is null", [event.id]));
    throw e;
  }
  return { received: true };
}

async function apply(event: Stripe.Event) {
  switch (event.type) {
    case 'payment_intent.amount_capturable_updated': {
      const pi = event.data.object;
      await asService(async (c) => {
        const p = await one<{ order_id: string | null }>(c, `update payments set status = 'requires_capture', updated_at = now() where provider_intent_id = $1 and status in ('requires_action','processing','requires_confirmation') returning order_id`, [pi.id]);
        if (p?.order_id) {
          await c.query("insert into order_events (order_id, type, data) values ($1, 'payment_authorized', $2)", [p.order_id, JSON.stringify({ amount_capturable: pi.amount_capturable })]);
          const f = await one<{ owner_id: string }>(c, 'select f.owner_id from orders o join farms f on f.id = o.farm_id where o.id = $1', [p.order_id]);
          if (f) await notify(c, f.owner_id, 'new_order', 'Payment confirmed', 'You can start preparing the order', { order_id: p.order_id });
        }
      });
      return;
    }
    case 'payment_intent.succeeded': {
      const pi = event.data.object;
      await asService((c) => c.query(
        `update payments set status = 'succeeded', amount_captured_cents = greatest(amount_captured_cents, $2), provider_charge_id = coalesce(provider_charge_id, $3), updated_at = now()
          where provider_intent_id = $1`, [pi.id, pi.amount_received, typeof pi.latest_charge === 'string' ? pi.latest_charge : pi.latest_charge?.id ?? null]));
      return;
    }
    case 'payment_intent.canceled': {
      const pi = event.data.object;
      await asService(async (c) => {
        const p = await one<{ order_id: string | null }>(c, "update payments set status = 'canceled', updated_at = now() where provider_intent_id = $1 returning order_id", [pi.id]);
        if (!p?.order_id) return;
        // A hold that expired or was voided outside our flow: cancel the order if it never shipped.
        const o = await one<{ customer_id: string; status: string }>(c, "select customer_id, status from orders where id = $1 for update", [p.order_id]);
        if (o && ['pending', 'preparing'].includes(o.status)) {
          await c.query("update orders set status = 'cancelled', cancelled_at = now(), cancel_reason = 'Card authorization expired or was cancelled', driver_id = null where id = $1", [p.order_id]);
          await c.query(`update inventory_items i set stock_quantity = i.stock_quantity + oi.quantity from order_items oi where oi.order_id = $1 and oi.item_id = i.id`, [p.order_id]);
          await c.query("insert into order_events (order_id, type, data) values ($1, 'cancelled', $2)", [p.order_id, JSON.stringify({ reason: pi.cancellation_reason })]);
          await notify(c, o.customer_id, 'order_update', 'Order cancelled', 'The card authorization was cancelled; you were not charged.', { order_id: p.order_id });
        }
      });
      return;
    }
    case 'payment_intent.payment_failed': {
      const pi = event.data.object;
      await asService((c) => c.query("update payments set status = 'failed', last_error = $2, updated_at = now() where provider_intent_id = $1", [pi.id, pi.last_payment_error?.message ?? 'failed']));
      return;
    }
    case 'charge.refunded': {
      const ch = event.data.object;
      const intent = typeof ch.payment_intent === 'string' ? ch.payment_intent : ch.payment_intent?.id;
      if (!intent) return;
      await asService(async (c) => {
        await c.query('update payments set amount_refunded_cents = greatest(amount_refunded_cents, $2), updated_at = now() where provider_intent_id = $1', [intent, ch.amount_refunded]);
        await c.query(`update refunds r set status = 'succeeded' from payments p where p.id = r.payment_id and p.provider_intent_id = $1 and r.status = 'pending'`, [intent]);
      });
      return;
    }
    case 'account.updated': {
      const a = event.data.object;
      const u = await asService((c) => one<{ id: string }>(c,
        `update users set stripe_charges_enabled = $2, stripe_payouts_enabled = $3, stripe_details_submitted = $4 where stripe_account_id = $1 returning id`,
        [a.id, !!a.charges_enabled, !!a.payouts_enabled, !!a.details_submitted]));
      // Anything that was waiting for this account can now be paid.
      if (u && a.payouts_enabled) await processPendingTransfers({ userId: u.id });
      return;
    }
    case 'transfer.created': {
      const t = event.data.object;
      await asService((c) => c.query("update payout_ledger set status = 'settled', settled_at = coalesce(settled_at, now()) where provider_transfer_id = $1", [t.id]));
      return;
    }
    case 'transfer.reversed': {
      const t = event.data.object;
      await asService((c) => c.query("update payout_ledger set status = 'reversed' where provider_transfer_id = $1", [t.id]));
      return;
    }
    case 'checkout.session.completed': {
      // Setup-mode Checkout: save the collected card as the customer's default.
      const s = event.data.object;
      if (s.mode !== 'setup' || !s.setup_intent || !s.metadata?.user_id) return;
      const { stripe } = await import('../providers/payments');
      const si = await stripe().setupIntents.retrieve(typeof s.setup_intent === 'string' ? s.setup_intent : s.setup_intent.id);
      const pm = typeof si.payment_method === 'string' ? si.payment_method : si.payment_method?.id;
      if (!pm) return;
      const label = await describePaymentMethod(pm);
      await asService((c) => c.query(
        `insert into customer_profiles (user_id, default_payment_method, payment_method_label) values ($1, $2, $3)
         on conflict (user_id) do update set default_payment_method = excluded.default_payment_method, payment_method_label = excluded.payment_method_label`,
        [s.metadata!.user_id, pm, label]));
      return;
    }
    default:
      log('info', { msg: 'stripe event ignored', type: event.type });
  }
}
