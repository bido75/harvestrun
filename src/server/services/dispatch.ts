// Gig worker side of deliveries: capability-gated feed, leased atomic claims, trip, GPS pings,
// QR + cold-chain pickup, photo drop-off, then settlement.
import { checkColdChainTemp } from '@/domain/guardrails';
import { orderSplit } from '@/domain/pricing';
import { applicableChecks, type ManualChecks, type PickupManifest } from '@/domain/pickup';
import { asService, geoJson, many, one, point } from '../db';
import { conflict, forbidden, invalid, notFound } from '../errors';
import { env } from '../env';
import { audit, log } from '../http';
import { route } from '../providers/maps';
import { pickupCrossCheckGate } from './ai';
import { notify } from './notify';
import { buildManifest, getOrder } from './orders';
import { manifestHash, readPickupToken, sameToken } from '../pickup-qr';
import { processPendingTransfers, writeOrderLedger } from './settlement';
import { assertOwnUpload } from './uploads';
import { advanceBatch } from './batches';
import { releaseStaleDrivers } from './watchdog';
import { recordReliabilityEvent } from './incidents';
import { evaluateWorkerTierStatus } from './worker-gates';

/** Hard cap on how far the gig board looks; the worker's own radius preference (5-50 mi) can only narrow it. */
const FEED_RADIUS_M = 50 * 1609.344;

export async function feed(userId: string, here?: { lat: number; lng: number }) {
  // Same rule the watchdog runs every minute; running it on read keeps the board honest between runs.
  await releaseStaleDrivers().catch((e) => log('warn', { msg: 'stale claim release failed', error: String(e) }));
  await evaluateWorkerTierStatus(userId);
  // Service context: the feed is a redacted projection (no customer identity or exact address) authorized by the gig_worker role.
  return asService(async (c) => {
    const me = await one<{ is_online: boolean; loc: { lat: number; lng: number } | null }>(c,
      `select is_online, case when current_location is null then null else ${geoJson('current_location')} end as loc from worker_profiles where user_id = $1`, [userId]);
    const origin = here ?? me?.loc ?? null;
    // Profile preferences: how far the worker will drive, and whether they want delivery gigs at all.
    const pref = await one<{ max_dispatch_radius_miles: number; preferred_gig_types: string }>(c,
      'select max_dispatch_radius_miles, preferred_gig_types from user_preferences where user_id = $1', [userId]);
    const radiusM = Math.min(FEED_RADIUS_M, (pref?.max_dispatch_radius_miles ?? 25) * 1609.344);
    const wantsDeliveries = pref?.preferred_gig_types !== 'farm_shifts';
    const rows = !wantsDeliveries ? [] : await many<Record<string, unknown> & { delivery_fee_cents: number; pick_fee_cents: number; tip_cents: number; subtotal_cents: number; service_fee_cents: number; payout_commission_rate: number;
      driver_base_guarantee_cents: number | null; driver_rush_bonus_cents: number; est_route_minutes: number | null; pricing_multiplier: string | number }>(c,
      `select o.id, o.status, o.mode, o.requires_cold_chain, o.total_estimated_weight_lbs, o.distance_miles, o.delivery_fee_cents, o.pick_fee_cents, o.tip_cents,
              o.driver_base_guarantee_cents, o.driver_rush_bonus_cents, o.est_route_minutes, o.pricing_multiplier,
              o.subtotal_cents, o.service_fee_cents, f.payout_commission_rate, o.scheduled_window_start, o.scheduled_window_end, o.ready_at,
              split_part(o.delivery_address, ',', 2) as delivery_area, f.name as farm_name, f.address as farm_address, ${geoJson('f.location')} as farm_location,
              case when $2::float8 is null then null else round((st_distance(f.location, st_makepoint($3, $2)::geography) / 1609.344)::numeric, 1) end as miles_to_farm,
              o.livestock_fulfillment, o.requires_livestock_hauler,
              (select coalesce(json_agg(la.ear_tag order by la.ear_tag), '[]') from livestock_animals la where la.reserved_order_id = o.id) as ear_tags,
              coalesce(app.worker_block_reason($1, o.requires_cold_chain, o.total_estimated_weight_lbs, o.mode, o.farm_id, o.requires_livestock_hauler),
                       app.livestock_block_reason($1, o.requires_livestock_hauler)) as blocked_reason
         from orders o join farms f on f.id = o.farm_id
         join payments p on p.order_id = o.id and p.status in ('requires_capture', 'succeeded')
        where o.driver_id is null and o.batch_route_id is null and o.status in ('pending', 'preparing', 'ready_for_pickup')
          and ($2::float8 is null or st_dwithin(f.location, st_makepoint($3, $2)::geography, $4))
        order by (o.status = 'ready_for_pickup') desc, miles_to_farm nulls last, o.created_at`,
      [userId, origin?.lat ?? null, origin?.lng ?? null, radiusM]);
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
      radius_miles: Math.round(radiusM / 1609.344), deliveries_hidden: !wantsDeliveries,
      // Upfront offer: the full guaranteed pay (delivery pay incl. any floor top-up and rush bonus, + 100% of the tip).
      available: rows.map((r) => {
        const s = orderSplit({ ...r, commission_rate: r.payout_commission_rate, driver_guarantee_cents: r.driver_base_guarantee_cents });
        return { ...r, pricing_multiplier: Number(r.pricing_multiplier), payout_cents: s.worker_payout_cents,
          offer: { total_guaranteed_cents: s.worker_payout_cents, delivery_pay_cents: s.worker_delivery_cents, rush_bonus_cents: r.driver_rush_bonus_cents,
            tip_cents: s.worker_tip_cents, est_minutes: r.est_route_minutes, stops: 1, has_guarantee: r.driver_base_guarantee_cents != null } };
      }),
    };
  });
}

export async function claim(userId: string, orderId: string, ip: string) {
  await evaluateWorkerTierStatus(userId);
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
    pickup_qr_token: string | null; pickup_manifest: PickupManifest | null; package_count: number | null; farmer_verified_temp_f: number | null; delivery: { lat: number; lng: number }; farm: { lat: number; lng: number }; claim_acknowledged_at: string | null; batch_route_id: string | null }>(c,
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
    await recordReliabilityEvent(c, { workerId: userId, kind: 'cancellation', orderId, note: reason });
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

/** The order's sealed manifest; orders made ready before manifests existed get one rebuilt (temperature unknown). */
async function manifestFor(c: import('../db').Db, o: { id: string; pickup_manifest: PickupManifest | null; package_count: number | null; farmer_verified_temp_f: number | null }) {
  if (o.pickup_manifest) return o.pickup_manifest;
  const lines = await one<{ n: number }>(c, 'select coalesce(sum(quantity), 0)::int as n from order_items where order_id = $1', [o.id]);
  return buildManifest(c, o.id, { package_count: o.package_count ?? Math.max(1, lines?.n ?? 1), farmer_verified_temp_f: o.farmer_verified_temp_f == null ? null : Number(o.farmer_verified_temp_f) });
}

/**
 * POST /api/v1/orders/scan-qr: the courier scans the farm's QR and gets the sealed manifest back,
 * read-only. Nothing is typed. The token must be the one stored on an order assigned to this courier.
 */
export async function scanPickupQr(userId: string, token: string, orderId?: string) {
  const signed = readPickupToken(token);
  const id = signed?.order_id ?? orderId;
  if (!id) throw invalid('That QR code is not a HarvestRun pickup code');
  return asService(async (c) => {
    const o = await one<{ id: string; status: string; driver_id: string | null; pickup_qr_token: string | null; pickup_manifest: PickupManifest | null; package_count: number | null; farmer_verified_temp_f: number | null }>(c,
      'select id, status, driver_id, pickup_qr_token, pickup_manifest, package_count, farmer_verified_temp_f from orders where id = $1 for update', [id]);
    if (!o || o.driver_id !== userId) throw invalid('That QR code is not for a gig assigned to you');
    if (!o.pickup_qr_token || !sameToken(o.pickup_qr_token, token)) throw invalid('That QR code is not for this order');
    if (o.status !== 'ready_for_pickup') throw conflict(o.status === 'in_transit' ? 'This order is already picked up' : 'The farm has not marked this order ready yet');
    const manifest = await manifestFor(c, o);
    if (signed && signed.manifest_hash !== manifestHash(manifest)) throw conflict('The order changed after this QR was printed. Ask the farm to show the current QR.');
    await c.query('update orders set pickup_qr_scanned_at = coalesce(pickup_qr_scanned_at, now()) where id = $1', [id]);
    await c.query("insert into order_events (order_id, type, actor_id, data) values ($1, 'pickup_qr_scanned', $2, $3)", [id, userId, JSON.stringify({ signed: !!signed })]);
    return { order_id: id, manifest, checks: applicableChecks(manifest) };
  }, userId);
}

/**
 * Zero-touch pickup at the farm. The courier scans the QR, takes one photo of the sealed packages in
 * the cooler (or the animal in the trailer), and either Gemma matched that photo to the manifest or
 * the courier ticked every manual cross-check. Temperatures and weights come from the farm's record.
 */
export async function pickup(userId: string, orderId: string, p: { qr_token: string; cooler_photo_upload_id?: string; manual_checks?: ManualChecks; temperature_f?: number }, ip: string) {
  const r = await asService(async (c) => {
    const o = await lockDriverOrder(c, userId, orderId);
    if (o.status !== 'ready_for_pickup') throw conflict('The farm has not marked this order ready yet');
    if (!o.pickup_qr_token || !sameToken(o.pickup_qr_token, p.qr_token)) throw invalid('That QR code is not for this order');
    const manifest = await manifestFor(c, o);
    if (manifest.requires_cold_chain) {
      // The farm's sealed holding temperature; a driver reading is used only for orders finalized before the farm logged one.
      const temp = manifest.farmer_verified_temp_f ?? p.temperature_f;
      const err = checkColdChainTemp(temp);
      if (err) {
        await c.query("insert into order_events (order_id, type, actor_id, data) values ($1, 'cold_chain_rejected', $2, $3)", [orderId, userId, JSON.stringify({ temperature_f: temp ?? null })]);
        await notify(c, o.owner_id, 'cold_chain_alert', 'Cold-chain check failed', temp == null ? 'No holding temperature was logged for this order' : `Holding temperature ${temp}°F at pickup`, { order_id: orderId });
        return { marker: 'reject' as const, message: temp == null ? 'The farm has not logged a holding temperature for this order. Ask them to check the cooler.' : err };
      }
    }
    if (!p.cooler_photo_upload_id) throw invalid(manifest.live_animal ? 'Take one photo of the animal secured in your trailer' : 'Take one photo of the sealed packages in your cooler');
    await assertOwnUpload(c, userId, p.cooler_photo_upload_id, ['cooler_pickup']);
    const gate = await pickupCrossCheckGate(c, orderId, p.cooler_photo_upload_id, manifest, p.manual_checks);
    if (!gate.ok) throw invalid(gate.message, { discrepancies: gate.discrepancies });
    const temp = manifest.farmer_verified_temp_f ?? p.temperature_f ?? null;
    await c.query(`update orders set status = 'in_transit', picked_up_at = now(), claim_acknowledged_at = coalesce(claim_acknowledged_at, now()), claim_expires_at = null,
                     pickup_temperature_f = $2, cooler_photo_upload_id = $3, pickup_crosscheck = $4 where id = $1`,
      [orderId, temp, p.cooler_photo_upload_id, gate.mode]);
    await c.query("insert into order_events (order_id, type, actor_id, data) values ($1, 'in_transit', $2, $3)",
      [orderId, userId, JSON.stringify({ temperature_f: temp, cold_chain_verified: manifest.requires_cold_chain, crosscheck: gate.mode, manual_checks: gate.mode === 'manual' ? p.manual_checks : undefined,
        decision_id: gate.decision_id, package_count: manifest.package_count })]);
    if (gate.mode === 'manual') {
      await notify(c, o.owner_id, 'order_update', 'Pickup cross-checked by hand', `${manifest.order_label}: the courier confirmed the manifest checklist without an AI match`, { order_id: orderId });
    }
    await notify(c, o.customer_id, 'driver_eta', 'On the way', manifest.requires_cold_chain ? `Sealed at ${temp}°F, cold chain verified` : 'Your order left the farm', { order_id: orderId });
    await advanceBatch(c, o.batch_route_id);
    await audit(c, userId, 'order.picked_up', 'order', orderId, { crosscheck: gate.mode }, ip);
    return { marker: 'ok' as const };
  }, userId);
  // The rejection is logged and the farm notified in the committed transaction; then the courier gets the error.
  if (r.marker === 'reject') throw invalid(r.message);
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
