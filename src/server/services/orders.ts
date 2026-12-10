// Customer checkout and the farmer side of an order: quote, place (one transaction with an
// authorized manual-capture hold), prep, weigh + capture + QR, dispatch, cancel/refund.
import { quoteOrder, orderSplit, estimatedLineCents, finalLineCents, serviceFeeCents, billableDressedLbs, estimatedDressedLbs, processingFeeCents, LIVESTOCK, PRICING, type LivestockFulfillment, type Mode } from '@/domain/pricing';
import { billOfSaleStatement, type CutSheet } from '@/domain/livestock';
import { calculateDriverGuaranteedPayout, calculateCustomerDeliveryFee, singleDeliveryMinutes } from '@/domain/delivery-pricing';
import { peakFor } from './delivery-pricing';
import { cancellationFee } from '@/domain/cancellation';
import { MAX_COLD_CHAIN_TEMP_F } from '@/domain/guardrails';
import { checkFinalization, orderLabel, type PickupManifest } from '@/domain/pickup';
import { calculateTax } from '../providers/tax';
import { asService, asUser, geoJson, many, one, point, type Db } from '../db';
import { conflict, forbidden, HttpError, invalid, notFound } from '../errors';
import { audit, log } from '../http';
import * as maps from '../providers/maps';
import * as pay from '../providers/payments';
import { notify, notifyMany } from './notify';
import { mintPickupToken } from '../pickup-qr';
import { processPendingTransfers } from './settlement';

export interface CartLine { item_id: string; quantity: number }
export interface CheckoutInput {
  farm_id: string;
  mode: Mode;
  lines: CartLine[];
  address_id?: string;
  address?: string;
  location?: { lat: number; lng: number };
  delivery_notes?: string | null;
  tip_cents: number;
  batch_date?: string; // YYYY-MM-DD for scheduled batch
  /** Required when the cart holds a live animal. */
  livestock?: { fulfillment: LivestockFulfillment; bill_of_sale_accepted: true; cut_sheets: ({ item_id: string } & CutSheet)[] };
}

type CheckoutItem = { id: string; farm_id: string; name: string; category: string; unit_price_cents: number; is_variable_weight: boolean; estimated_weight_lbs: number | null;
  requires_cold_chain: boolean; stock_quantity: number; is_available: boolean; archived_at: string | null; prep_lead_minutes: number;
  is_animal: boolean; ear_tag: string | null; animal_status: string | null; live_weight_lbs: number | null; dressed_yield_pct: number | null;
  allows_butcher_delivery: boolean | null; allows_live_pickup: boolean | null };

const DISPATCH_RADIUS_MILES = 15;

async function loadCheckout(c: Db, userId: string, input: CheckoutInput) {
  const farm = await one<{ id: string; name: string; owner_id: string; is_active: boolean; onboarding_status: string; suspended_at: string | null; supports_express: boolean; supports_batch: boolean; supports_hybrid_pick: boolean;
    service_radius_miles: number; location: { lat: number; lng: number } }>(
    c, `select id, name, owner_id, is_active, onboarding_status, suspended_at, supports_express, supports_batch, supports_hybrid_pick, service_radius_miles, ${geoJson('location')} as location from farms where id = $1`,
    [input.farm_id],
  );
  if (!farm || !farm.is_active) throw notFound('Farm');
  if (farm.suspended_at) throw invalid(`${farm.name} is not taking orders right now`);
  if (farm.onboarding_status !== 'approved') throw invalid(`${farm.name} is not taking orders yet (compliance review in progress)`);
  const supported = { express_delivery: farm.supports_express, scheduled_batch: farm.supports_batch, hybrid_pick_deliver: farm.supports_hybrid_pick }[input.mode];
  if (!supported) throw invalid(`${farm.name} does not offer this fulfillment mode`);

  let dest: { address: string; lat: number; lng: number };
  if (input.address_id) {
    const a = await one<{ address: string; loc: { lat: number; lng: number } }>(
      c, `select address, ${geoJson('location')} as loc from customer_addresses where id = $1 and user_id = $2`, [input.address_id, userId]);
    if (!a) throw notFound('Address');
    dest = { address: a.address, ...a.loc };
  } else if (input.address && input.location) {
    dest = { address: input.address, ...input.location };
  } else throw invalid('Choose a delivery address');

  const ids = input.lines.map((l) => l.item_id);
  if (new Set(ids).size !== ids.length) throw invalid('Each item can appear once in the cart');
  const items = await many<CheckoutItem>(
    c, `select i.*, la.item_id is not null as is_animal, la.ear_tag, la.status as animal_status, la.live_weight_lbs::float8 as live_weight_lbs,
              la.dressed_yield_pct::float8 as dressed_yield_pct, la.allows_butcher_delivery, la.allows_live_pickup
         from inventory_items i left join livestock_animals la on la.item_id = i.id where i.id = any($1::uuid[])`, [ids]);
  const fulfillment = input.livestock?.fulfillment ?? null;
  const lines = input.lines.map((l) => {
    const it = items.find((i) => i.id === l.item_id);
    if (!it || it.farm_id !== farm.id || !it.is_available || it.archived_at) throw invalid('An item in your cart is no longer available', { item_id: l.item_id });
    if (!it.is_animal) {
      if (it.stock_quantity < l.quantity) throw conflict(`Only ${it.stock_quantity} left of ${it.name}`);
      return { item: it, quantity: l.quantity, animal: null };
    }
    // One specific animal, chosen by ear tag.
    if (l.quantity !== 1) throw invalid('Each animal is one specific animal (quantity 1)', { item_id: l.item_id });
    if (it.animal_status !== 'available' || it.stock_quantity < 1) throw conflict(`Animal #${it.ear_tag} was just reserved by another buyer`);
    if (!fulfillment) throw invalid('Choose butchering & delivery or live pickup for your animal', { item_id: l.item_id });
    if (fulfillment === 'butcher_delivery' && !it.allows_butcher_delivery) throw invalid(`#${it.ear_tag} is offered for live pickup only`);
    if (fulfillment === 'live_pickup' && !it.allows_live_pickup) throw invalid(`#${it.ear_tag} is offered butchered only`);
    const sheet = input.livestock!.cut_sheets.find((x) => x.item_id === it.id) ?? null;
    if (fulfillment === 'butcher_delivery' && !sheet) throw invalid(`Fill in the cut sheet for #${it.ear_tag}`, { item_id: it.id });
    const est = estimatedDressedLbs(it.live_weight_lbs!, it.dressed_yield_pct!);
    return { item: it, quantity: 1, animal: { ear_tag: it.ear_tag!, est_dressed_lbs: fulfillment === 'butcher_delivery' ? est : null, live_weight_lbs: it.live_weight_lbs!,
      cut_sheet: fulfillment === 'butcher_delivery' ? { cuts: sheet!.cuts, keep_offal: sheet!.keep_offal, notes: sheet!.notes ?? null } : null } };
  });
  const animals = lines.filter((l) => l.animal);
  if (fulfillment && !animals.length) throw invalid('Butchering and live pickup only apply to a live animal');
  if (fulfillment === 'live_pickup') {
    if (animals.length !== lines.length) throw invalid('A live-animal pickup carries only animals. Order meat or produce separately.');
    if (input.mode !== 'express_delivery') throw invalid('Live animals are hauled on demand (express) only');
  }
  if (animals.length && input.mode === 'hybrid_pick_deliver') throw invalid('Pick & Deliver is for produce; choose express or batch delivery for an animal');
  return { farm, dest, lines, fulfillment: animals.length ? fulfillment : null };
}

/** Price with real road miles (Mapbox when configured, otherwise a labelled estimate). */
export async function quote(userId: string, input: CheckoutInput) {
  const { farm, dest, lines, fulfillment } = await asUser(userId, (c) => loadCheckout(c, userId, input));
  const r = await maps.route(farm.location, dest);
  if (r.miles > Number(farm.service_radius_miles) + 5) throw invalid(`${farm.name} delivers within ${farm.service_radius_miles} miles; this address is ${r.miles} road miles away`);
  const priced = lines.map((l) => ({ unit_price_cents: l.item.unit_price_cents, quantity: l.quantity, is_variable_weight: l.item.is_variable_weight && !l.animal,
    estimated_weight_lbs: l.animal ? null : l.item.estimated_weight_lbs, processing_dressed_lbs: l.animal?.est_dressed_lbs ?? null }));
  const live_haul = fulfillment === 'live_pickup';
  // On-demand delivery carries the zone's peak multiplier; Neighborhood Batch never surges.
  const peak = await peakFor(farm.location);
  const onDemand = input.mode !== 'scheduled_batch';
  const multiplier = onDemand ? peak.multiplier : 1;
  const pre = quoteOrder({ lines: priced, mode: input.mode, miles: r.miles, tip_cents: input.tip_cents, live_haul, multiplier });
  const tax = await calculateTax({
    lines: lines.map((l, i) => ({ reference: l.item.id, amount_cents: estimatedLineCents(priced[i]) })),
    shipping_cents: pre.delivery_fee_cents + pre.pick_fee_cents, address: dest.address,
  });
  const q = quoteOrder({ lines: priced, mode: input.mode, miles: r.miles, tip_cents: input.tip_cents, tax_cents: tax.tax_cents, live_haul, multiplier });
  // Driver's guaranteed floor for this order on its own. A batch order's guarantee is replaced by its
  // share of the route guarantee once the loop is planned.
  const est_route_minutes = singleDeliveryMinutes(r.minutes);
  const driver = calculateDriverGuaranteedPayout({ mode: input.mode, estMinutes: est_route_minutes, totalMiles: r.miles, stopsCount: 1,
    isPeakActive: onDemand && peak.isPeakActive, tipsCents: q.tip_cents });
  // Side-by-side prices for every fulfillment mode the farm offers (the UI hides the ones a cart can't use).
  const delivery_options = ([['express_delivery', farm.supports_express], ['scheduled_batch', farm.supports_batch], ['hybrid_pick_deliver', farm.supports_hybrid_pick]] as const)
    .filter(([, ok]) => ok)
    .map(([m]) => ({ mode: m, delivery_fee_cents: calculateCustomerDeliveryFee({ mode: m, miles: r.miles, multiplier: m === 'scheduled_batch' ? 1 : peak.multiplier }),
      pick_fee_cents: m === 'hybrid_pick_deliver' ? PRICING.HYBRID_PICK_FEE_CENTS : 0,
      multiplier: m === 'scheduled_batch' ? 1 : peak.multiplier, is_peak: m !== 'scheduled_batch' && peak.isPeakActive }));
  const prep = Math.max(...lines.map((l) => (!l.animal ? l.item.prep_lead_minutes : fulfillment === 'butcher_delivery' ? LIVESTOCK.BUTCHER_LEAD_MINUTES : LIVESTOCK.LIVE_PICKUP_LEAD_MINUTES)));
  const processing = lines.reduce((s, l) => s + (l.animal?.est_dressed_lbs ? processingFeeCents(l.animal.est_dressed_lbs) : 0), 0);
  return { ...q, tax_source: tax.source, distance_miles: r.miles, distance_source: r.source, eta_minutes: prep + r.minutes,
    // Butchered meat travels cold; a live animal does not ride in a cooler.
    requires_cold_chain: lines.some((l) => (l.animal ? fulfillment === 'butcher_delivery' : l.item.requires_cold_chain)),
    total_estimated_weight_lbs: lines.reduce((s, l) => s + (l.animal ? (l.animal.est_dressed_lbs ?? l.animal.live_weight_lbs) : (l.item.estimated_weight_lbs ?? 1) * l.quantity), 0),
    livestock_fulfillment: fulfillment, requires_livestock_hauler: live_haul, processing_fee_cents: processing, haul_fee_cents: live_haul ? LIVESTOCK.LIVE_HAUL_FEE_CENTS : 0,
    pricing: { multiplier, is_peak: onDemand && peak.isPeakActive, peak_window: onDemand ? peak.window : null, breakdown: onDemand ? peak.breakdown : null },
    delivery_options,
    driver_guarantee: { base_guarantee_cents: driver.baseGuaranteeCents, rush_bonus_cents: driver.rushBonusCents, est_route_minutes },
    farm, dest, lines };
}

function batchWindow(dateStr?: string) {
  const d = dateStr ? new Date(`${dateStr}T00:00:00`) : new Date();
  if (!dateStr && d.getHours() >= PRICING.BATCH_WINDOW.startHour - 2) d.setDate(d.getDate() + 1);
  const start = new Date(d); start.setHours(PRICING.BATCH_WINDOW.startHour, 0, 0, 0);
  const end = new Date(d); end.setHours(PRICING.BATCH_WINDOW.endHour, 0, 0, 0);
  if (start.getTime() < Date.now()) throw invalid('Pick a batch day in the future');
  return { start, end };
}

/**
 * Place an order: authorize the card hold (estimate + 15% weight buffer), then create the order, its
 * lines, the payment record and the stock decrement in one transaction. A failed transaction voids the hold.
 */
export async function placeOrder(userId: string, input: CheckoutInput, idempotencyKey: string, ip: string) {
  const existing = await asUser(userId, (c) => one<{ id: string }>(c, 'select id from orders where customer_id = $1 and idempotency_key = $2', [userId, idempotencyKey]));
  if (existing) return getOrder(userId, existing.id);

  const q = await quote(userId, input);
  const window = input.mode === 'scheduled_batch' ? batchWindow(input.batch_date) : null;
  const customer = await asService((c) => one<{ email: string; full_name: string; stripe_customer_id: string | null; default_payment_method: string | null }>(
    c, 'select u.email, u.full_name, u.stripe_customer_id, p.default_payment_method from users u left join customer_profiles p on p.user_id = u.id where u.id = $1', [userId]));
  const pm = customer?.default_payment_method ?? null;
  if (!pm || (pay.provider() === 'stripe' && !pm.startsWith('pm_'))) throw new HttpError(402, 'Add a payment method before placing an order', 'payment_method_required');

  const hold = await pay.authorizeHold({
    amountCents: q.authorized_amount_cents,
    customerId: customer!.stripe_customer_id,
    paymentMethod: pm,
    description: `HarvestRun order from ${q.farm.name}`,
    metadata: { customer_id: userId, farm_id: q.farm.id, idempotency_key: idempotencyKey },
    idempotencyKey: `order_hold_${userId}_${idempotencyKey}`,
  });
  if (hold.status === 'requires_payment_method') throw new HttpError(402, 'Your card was declined', 'card_declined');
  const earTags = q.lines.filter((l) => l.animal).map((l) => l.animal!.ear_tag);
  const billOfSale = q.livestock_fulfillment ? {
    buyer_name: customer!.full_name, buyer_address: q.dest.address, farm_name: q.farm.name, ear_tags: earTags, fulfillment: q.livestock_fulfillment,
    accepted_at: new Date().toISOString(), accepted_ip: ip,
    statement: billOfSaleStatement({ buyer_name: customer!.full_name, buyer_address: q.dest.address, farm_name: q.farm.name, ear_tags: earTags, fulfillment: q.livestock_fulfillment }),
  } : null;

  try {
    const orderId = await asService(async (c) => {
      const o = await one<{ id: string }>(
        c,
        `insert into orders (customer_id, farm_id, mode, delivery_address, delivery_location, delivery_notes, scheduled_window_start, scheduled_window_end,
            subtotal_cents, delivery_fee_cents, pick_fee_cents, service_fee_cents, tip_cents, tax_cents, tax_source, authorized_amount_cents, distance_miles, distance_source, eta_minutes,
            requires_cold_chain, total_estimated_weight_lbs, idempotency_key, livestock_fulfillment, requires_livestock_hauler, bill_of_sale,
            pricing_multiplier, pricing_breakdown, driver_base_guarantee_cents, driver_rush_bonus_cents, est_route_minutes)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30) returning id`,
        [userId, q.farm.id, input.mode, q.dest.address, point(q.dest.lng, q.dest.lat), input.delivery_notes ?? null, window?.start ?? null, window?.end ?? null,
         q.subtotal_cents, q.delivery_fee_cents, q.pick_fee_cents, q.service_fee_cents, q.tip_cents, q.tax_cents, q.tax_source, q.authorized_amount_cents, q.distance_miles, q.distance_source,
         q.eta_minutes, q.requires_cold_chain, q.total_estimated_weight_lbs, idempotencyKey, q.livestock_fulfillment, q.requires_livestock_hauler, billOfSale ? JSON.stringify(billOfSale) : null,
         q.pricing.multiplier, q.pricing.breakdown ? JSON.stringify({ ...q.pricing.breakdown, window: q.pricing.peak_window }) : null,
         q.driver_guarantee.base_guarantee_cents, q.driver_guarantee.rush_bonus_cents, q.driver_guarantee.est_route_minutes],
      );
      for (const l of q.lines) {
        if (l.animal) {
          const est = l.animal.est_dressed_lbs;
          const fee = est ? processingFeeCents(est) : 0;
          await c.query(
            `insert into order_items (order_id, item_id, quantity, unit_price_cents, is_variable_weight, estimated_weight_lbs, final_line_total_cents,
                cut_sheet, processing_fee_cents, est_dressed_weight_lbs, animal_price_cents) values ($1,$2,1,$3,false,null,$4,$5,$6,$7,$3)`,
            [o!.id, l.item.id, l.item.unit_price_cents, l.item.unit_price_cents + fee, l.animal.cut_sheet ? JSON.stringify(l.animal.cut_sheet) : null, fee, est]);
          // The ear tag is locked to this buyer; a second buyer racing for it gets a clean conflict.
          const res = await c.query(`update livestock_animals set status = 'reserved', reserved_order_id = $2, updated_at = now() where item_id = $1 and status = 'available'`, [l.item.id, o!.id]);
          if (res.rowCount !== 1) throw conflict(`Animal #${l.animal.ear_tag} was just reserved by another buyer`);
          const dec = await c.query('update inventory_items set stock_quantity = 0, updated_at = now() where id = $1 and stock_quantity >= 1', [l.item.id]);
          if (dec.rowCount !== 1) throw conflict(`Animal #${l.animal.ear_tag} was just reserved by another buyer`);
          continue;
        }
        const est = l.item.is_variable_weight ? (l.item.estimated_weight_lbs ?? 0) * l.quantity : null;
        await c.query(
          `insert into order_items (order_id, item_id, quantity, unit_price_cents, is_variable_weight, estimated_weight_lbs, final_line_total_cents)
           values ($1,$2,$3,$4,$5,$6,$7)`,
          [o!.id, l.item.id, l.quantity, l.item.unit_price_cents, l.item.is_variable_weight, est,
           l.item.is_variable_weight ? Math.round(l.item.unit_price_cents * est!) : l.item.unit_price_cents * l.quantity],
        );
        const dec = await c.query('update inventory_items set stock_quantity = stock_quantity - $2, updated_at = now() where id = $1 and stock_quantity >= $2', [l.item.id, l.quantity]);
        if (dec.rowCount !== 1) throw conflict(`${l.item.name} just sold out`);
      }
      await c.query(
        `insert into payments (order_id, payer_id, provider, provider_intent_id, status, amount_authorized_cents) values ($1,$2,$3,$4,$5,$6)`,
        [o!.id, userId, hold.provider, hold.intentId, hold.status, q.authorized_amount_cents],
      );
      await c.query(`insert into order_events (order_id, type, actor_id, data) values ($1, 'placed', $2, $3)`,
        [o!.id, userId, JSON.stringify({ authorized_cents: q.authorized_amount_cents, hold_buffer_cents: q.hold_buffer_cents, distance_source: q.distance_source,
          ...(billOfSale ? { livestock_fulfillment: q.livestock_fulfillment, ear_tags: earTags, bill_of_sale_accepted_at: billOfSale.accepted_at } : {}) })]);
      await notify(c, q.farm.owner_id, 'new_order', earTags.length ? 'Animal sold' : 'New order',
        earTags.length ? `${earTags.map((t) => `#${t}`).join(', ')} · ${q.livestock_fulfillment === 'butcher_delivery' ? 'butcher & cold-chain delivery' : 'live pickup'}` : `${q.lines.length} item(s), ${input.mode.replace(/_/g, ' ')}`, { order_id: o!.id });
      await audit(c, userId, 'order.placed', 'order', o!.id, { total: q.total_cents }, ip);
      return o!.id;
    }, userId);
    const order = await getOrder(userId, orderId);
    return { ...order, payment_action: hold.status === 'requires_action' ? { client_secret: hold.clientSecret } : null };
  } catch (e) {
    await pay.cancelHold(hold.intentId).catch((err) => log('error', { msg: 'failed to void hold after order error', intent: hold.intentId, error: String(err) }));
    throw e;
  }
}

const ORDER_COLS = `o.id, o.order_number, o.customer_id, o.farm_id, o.driver_id, o.status, o.mode, o.delivery_address, ${geoJson('o.delivery_location')} as delivery_location, o.delivery_notes,
  o.scheduled_window_start, o.scheduled_window_end, o.subtotal_cents, o.delivery_fee_cents, o.pick_fee_cents, o.service_fee_cents, o.tip_cents, o.tax_cents, o.tax_source, o.cancellation_fee_cents, o.batch_route_id, o.route_eta_at,
  o.authorized_amount_cents, o.captured_amount_cents, o.refunded_amount_cents, o.distance_miles, o.distance_source, o.eta_minutes, o.requires_cold_chain,
  o.total_estimated_weight_lbs, o.pickup_temperature_f, o.cooler_photo_upload_id, o.delivery_photo_upload_id, o.claim_expires_at, o.claim_acknowledged_at,
  case when o.driver_location is null then null else ${geoJson('o.driver_location')} end as driver_location, o.driver_location_at,
  o.ready_at, o.picked_up_at, o.delivered_at, o.cancelled_at, o.cancel_reason, o.created_at, o.livestock_fulfillment, o.requires_livestock_hauler, o.bill_of_sale,
  o.package_count, o.farmer_verified_temp_f::float8 as farmer_verified_temp_f, o.pickup_crosscheck,
  f.name as farm_name, f.address as farm_address, f.pickup_instructions, ${geoJson('f.location')} as farm_location, f.owner_id as farm_owner_id,
  cu.full_name as customer_name, dr.full_name as driver_name`;

const ANIMAL_COLS = `la.ear_tag, la.species, la.breed, la.slaughter_path, la.live_weight_lbs::float8 as live_weight_lbs`;

export async function getOrder(userId: string, orderId: string) {
  return asUser(userId, async (c) => {
    const o = await one<Record<string, unknown> & { farm_owner_id: string; customer_id: string; driver_id: string | null; status: string }>(
      c,
      `select ${ORDER_COLS}, o.pickup_qr_token from orders o join farms f on f.id = o.farm_id
         left join app.user_names cu on cu.id = o.customer_id left join app.user_names dr on dr.id = o.driver_id where o.id = $1`,
      [orderId],
    );
    if (!o) throw notFound('Order');
    const isFarmer = o.farm_owner_id === userId;
    const isAdmin = !!(await one(c, 'select app.is_admin() as a').then((r) => (r as { a: boolean }).a));
    // Workers can see dispatchable orders in their feed (a redacted projection), but not the full record until they claim it.
    if (!isFarmer && !isAdmin && o.customer_id !== userId && o.driver_id !== userId) throw notFound('Order');
    // The QR secret is shown to the farmer only; the driver must scan it at the farm.
    if (!isFarmer) delete o.pickup_qr_token;
    // One connection: queries run sequentially.
    const items = await many(c, `select oi.*, i.name, i.emoji, i.unit, i.category, s.name as substitute_name, s.emoji as substitute_emoji, ${ANIMAL_COLS}
       from order_items oi join inventory_items i on i.id = oi.item_id left join inventory_items s on s.id = oi.substituted_item_id
       left join livestock_animals la on la.item_id = oi.item_id where oi.order_id = $1 order by i.name`, [orderId]);
    const events = await many(c, 'select id, type, actor_id, data, created_at from order_events where order_id = $1 order by id', [orderId]);
    const payment = await one(c, 'select provider, status, amount_authorized_cents, amount_captured_cents, amount_refunded_cents from payments where order_id = $1', [orderId]);
    const reviews = await many(c, 'select target_type, rating, comment from reviews where order_id = $1 and author_id = $2', [orderId, userId]);
    return { ...o, items, events, payment, my_reviews: reviews, viewer: { is_customer: o.customer_id === userId, is_farmer: isFarmer, is_driver: o.driver_id === userId } };
  });
}

export async function listCustomerOrders(userId: string) {
  return asUser(userId, (c) => many(c,
    `select ${ORDER_COLS} from orders o join farms f on f.id = o.farm_id left join app.user_names cu on cu.id = o.customer_id
       left join app.user_names dr on dr.id = o.driver_id where o.customer_id = $1 order by o.created_at desc limit 100`, [userId]));
}

export async function listFarmOrders(userId: string, filter: { farm_id?: string; status?: string[]; mode?: string; from?: string; to?: string }) {
  return asUser(userId, async (c) => {
    const rows = await many<{ id: string }>(c,
      `select ${ORDER_COLS} from orders o join farms f on f.id = o.farm_id left join app.user_names cu on cu.id = o.customer_id
         left join app.user_names dr on dr.id = o.driver_id
        where f.owner_id = $1 and ($2::uuid is null or o.farm_id = $2) and ($3::order_status[] is null or o.status = any($3))
          and ($4::fulfillment_mode is null or o.mode = $4) and ($5::timestamptz is null or o.created_at >= $5) and ($6::timestamptz is null or o.created_at < $6)
        order by case o.status when 'pending' then 0 when 'preparing' then 1 when 'ready_for_pickup' then 2 when 'in_transit' then 3 else 4 end, o.created_at desc limit 200`,
      [userId, filter.farm_id ?? null, filter.status?.length ? filter.status : null, filter.mode ?? null, filter.from ?? null, filter.to ?? null]);
    const items = await many<{ order_id: string }>(c,
      `select oi.*, i.name, i.emoji, i.unit, i.category, ${ANIMAL_COLS} from order_items oi join inventory_items i on i.id = oi.item_id
         left join livestock_animals la on la.item_id = oi.item_id where oi.order_id = any($1::uuid[])`, [rows.map((r) => r.id)]);
    return rows.map((r) => ({ ...r, items: items.filter((i) => i.order_id === r.id) }));
  });
}

async function lockFarmOrder(c: Db, userId: string, orderId: string) {
  const o = await one<{ id: string; status: string; customer_id: string; driver_id: string | null; owner_id: string; farm_name: string; payout_commission_rate: number;
    mode: Mode; delivery_fee_cents: number; pick_fee_cents: number; tip_cents: number; tax_cents: number; tax_source: string; delivery_address: string; authorized_amount_cents: number; captured_amount_cents: number | null;
    subtotal_cents: number; service_fee_cents: number; requires_cold_chain: boolean; total_estimated_weight_lbs: number; requires_livestock_hauler: boolean; farm_location: { lat: number; lng: number };
    driver_base_guarantee_cents: number | null; batch_guarantee_share_cents: number | null; batch_route_id: string | null }>(
    c,
    `select o.*, f.owner_id, f.name as farm_name, f.payout_commission_rate, ${geoJson('f.location')} as farm_location
       from orders o join farms f on f.id = o.farm_id where o.id = $1 for update of o`,
    [orderId],
  );
  if (!o) throw notFound('Order');
  if (o.owner_id !== userId) throw forbidden('Only the farm can do that');
  return o;
}

/**
 * The sealed pickup manifest, read from the order as the farm finalized it. Frozen on the order at
 * "Mark Ready & Generate Pickup QR"; also used to rebuild one for orders made ready before this existed.
 */
export async function buildManifest(c: Db, orderId: string, seal: { package_count: number; farmer_verified_temp_f: number | null }): Promise<PickupManifest> {
  const o = await one<{ order_number: number; farm_name: string; requires_cold_chain: boolean; requires_livestock_hauler: boolean; delivery_notes: string | null }>(c,
    `select o.order_number, f.name as farm_name, o.requires_cold_chain, o.requires_livestock_hauler, o.delivery_notes
       from orders o join farms f on f.id = o.farm_id where o.id = $1`, [orderId]);
  if (!o) throw notFound('Order');
  const lines = await many<{ name: string; emoji: string | null; quantity: number; unit: string; final_weight_lbs: number | null; final_dressed_weight_lbs: number | null; ear_tag: string | null; cut_sheet: CutSheet | null }>(c,
    `select i.name, i.emoji, oi.quantity, i.unit, oi.final_weight_lbs::float8 as final_weight_lbs, oi.final_dressed_weight_lbs::float8 as final_dressed_weight_lbs, la.ear_tag, oi.cut_sheet
       from order_items oi join inventory_items i on i.id = case when oi.substitution_status = 'approved' and oi.substitution_kind = 'swap' then coalesce(oi.substituted_item_id, oi.item_id) else oi.item_id end
       left join livestock_animals la on la.item_id = oi.item_id
      where oi.order_id = $1 and not (oi.substitution_status = 'approved' and oi.substitution_kind = 'remove') and oi.substitution_status <> 'rejected_refunded'
      order by i.name`, [orderId]);
  const weighed = lines.map((l) => l.final_dressed_weight_lbs ?? l.final_weight_lbs).filter((w): w is number => w != null);
  return {
    order_id: orderId, order_number: Number(o.order_number), order_label: orderLabel(Number(o.order_number)), farm_name: o.farm_name,
    ear_tags: lines.map((l) => l.ear_tag).filter((t): t is string => !!t),
    lines: lines.map((l) => ({ name: l.name, emoji: l.emoji, quantity: l.quantity, unit: l.unit, final_weight_lbs: l.final_dressed_weight_lbs ?? l.final_weight_lbs, ear_tag: l.ear_tag, cut_sheet: l.cut_sheet })),
    final_weight_lbs: weighed.length ? Math.round(weighed.reduce((a, b) => a + b, 0) * 100) / 100 : null,
    package_count: seal.package_count, farmer_verified_temp_f: seal.farmer_verified_temp_f,
    requires_cold_chain: o.requires_cold_chain, max_temp_f: MAX_COLD_CHAIN_TEMP_F, live_animal: o.requires_livestock_hauler,
    customer_drop_off_notes: o.delivery_notes, finalized_at: new Date().toISOString(),
  };
}

async function paymentFor(c: Db, orderId: string) {
  const p = await one<{ id: string; provider: 'stripe' | 'ledger'; provider_intent_id: string; status: string; amount_captured_cents: number; amount_refunded_cents: number; amount_authorized_cents: number }>(
    c, 'select * from payments where order_id = $1 for update', [orderId]);
  if (!p) throw notFound('Payment');
  return p;
}

export async function startPrep(userId: string, orderId: string) {
  return asService(async (c) => {
    const o = await lockFarmOrder(c, userId, orderId);
    const p = await paymentFor(c, orderId);
    if (p.status !== 'requires_capture') throw conflict('Wait until the customer\'s card hold is confirmed');
    if (o.status !== 'pending') throw conflict('Order is not pending');
    await c.query("update orders set status = 'preparing' where id = $1", [orderId]);
    // The farm starts processing a butchered animal; a live animal stays reserved until it is loaded.
    await c.query(`update livestock_animals la set status = 'in_processing', updated_at = now() from orders o
                    where la.reserved_order_id = $1 and o.id = $1 and o.livestock_fulfillment = 'butcher_delivery' and la.status = 'reserved'`, [orderId]);
    await c.query("insert into order_events (order_id, type, actor_id) values ($1, 'preparing', $2)", [orderId, userId]);
    await notify(c, o.customer_id, 'order_update', 'Your order is being prepared', o.farm_name, { order_id: orderId });
  }, userId).then(() => getOrder(userId, orderId));
}

/**
 * Weigh variable-weight lines, capture the final amount (never more than the hold), mint the pickup QR
 * and open the order for dispatch. Weights are required for every variable-weight line.
 */
export async function finalizeAndReady(userId: string, orderId: string, weights: { order_item_id: string; final_weight_lbs: number }[], ip: string,
  seal: { package_count?: number | null; farmer_verified_temp_f?: number | null } = {}) {
  const r = await asService(async (c) => {
    const o = await lockFarmOrder(c, userId, orderId);
    if (!['pending', 'preparing'].includes(o.status)) throw conflict('Order is already past preparation');
    // The farm seals, counts and logs the holding temperature; the courier never re-weighs or opens anything.
    const sealErr = checkFinalization({ requires_cold_chain: o.requires_cold_chain, live_animal: o.requires_livestock_hauler, package_count: seal.package_count, farmer_verified_temp_f: seal.farmer_verified_temp_f });
    if (sealErr) throw invalid(sealErr, { field: seal.package_count == null ? 'package_count' : 'farmer_verified_temp_f' });
    const p = await paymentFor(c, orderId);
    if (!['requires_capture', 'succeeded'].includes(p.status)) throw conflict('The card hold is not confirmed yet');

    const lines = await many<{ id: string; unit_price_cents: number; quantity: number; is_variable_weight: boolean; estimated_weight_lbs: number | null; final_line_total_cents: number;
      est_dressed_weight_lbs: number | null; animal_price_cents: number | null }>(
      c, 'select * from order_items where order_id = $1 for update', [orderId]);
    let subtotal = 0;
    for (const l of lines) {
      if (l.est_dressed_weight_lbs != null) {
        // Butchered animal: the processing charge follows the real dressed (hanging) weight, capped at the hold.
        const w = weights.find((x) => x.order_item_id === l.id);
        const est = Number(l.est_dressed_weight_lbs);
        if (!w) throw invalid('Enter the final dressed weight for every animal', { order_item_id: l.id });
        if (w.final_weight_lbs <= 0 || w.final_weight_lbs > est * 3) throw invalid('That dressed weight looks wrong', { order_item_id: l.id });
        const fee = processingFeeCents(billableDressedLbs(w.final_weight_lbs, est));
        const total = (l.animal_price_cents ?? l.unit_price_cents) + fee;
        await c.query('update order_items set final_dressed_weight_lbs = $2, processing_fee_cents = $3, final_line_total_cents = $4 where id = $1', [l.id, w.final_weight_lbs, fee, total]);
        subtotal += total;
      } else if (l.is_variable_weight) {
        const w = weights.find((x) => x.order_item_id === l.id);
        if (!w) throw invalid('Enter the final weight for every weighed item', { order_item_id: l.id });
        if (w.final_weight_lbs <= 0 || w.final_weight_lbs > (l.estimated_weight_lbs ?? 0) * 3) throw invalid('That weight looks wrong', { order_item_id: l.id });
        const total = finalLineCents(l.unit_price_cents, w.final_weight_lbs);
        await c.query('update order_items set final_weight_lbs = $2, final_line_total_cents = $3 where id = $1', [l.id, w.final_weight_lbs, total]);
        subtotal += total;
      } else subtotal += l.final_line_total_cents;
    }
    if (subtotal <= 0) throw conflict('Every item was removed. Cancel the order instead so the hold is released.');
    const service = serviceFeeCents(subtotal);
    // Stripe Tax again on the weighed amounts, so the tax matches what is captured.
    let tax = 0;
    if (o.tax_source === 'stripe_tax') {
      const finals = await many<{ id: string; final_line_total_cents: number }>(c, 'select id, final_line_total_cents from order_items where order_id = $1', [orderId]);
      tax = (await calculateTax({ lines: finals.map((f) => ({ reference: f.id, amount_cents: f.final_line_total_cents })), shipping_cents: o.delivery_fee_cents + o.pick_fee_cents, address: o.delivery_address })).tax_cents;
    }
    const total = subtotal + o.delivery_fee_cents + o.pick_fee_cents + service + o.tip_cents + tax;
    if (total > o.authorized_amount_cents) {
      throw new HttpError(422, `Final total ${total} exceeds the ${o.authorized_amount_cents} hold. Reduce the weight or cancel and ask the customer to re-order.`, 'exceeds_hold');
    }
    const cap = p.status === 'succeeded' ? { chargeId: null, captured: p.amount_captured_cents } : await pay.capture(p.provider_intent_id, total, `capture_${orderId}`);
    const manifest = await buildManifest(c, orderId, { package_count: seal.package_count!, farmer_verified_temp_f: o.requires_cold_chain ? seal.farmer_verified_temp_f! : seal.farmer_verified_temp_f ?? null });
    const qr = mintPickupToken(manifest);
    await c.query(
      `update payments set status = 'succeeded', amount_captured_cents = $2, provider_charge_id = coalesce($3, provider_charge_id), updated_at = now() where id = $1`,
      [p.id, cap.captured, cap.chargeId]);
    await c.query(
      `update orders set subtotal_cents = $2, service_fee_cents = $3, captured_amount_cents = $4, pickup_qr_token = $5, tax_cents = $6, status = 'ready_for_pickup', ready_at = now(),
                        package_count = $7, farmer_verified_temp_f = $8, pickup_manifest = $9 where id = $1`,
      [orderId, subtotal, service, total, qr, tax, manifest.package_count, manifest.farmer_verified_temp_f, JSON.stringify(manifest)]);
    // Paid for: the animal is sold to this buyer (the ear tag stays linked to the order for traceability).
    await c.query(`update livestock_animals set status = 'sold', updated_at = now() where reserved_order_id = $1`, [orderId]);
    await c.query("insert into order_events (order_id, type, actor_id, data) values ($1, 'ready_for_pickup', $2, $3)",
      [orderId, userId, JSON.stringify({ captured_cents: total, released_cents: o.authorized_amount_cents - total, package_count: manifest.package_count, farmer_verified_temp_f: manifest.farmer_verified_temp_f, final_weight_lbs: manifest.final_weight_lbs })]);
    await notify(c, o.customer_id, 'order_ready', 'Packed and ready', `Final total ${(total / 100).toFixed(2)} USD; the unused hold is released.`, { order_id: orderId });
    if (!o.driver_id) {
      const nearby = await many<{ user_id: string }>(c,
        `select w.user_id from worker_profiles w where w.is_online and w.current_location is not null
           and st_dwithin(w.current_location, (select location from farms f join orders o on o.farm_id = f.id where o.id = $1), $2)
           and app.worker_block_reason(w.user_id, $3, $4, $5) is null and app.livestock_block_reason(w.user_id, $6) is null`,
        [orderId, DISPATCH_RADIUS_MILES * 1609.344, o.requires_cold_chain, o.total_estimated_weight_lbs, o.mode, o.requires_livestock_hauler]);
      await notifyMany(c, nearby.map((n) => n.user_id), 'order_ready', 'New delivery gig', `${o.farm_name} · ${((orderSplit({ ...o, commission_rate: o.payout_commission_rate, driver_guarantee_cents: (o.batch_route_id ? o.batch_guarantee_share_cents : null) ?? o.driver_base_guarantee_cents }).worker_payout_cents) / 100).toFixed(2)} USD guaranteed`, { order_id: orderId });
    } else {
      await notify(c, o.driver_id, 'order_ready', 'Pickup is ready', o.farm_name, { order_id: orderId });
    }
    await audit(c, userId, 'order.captured', 'order', orderId, { total }, ip);
    return total;
  }, userId);
  return { captured_cents: r, order: await getOrder(userId, orderId) };
}

async function restock(c: Db, orderId: string) {
  // A live animal goes back on the pasture only if it was never processed; then it is offered again.
  await c.query(`update inventory_items i set stock_quantity = 1, updated_at = now() from livestock_animals la
                  where la.item_id = i.id and la.reserved_order_id = $1 and la.status = 'reserved'`, [orderId]);
  await c.query(`update livestock_animals set status = case when status = 'reserved' then 'available' else status end, reserved_order_id = null, updated_at = now()
                  where reserved_order_id = $1 and status in ('reserved', 'in_processing')`, [orderId]);
  // Swapped lines return the substitute; lines dropped for being out of stock return nothing.
  await c.query(`update inventory_items i set stock_quantity = i.stock_quantity + oi.quantity, updated_at = now()
                   from order_items oi where oi.order_id = $1
                    and i.id = case when oi.substitution_status = 'approved' and oi.substitution_kind = 'swap' then oi.substituted_item_id else oi.item_id end
                    and oi.substitution_status <> 'rejected_refunded' and not (oi.substitution_status = 'approved' and oi.substitution_kind = 'remove')
                    and not exists (select 1 from livestock_animals la where la.item_id = i.id)`, [orderId]);
}

/**
 * Cancellation by stage (domain/cancellation.ts). A customer cancelling after the farm started pays a
 * fee to the farm (and the assigned driver); they must confirm it by sending accept_fee_cents equal to
 * the quoted fee, otherwise they get a 409 with the fee. Farm and admin cancellations are always free.
 */
export async function cancelOrder(userId: string, orderId: string, reason: string, isAdmin: boolean, ip: string, acceptFeeCents?: number) {
  let feeCharged = 0;
  await asService(async (c) => {
    const o = await one<{ status: string; customer_id: string; driver_id: string | null; owner_id: string; farm_name: string; subtotal_cents: number; delivery_fee_cents: number; pick_fee_cents: number }>(c,
      `select o.status, o.customer_id, o.driver_id, f.owner_id, f.name as farm_name, o.subtotal_cents, o.delivery_fee_cents, o.pick_fee_cents
         from orders o join farms f on f.id = o.farm_id where o.id = $1 for update of o`, [orderId]);
    if (!o) throw notFound('Order');
    const asCustomer = o.customer_id === userId;
    const asFarm = o.owner_id === userId;
    if (!isAdmin && !asCustomer && !asFarm) throw forbidden();
    const by = isAdmin ? 'admin' : asFarm ? 'farm' : 'customer';
    const p = await paymentFor(c, orderId);
    const rule = cancellationFee({ status: o.status, by, subtotal_cents: o.subtotal_cents, delivery_fee_cents: o.delivery_fee_cents, pick_fee_cents: o.pick_fee_cents, driver_assigned: !!o.driver_id });
    if (!rule.allowed) throw conflict(`${rule.reason}. Open a dispute after delivery if something is wrong.`);
    // A fee can only be taken from an authorized hold or a captured charge.
    const chargeable = p.status === 'requires_capture' || (p.status === 'succeeded' && p.amount_captured_cents > 0);
    const fee = chargeable ? Math.min(rule.fee_cents, p.status === 'succeeded' ? p.amount_captured_cents : p.amount_authorized_cents) : 0;
    if (fee > 0 && acceptFeeCents !== fee) {
      throw new HttpError(409, `${rule.reason}. Cancelling now costs ${(fee / 100).toFixed(2)} USD.`, 'cancellation_fee', { fee_cents: fee, farmer_cents: rule.farmer_cents, worker_cents: rule.worker_cents });
    }
    let refunded = 0;
    if (p.status === 'succeeded' && p.amount_captured_cents > 0) {
      refunded = p.amount_captured_cents - fee;
      if (refunded > 0) {
        const r = await pay.refund(p.provider_intent_id, refunded, `cancel_refund_${orderId}`);
        await c.query("insert into refunds (payment_id, amount_cents, reason, provider_refund_id, status, created_by) values ($1,$2,$3,$4,$5,$6)",
          [p.id, refunded, `cancelled: ${reason}`, r.id, r.status, userId]);
        await c.query('update payments set amount_refunded_cents = $2, updated_at = now() where id = $1', [p.id, refunded]);
      }
    } else if (fee > 0) {
      // Partial capture of just the fee; Stripe releases the rest of the hold.
      const cap = await pay.capture(p.provider_intent_id, fee, `cancel_fee_${orderId}`);
      await c.query("update payments set status = 'succeeded', amount_captured_cents = $2, provider_charge_id = coalesce($3, provider_charge_id), updated_at = now() where id = $1", [p.id, cap.captured, cap.chargeId]);
    } else {
      await pay.cancelHold(p.provider_intent_id);
      await c.query("update payments set status = 'canceled', updated_at = now() where id = $1", [p.id]);
    }
    await c.query(`update orders set status = 'cancelled', cancelled_at = now(), cancel_reason = $2, refunded_amount_cents = $3, cancellation_fee_cents = $4,
                     captured_amount_cents = case when $4 > 0 then $4 else captured_amount_cents end, claim_expires_at = null where id = $1`,
      [orderId, reason, refunded, fee]);
    if (fee > 0) {
      // The fee goes to the people who already did the work (no platform cut, no service fee).
      const farmerShare = Math.min(fee, rule.farmer_cents);
      await c.query(`insert into payout_ledger (user_id, kind, amount_cents, order_id, provider) values ($1, 'farmer_payout', $2, $3, $4) on conflict do nothing`, [o.owner_id, farmerShare, orderId, p.provider]);
      if (fee - farmerShare > 0 && o.driver_id) {
        await c.query(`insert into payout_ledger (user_id, kind, amount_cents, order_id, provider) values ($1, 'delivery_fee', $2, $3, $4) on conflict do nothing`, [o.driver_id, fee - farmerShare, orderId, p.provider]);
      }
    }
    await c.query('update orders set driver_id = null where id = $1', [orderId]);
    await restock(c, orderId);
    await c.query("insert into order_events (order_id, type, actor_id, data) values ($1, 'cancelled', $2, $3)", [orderId, userId, JSON.stringify({ reason, refunded_cents: refunded, fee_cents: fee, by })]);
    const who = asCustomer ? 'You' : asFarm ? o.farm_name : 'HarvestRun support';
    const money = fee > 0 ? `A ${(fee / 100).toFixed(2)} USD cancellation fee applies${refunded ? '; the rest is refunded' : '; the rest of the hold is released'}.` : refunded ? 'A full refund is on its way.' : 'Your card hold was released.';
    await notify(c, o.customer_id, 'order_update', 'Order cancelled', `${who} cancelled the order. ${money}`, { order_id: orderId });
    if (!asFarm) await notify(c, o.owner_id, 'order_update', 'Order cancelled', fee ? `${reason} (you receive ${(Math.min(fee, rule.farmer_cents) / 100).toFixed(2)} USD)` : reason, { order_id: orderId });
    if (o.driver_id) await notify(c, o.driver_id, 'order_update', 'Gig cancelled', `${o.farm_name} order was cancelled`, { order_id: orderId });
    await audit(c, userId, 'order.cancelled', 'order', orderId, { reason, refunded, fee }, ip);
    feeCharged = fee;
  }, userId);
  if (feeCharged > 0) processPendingTransfers({ orderId }).catch((e) => log('error', { msg: 'cancellation fee transfer failed', order_id: orderId, error: String(e) }));
  return getOrder(userId, orderId);
}

/** Items from a past order that can be bought again right now (the client fills the cart with them). */
export async function reorder(userId: string, orderId: string) {
  return asUser(userId, async (c) => {
    const o = await one<{ farm_id: string; mode: string; customer_id: string }>(c, 'select farm_id, mode, customer_id from orders where id = $1', [orderId]);
    if (!o || o.customer_id !== userId) throw notFound('Order');
    const lines = await many<{ item_id: string; quantity: number; available: boolean; stock_quantity: number; name: string }>(c,
      `select oi.item_id, oi.quantity, (i.is_available and i.archived_at is null) as available, i.stock_quantity, i.name
         from order_items oi join inventory_items i on i.id = oi.item_id where oi.order_id = $1`, [orderId]);
    return {
      farm_id: o.farm_id, mode: o.mode,
      lines: lines.filter((l) => l.available && l.stock_quantity > 0).map((l) => ({ item_id: l.item_id, quantity: Math.min(l.quantity, l.stock_quantity) })),
      unavailable: lines.filter((l) => !l.available || l.stock_quantity === 0).map((l) => l.name),
    };
  });
}
