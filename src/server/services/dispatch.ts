// Gig worker side of deliveries: capability-gated feed, leased atomic claims, trip, GPS pings,
// QR + cold-chain pickup, photo drop-off, then settlement.
import { timingSafeEqual } from 'node:crypto';
import { checkColdChainTemp } from '@/domain/guardrails';
import { orderSplit } from '@/domain/pricing';
import { asService, geoJson, many, one, point } from '../db';
import { conflict, forbidden, invalid, notFound } from '../errors';
import { env } from '../env';
import { audit, log } from '../http';
import { route } from '../providers/maps';
import { pickupInspectionBlock } from './ai';
import { notify } from './notify';
import { getOrder } from './orders';
import { processPendingTransfers, writeOrderLedger } from './settlement';
import { assertOwnUpload } from './uploads';
import { advanceBatch } from './batches';
import { releaseStaleDrivers } from './watchdog';

const FEED_RADIUS_M = 25 * 1609.344;

export async function feed(userId: string, here?: { lat: number; lng: number }) {
  // Same rule the watchdog runs every minute; running it on read keeps the board honest between runs.
  await releaseStaleDrivers().catch((e) => log('warn', { msg: 'stale claim release failed', error: String(e) }));
  // Service context: the feed is a redacted projection (no customer identity or exact address) authorized by the gig_worker role.
  return asService(async (c) => {
    const me = await one<{ is_online: boolean; loc: { lat: number; lng: number } | null }>(c,
      `select is_online, case when current_location is null then null else ${geoJson('current_location')} end as loc from worker_profiles where user_id = $1`, [userId]);
    const origin = here ?? me?.loc ?? null;
    const rows = await many<Record<string, unknown> & { delivery_fee_cents: number; pick_fee_cents: number; tip_cents: number; subtotal_cents: number; service_fee_cents: number; payout_commission_rate: number }>(c,
      `select o.id, o.status, o.mode, o.requires_cold_chain, o.total_estimated_weight_lbs, o.distance_miles, o.delivery_fee_cents, o.pick_fee_cents, o.tip_cents,
              o.subtotal_cents, o.service_fee_cents, f.payout_commission_rate, o.scheduled_window_start, o.scheduled_window_end, o.ready_at,
              split_part(o.delivery_address, ',', 2) as delivery_area, f.name as farm_name, f.address as farm_address, ${geoJson('f.location')} as farm_location,
              case when $2::float8 is null then null else round((st_distance(f.location, st_makepoint($3, $2)::geography) / 1609.344)::numeric, 1) end as miles_to_farm,
              o.livestock_fulfillment, o.requires_livestock_hauler,
              (select coalesce(json_agg(la.ear_tag order by la.ear_tag), '[]') from livestock_animals la where la.reserved_order_id = o.id) as ear_tags,
              coalesce(app.worker_block_reason($1, o.requires_cold_chain, o.total_estimated_weight_lbs, o.mode),
                       app.livestock_block_reason($1, o.requires_livestock_hauler)) as blocked_reason
         from orders o join farms f on f.id = o.farm_id
         join payments p on p.order_id = o.id and p.status in ('requires_capture', 'succeeded')
        where o.driver_id is null and o.batch_route_id is null and o.status in ('pending', 'preparing', 'ready_for_pickup')
          and ($2::float8 is null or st_dwithin(f.location, st_makepoint($3, $2)::geography, $4))
        order by (o.status = 'ready_for_pickup') desc, miles_to_farm nulls last, o.created_at`,
      [userId, origin?.lat ?? null, origin?.lng ?? null, FEED_RADIUS_M]);
    const mine = await many(c,
      `select o.id, o.status, o.mode, o.requires_cold_chain, o.claim_expires_at, o.claim_acknowledged_at, f.name as farm_name, o.delivery_address
         from orders o join farms f on f.id = o.farm_id where o.driver_id = $1 and o.status in ('pending', 'preparing', 'substitution_pending', 'ready_for_pickup', 'in_transit') order by o.created_at`, [userId]);
    // Delivered in the last 2 days and not yet rated by this driver: shown as "rate the customer and farm".
    const recent = await many(c,
      `select o.id, o.order_number, o.delivered_at, f.name as farm_name,
              coalesce((select json_agg(json_build_object('target_type', r.target_type, 'rating', r.rating)) from reviews r where r.order_id = o.id and r.author_id = $1), '[]') as my_reviews
         from orders o join farms f on f.id = o.farm_id
        where o.driver_id = $1 and o.status = 'delivered' and o.delivered_at > now() - interval '2 days'
          and (select count(*) from reviews r where r.order_id = o.id and r.author_id = $1) < 2
        order by o.delivered_at desc limit 5`, [userId]);
    return {
      origin, online: !!me?.is_online, active: mine, recent,
      available: rows.map((r) => ({ ...r, payout_cents: orderSplit({ ...r, commission_rate: r.payout_commission_rate }).worker_payout_cents })),
    };
  });
}

export async function claim(userId: string, orderId: string, ip: string) {
  await asService(async (c) => {
    const busy = await one(c, "select 1 from orders where driver_id = $1 and status in ('pending','preparing','ready_for_pickup','in_transit') limit 3 offset 2", [userId]);
    if (busy) throw conflict('Finish your current deliveries before claiming more (limit 3)');
    const inRoute = await one(c, 'select 1 from orders where id = $1 and batch_route_id is not null', [orderId]);
    if (inRoute) throw conflict('This order is part of a batch route. Claim the whole route instead.');
    // The guard trigger re-checks eligibility on the row update; the conditional UPDATE inside claim_order is the lock.
    const o = await one<{ customer_id: string; farm_id: string }>(c, 'select customer_id, farm_id from app.claim_order($1, $2, $3)', [orderId, userId, env.claimLeaseMinutes]);
    const f = await one<{ owner_id: string; name: string }>(c, 'select owner_id, name from farms where id = $1', [o!.farm_id]);
    const name = await one<{ full_name: string }>(c, 'select full_name from users where id = $1', [userId]);
    await notify(c, o!.customer_id, 'order_claimed', 'Driver assigned', `${name!.full_name} will deliver your order`, { order_id: orderId });
    await notify(c, f!.owner_id, 'order_claimed', 'Driver assigned', `${name!.full_name} claimed the delivery`, { order_id: orderId });
    await audit(c, userId, 'order.claimed', 'order', orderId, {}, ip);
  }, userId);
  return getOrder(userId, orderId);
}

async function lockDriverOrder(c: import('../db').Db, userId: string, orderId: string) {
  const o = await one<{ id: string; status: string; driver_id: string | null; customer_id: string; owner_id: string; farm_name: string; requires_cold_chain: boolean;
    pickup_qr_token: string | null; delivery: { lat: number; lng: number }; farm: { lat: number; lng: number }; claim_acknowledged_at: string | null; batch_route_id: string | null }>(c,
    `select o.*, f.owner_id, f.name as farm_name, ${geoJson('o.delivery_location')} as delivery, ${geoJson('f.location')} as farm
       from orders o join farms f on f.id = o.farm_id where o.id = $1 for update of o`, [orderId]);
  if (!o) throw notFound('Order');
  if (o.driver_id !== userId) throw forbidden('This gig is not assigned to you');
  return o;
}

/** Starting the trip confirms the claim so the lease no longer expires. */
export async function startTrip(userId: string, orderId: string) {
  await asService(async (c) => {
    const o = await lockDriverOrder(c, userId, orderId);
    if (o.claim_acknowledged_at) return;
    await c.query('update orders set claim_acknowledged_at = now(), claim_expires_at = null where id = $1', [orderId]);
    await c.query("insert into order_events (order_id, type, actor_id) values ($1, 'driver_en_route_to_farm', $2)", [orderId, userId]);
  }, userId);
  return getOrder(userId, orderId);
}

export async function releaseClaim(userId: string, orderId: string, reason: string) {
  await asService(async (c) => {
    const o = await lockDriverOrder(c, userId, orderId);
    if (o.status === 'in_transit') throw conflict('You already picked this order up');
    await c.query('update orders set driver_id = null, claim_expires_at = null, claim_acknowledged_at = null where id = $1', [orderId]);
    await c.query("insert into order_events (order_id, type, actor_id, data) values ($1, 'driver_released', $2, $3)", [orderId, userId, JSON.stringify({ reason })]);
    await notify(c, o.customer_id, 'order_update', 'Finding a new driver', 'Your driver had to drop the gig; we are re-dispatching it.', { order_id: orderId });
  }, userId);
}

/** Speed that counts as "moving" for acknowledging a claim (walking pace is ignored). */
export const MOVING_MPH = 5;
/** Road ETA (Mapbox when configured) is refreshed at most once a minute per order; pings in between keep the last value. */
export const ETA_REFRESH_SECONDS = 60;
/** One "almost there" push per order. */
export const ARRIVING_MINUTES = 3;

export interface Telemetry { lat: number; lng: number; accuracy_m?: number; speed_mph?: number; heading?: number; order_id?: string }

/**
 * GPS telemetry: stored as history (with speed and heading), mirrored onto the order for live tracking.
 * The first ping at driving speed acknowledges the claim, so the lease no longer expires.
 * The road ETA is throttled to one directions lookup per minute, and is fetched outside the row lock.
 */
export async function ping(userId: string, p: Telemetry) {
  const step1 = await asService(async (c) => {
    await c.query('update worker_profiles set current_location = $2, location_accuracy_m = $3, location_updated_at = now() where user_id = $1',
      [userId, point(p.lng, p.lat), p.accuracy_m ?? null]);
    if (!p.order_id) return null;
    const o = await lockDriverOrder(c, userId, p.order_id);
    if (!['pending', 'preparing', 'substitution_pending', 'ready_for_pickup', 'in_transit'].includes(o.status)) return null;
    await c.query('insert into location_pings (worker_id, order_id, location, accuracy_m, speed_mph, heading) values ($1, $2, $3, $4, $5, $6)',
      [userId, p.order_id, point(p.lng, p.lat), p.accuracy_m ?? null, p.speed_mph ?? null, p.heading ?? null]);
    let acknowledged = !!o.claim_acknowledged_at;
    if (!acknowledged && (p.speed_mph ?? 0) >= MOVING_MPH) {
      await c.query('update orders set claim_acknowledged_at = now(), claim_expires_at = null where id = $1', [p.order_id]);
      await c.query("insert into order_events (order_id, type, actor_id, data) values ($1, 'driver_en_route_to_farm', $2, $3)",
        [p.order_id, userId, JSON.stringify({ via: 'telemetry', speed_mph: p.speed_mph })]);
      acknowledged = true;
    }
    // Claim the refresh slot atomically so concurrent pings do not all call the directions API.
    const refresh = await one(c,
      `update orders set route_eta_at = now() where id = $1 and (route_eta_at is null or route_eta_at < now() - make_interval(secs => $2)) returning id`,
      [p.order_id, ETA_REFRESH_SECONDS]);
    await c.query('update orders set driver_location = $2, driver_location_at = now() where id = $1', [p.order_id, point(p.lng, p.lat)]);
    return { o, acknowledged, refresh: !!refresh };
  }, userId);
  if (!step1) return { eta_minutes: null };
  const { o, acknowledged, refresh } = step1;
  if (!refresh) {
    const cur = await asService((c) => one<{ eta_minutes: number | null }>(c, 'select eta_minutes from orders where id = $1', [p.order_id]));
    return { eta_minutes: cur?.eta_minutes ?? null, acknowledged, eta_refreshed: false };
  }
  const here = { lat: p.lat, lng: p.lng };
  const eta = o.status === 'in_transit'
    ? (await route(here, o.delivery, 1)).minutes
    : (await route(here, o.farm)).minutes + (await route(o.farm, o.delivery)).minutes + 5;
  await asService(async (c) => {
    await c.query('update orders set eta_minutes = $2 where id = $1', [p.order_id, eta]);
    if (o.status !== 'in_transit' || eta > ARRIVING_MINUTES) return;
    const first = await one(c, 'update orders set eta_alert_sent_at = now() where id = $1 and eta_alert_sent_at is null returning id', [p.order_id]);
    if (first) await notify(c, o.customer_id, 'driver_eta', 'Your driver is almost there', `About ${ARRIVING_MINUTES} minutes away.`, { order_id: p.order_id });
  });
  return { eta_minutes: eta, acknowledged, eta_refreshed: true };
}

function sameToken(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Pickup at the farm: scan the farm's QR, and for cold-chain orders log ≤40°F plus a cooler photo. */
export async function pickup(userId: string, orderId: string, p: { qr_token: string; temperature_f?: number; cooler_photo_upload_id?: string }, ip: string) {
  await asService(async (c) => {
    const o = await lockDriverOrder(c, userId, orderId);
    if (o.status !== 'ready_for_pickup') throw conflict('The farm has not marked this order ready yet');
    if (!o.pickup_qr_token || !sameToken(o.pickup_qr_token, p.qr_token.trim())) throw invalid('That QR code is not for this order');
    if (o.requires_cold_chain) {
      const err = checkColdChainTemp(p.temperature_f);
      if (err) {
        await c.query("insert into order_events (order_id, type, actor_id, data) values ($1, 'cold_chain_rejected', $2, $3)", [orderId, userId, JSON.stringify({ temperature_f: p.temperature_f ?? null })]);
        await notify(c, o.owner_id, 'cold_chain_alert', 'Cold-chain check failed', `Cooler read ${p.temperature_f ?? 'no reading'}°F at pickup`, { order_id: orderId });
        throw invalid(err);
      }
      if (!p.cooler_photo_upload_id) throw invalid('Take a photo of the product in your cooler');
      await assertOwnUpload(c, userId, p.cooler_photo_upload_id, ['cooler_pickup']);
    }
    // Advisory AI photo check: only a confident, un-overridden rejection of this exact photo blocks.
    const aiBlock = await pickupInspectionBlock(c, orderId, p.cooler_photo_upload_id);
    if (aiBlock) throw invalid(aiBlock);
    await c.query(`update orders set status = 'in_transit', picked_up_at = now(), claim_acknowledged_at = coalesce(claim_acknowledged_at, now()), claim_expires_at = null,
                     pickup_temperature_f = $2, cooler_photo_upload_id = $3 where id = $1`,
      [orderId, p.temperature_f ?? null, p.cooler_photo_upload_id ?? null]);
    await c.query("insert into order_events (order_id, type, actor_id, data) values ($1, 'in_transit', $2, $3)",
      [orderId, userId, JSON.stringify({ temperature_f: p.temperature_f ?? null, cold_chain_verified: o.requires_cold_chain })]);
    await notify(c, o.customer_id, 'driver_eta', 'On the way', o.requires_cold_chain ? `Picked up at ${p.temperature_f}°F, cold chain verified` : 'Your order left the farm', { order_id: orderId });
    await advanceBatch(c, o.batch_route_id);
    await audit(c, userId, 'order.picked_up', 'order', orderId, {}, ip);
  }, userId);
  return getOrder(userId, orderId);
}

/** Drop-off with proof photo. Settlement rows are written in the same transaction; transfers follow. */
export async function deliver(userId: string, orderId: string, p: { photo_upload_id: string }, ip: string) {
  await asService(async (c) => {
    const o = await lockDriverOrder(c, userId, orderId);
    if (o.status !== 'in_transit') throw conflict('Pick the order up first');
    await assertOwnUpload(c, userId, p.photo_upload_id, ['delivery_proof']);
    await c.query("update orders set status = 'delivered', delivered_at = now(), delivery_photo_upload_id = $2, eta_minutes = 0 where id = $1", [orderId, p.photo_upload_id]);
    await c.query("insert into order_events (order_id, type, actor_id) values ($1, 'delivered', $2)", [orderId, userId]);
    const s = await writeOrderLedger(c, orderId);
    await c.query('select app.count_completed_gig($1)', [userId]); // every 15th gig triggers a selfie re-check
    await notify(c, o.customer_id, 'order_update', 'Delivered', 'Your order was dropped off. Rate your farm and driver.', { order_id: orderId });
    await notify(c, o.owner_id, 'payout', 'Order delivered', `Payout ${(s.farmer_payout_cents / 100).toFixed(2)} USD is on its way`, { order_id: orderId });
    await advanceBatch(c, o.batch_route_id);
    await audit(c, userId, 'order.delivered', 'order', orderId, {}, ip);
  }, userId);
  processPendingTransfers({ orderId }).catch((e) => log('error', { msg: 'transfers after delivery failed', order_id: orderId, error: String(e) }));
  return getOrder(userId, orderId);
}
