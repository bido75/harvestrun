// Scheduled neighbourhood batch routes: group scheduled_batch orders into multi-stop loops with the
// deterministic planner (perishability-first drop-offs, <= 90 min cold-chain transit, vehicle capacity),
// let one eligible driver claim the whole loop, and close the route when every stop is done.
import { evaluateWorkerTierStatus } from './worker-gates';
import { perishabilityRank, planBatches, VEHICLE_CAPACITY_LBS, type PlanOrder } from '@/domain/ai/dispatch-plan';
import { orderSplit } from '@/domain/pricing';
import { allocateRouteGuarantee, calculateDriverGuaranteedPayout } from '@/domain/delivery-pricing';
import type { VehicleType } from '@/domain/types';
import { asService, geoJson, many, one, type Db } from '../db';
import { conflict, forbidden, notFound } from '../errors';
import { audit } from '../http';
import { notify } from './notify';

type Row = PlanOrder & {
  order_number: number; categories: string[]; window_start: string | null; window_end: string | null;
  delivery_area: string; subtotal_cents: number; delivery_fee_cents: number; service_fee_cents: number;
  tip_cents: number; pick_fee_cents: number; payout_commission_rate: number;
};

/**
 * Plan unbatched scheduled orders into routes. Routes a driver may be looking at are kept stable;
 * `replan` (admin) dissolves every unclaimed route first and plans from scratch.
 * Single-order "loops" are not stored: those orders stay in the normal gig feed.
 */
export async function optimizeBatches(actorId: string | null, opts: { replan?: boolean } = {}) {
  return asService(async (c) => {
    // Advisory lock so two optimizer runs (admin button + cron) cannot interleave.
    const got = await one<{ ok: boolean }>(c, "select pg_try_advisory_xact_lock(hashtext('harvestrun.batches')) as ok");
    if (!got?.ok) throw conflict('A batch optimization is already running');
    // Stops that were cancelled or claimed on their own leave their route; routes left with < 2 stops dissolve.
    // An order that leaves its route goes back to its own checkout guarantee.
    await c.query(`update orders set batch_route_id = null, batch_guarantee_share_cents = null
                    where batch_route_id in (select id from batch_routes where status = 'forming')
                      and (status not in ('pending', 'preparing', 'ready_for_pickup') or driver_id is not null)`);
    const dead = await many<{ id: string }>(c,
      `select b.id from batch_routes b where b.status = 'forming'
          and ($1 or (select count(*) from orders o where o.batch_route_id = b.id) < 2)`, [!!opts.replan]);
    if (dead.length) {
      const ids = dead.map((d) => d.id);
      await c.query('update orders set batch_route_id = null, batch_guarantee_share_cents = null where batch_route_id = any($1::uuid[])', [ids]);
      await c.query("update batch_routes set status = 'cancelled' where id = any($1::uuid[])", [ids]);
    }

    const rows = await many<Row>(c,
      `select o.id, o.order_number, o.farm_id, f.name as farm_name, ${geoJson('f.location')} as farm, ${geoJson('o.delivery_location')} as delivery,
              coalesce(o.total_estimated_weight_lbs, 0)::float8 as weight_lbs, o.requires_cold_chain, o.mode, o.status,
              o.scheduled_window_start as window_start, o.scheduled_window_end as window_end,
              split_part(o.delivery_address, ',', 2) as delivery_area,
              o.subtotal_cents, o.delivery_fee_cents, o.service_fee_cents, o.tip_cents, o.pick_fee_cents, f.payout_commission_rate,
              coalesce(array_agg(distinct i.category::text) filter (where i.id is not null), '{}') as categories
         from orders o join farms f on f.id = o.farm_id
         join payments p on p.order_id = o.id and p.status in ('requires_capture', 'succeeded')
         left join order_items oi on oi.order_id = o.id left join inventory_items i on i.id = oi.item_id
        where o.mode = 'scheduled_batch' and o.driver_id is null and o.batch_route_id is null
          and o.status in ('pending', 'preparing', 'ready_for_pickup')
        group by o.id, f.id
        order by o.scheduled_window_start nulls last, o.created_at
        limit 400`);
    for (const r of rows) r.perishability = perishabilityRank(r.categories, r.requires_cold_chain);

    // Only orders sharing a delivery window can ride together.
    const windows = new Map<string, Row[]>();
    for (const r of rows) {
      const key = `${r.window_start ?? 'any'}|${r.window_end ?? 'any'}`;
      windows.set(key, [...(windows.get(key) ?? []), r]);
    }
    const created: string[] = [];
    for (const group of windows.values()) {
      for (const b of planBatches(group)) {
        if (b.order_ids.length < 2) continue;
        const members = b.order_ids.map((id) => group.find((g) => g.id === id)!);
        // Route guarantee: max($18/hr x route time, miles x $0.65 + drop-offs x $1.25) + 100% of tips,
        // split across the orders so each settles its share. The driver never gets less than the fees.
        const tips = members.reduce((s, o) => s + o.tip_cents, 0);
        const g = calculateDriverGuaranteedPayout({ mode: 'scheduled_batch', estMinutes: b.total_minutes, totalMiles: b.total_miles, stopsCount: members.length, rushBonusCents: 0, tipsCents: tips });
        const shares = allocateRouteGuarantee(g.baseGuaranteeCents, members.length);
        const payout = members.reduce((s, o, i) => s + orderSplit({ ...o, commission_rate: o.payout_commission_rate, driver_guarantee_cents: shares[i] }).worker_payout_cents, 0);
        const stops = b.stops.map((s) => {
          const o = members.find((m) => m.id === s.order_id)!;
          return { kind: s.kind, order_id: o.id, order_number: o.order_number, farm_id: o.farm_id, farm_name: o.farm_name,
            area: s.kind === 'dropoff' ? o.delivery_area.trim() : null, perishability: o.perishability, cold_chain: o.requires_cold_chain };
        });
        const row = await one<{ id: string }>(c,
          `insert into batch_routes (status, optimized_stops, order_ids, total_miles, total_minutes, max_cold_chain_transit_min, total_payout_cents,
                                     total_weight_lbs, vehicle_required, needs_cooler, scheduled_window_start, scheduled_window_end,
                                     driver_base_guarantee_cents, driver_rush_bonus_cents, driver_tip_cents, est_route_minutes)
           values ('forming', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) returning id`,
          [JSON.stringify(stops), b.order_ids, b.total_miles, b.total_minutes, b.max_cold_chain_transit_min, payout,
            b.total_weight_lbs, b.vehicle_required, b.needs_cooler, members[0].window_start, members[0].window_end,
            g.baseGuaranteeCents, g.rushBonusCents, tips, b.total_minutes]);
        await c.query('update orders set batch_route_id = $1 where id = any($2::uuid[])', [row!.id, b.order_ids]);
        for (const [i, o] of members.entries()) {
          await c.query('update orders set batch_guarantee_share_cents = $2 where id = $1', [o.id, shares[i]]);
        }
        created.push(row!.id);
      }
    }
    if (actorId) await audit(c, actorId, 'batches.optimized', 'batch_route', null, { created: created.length, orders: rows.length });
    return { batches: created.length, orders_considered: rows.length, batch_ids: created };
  });
}

const BATCH_COLS = `b.id, b.status, b.driver_id, b.optimized_stops, b.order_ids, b.total_miles::float8 as total_miles, b.total_minutes,
  b.max_cold_chain_transit_min, b.total_payout_cents, b.total_weight_lbs::float8 as total_weight_lbs, b.vehicle_required, b.needs_cooler,
  b.scheduled_window_start, b.scheduled_window_end, b.assigned_at, b.completed_at, b.created_at,
  b.driver_base_guarantee_cents, b.driver_rush_bonus_cents, b.driver_tip_cents, b.est_route_minutes`;

/** Open routes for drivers (with the reason a route is blocked for this driver), plus the driver's own routes. */
export async function listBatches(userId: string) {
  return asService(async (c) => {
    const open = await many(c,
      `select ${BATCH_COLS}, app.worker_block_reason($1, b.needs_cooler, b.total_weight_lbs, 'scheduled_batch') as blocked_reason
         from batch_routes b where b.status = 'forming' order by b.scheduled_window_start nulls last, b.created_at`, [userId]);
    const mine = await many(c,
      `select ${BATCH_COLS} from batch_routes b where b.driver_id = $1 and b.status in ('assigned', 'in_progress') order by b.assigned_at`, [userId]);
    return { open, mine };
  });
}

export async function listAllBatches() {
  return asService((c) => many(c, `select ${BATCH_COLS}, u.full_name as driver_name from batch_routes b left join users u on u.id = b.driver_id
                                     where b.status in ('forming', 'assigned', 'in_progress') order by b.created_at desc limit 100`));
}

/** One driver takes the whole loop. The route lock (forming → assigned) is the atomic step. */
export async function claimBatch(userId: string, batchId: string, ip: string) {
  await evaluateWorkerTierStatus(userId);
  await asService(async (c) => {
    const b = await one<{ status: string; driver_id: string | null; needs_cooler: boolean; total_weight_lbs: number; order_ids: string[] }>(c,
      'select status, driver_id, needs_cooler, total_weight_lbs::float8 as total_weight_lbs, order_ids from batch_routes where id = $1 for update', [batchId]);
    if (!b) throw notFound('Route');
    if (b.status !== 'forming' || b.driver_id) throw conflict('This route was just taken by another driver');
    const w = await one<{ reason: string | null; vehicle_type: VehicleType }>(c,
      `select app.worker_block_reason($1, $2, $3, 'scheduled_batch') as reason, vehicle_type from worker_profiles where user_id = $1`,
      [userId, b.needs_cooler, b.total_weight_lbs]);
    if (!w) throw forbidden('Finish gig worker onboarding first');
    if (w.reason) throw forbidden(w.reason);
    if (VEHICLE_CAPACITY_LBS[w.vehicle_type] < b.total_weight_lbs) throw forbidden(`This route needs room for ${Math.round(b.total_weight_lbs)} lb`);
    const busy = await one(c, "select 1 from batch_routes where driver_id = $1 and status in ('assigned', 'in_progress')", [userId]);
    if (busy) throw conflict('Finish your current route first');
    // The lease starts now: the watchdog releases the route if the driver does not start moving.
    await c.query("update batch_routes set driver_id = $2, status = 'assigned', assigned_at = now() where id = $1", [batchId, userId]);
    const orders = await many<{ id: string; customer_id: string; owner_id: string }>(c,
      `update orders o set driver_id = $2, assigned_at = now(), claim_expires_at = null, claim_acknowledged_at = null
         from farms f where f.id = o.farm_id and o.batch_route_id = $1 and o.driver_id is null
           and o.status in ('pending', 'preparing', 'substitution_pending', 'ready_for_pickup')
       returning o.id, o.customer_id, f.owner_id`, [batchId, userId]);
    if (!orders.length) throw conflict('This route has no open stops left');
    for (const o of orders) {
      await c.query("insert into order_events (order_id, type, actor_id, data) values ($1, 'claimed', $2, $3)", [o.id, userId, JSON.stringify({ batch_route_id: batchId })]);
      await notify(c, o.customer_id, 'order_claimed', 'Driver assigned', 'A driver took the delivery route that includes your order.', { order_id: o.id });
    }
    for (const owner of new Set(orders.map((o) => o.owner_id))) {
      await notify(c, owner, 'order_claimed', 'Route driver assigned', `A driver will pick up ${orders.length > 1 ? 'orders' : 'an order'} on a batch route.`, { batch_route_id: batchId });
    }
    await audit(c, userId, 'batch.claimed', 'batch_route', batchId, { orders: orders.length }, ip);
  }, userId);
  return listBatches(userId);
}

/** Called after a pickup or drop-off: first pickup starts the route; the last stop completes it. */
export async function advanceBatch(c: Db, batchRouteId: string | null | undefined) {
  if (!batchRouteId) return;
  await c.query(
    `update batch_routes b set status = case when not exists (select 1 from orders o where o.batch_route_id = b.id and o.status not in ('delivered', 'cancelled', 'refunded'))
                                             then 'completed' else 'in_progress' end,
                               completed_at = case when not exists (select 1 from orders o where o.batch_route_id = b.id and o.status not in ('delivered', 'cancelled', 'refunded'))
                                                   then now() else null end
      where b.id = $1 and b.status in ('assigned', 'in_progress')`, [batchRouteId]);
}
