// Watchdog: runs every 60 s (POST /api/v1/cron/watchdog, or `npm run cron` locally). Each rule is a
// plain SQL check with a fixed threshold, so the outcome is deterministic and testable. A session-level
// advisory lock makes overlapping runs a no-op instead of double-notifying.
import { pool, asService, many, one, type Db } from '../db';
import { log } from '../http';
import { notify, notifyMany } from './notify';
import { recomputeFarmOnboarding } from './onboarding';
import { optimizeBatches } from './batches';
import { processPendingTransfers } from './settlement';
import { recordReliabilityEvent } from './incidents';
import { expireSubstitutions } from './substitutions';

export const WATCHDOG = {
  /** Spec: claimed but not moving toward the farm within 10 minutes (the claim lease). */
  noMovementMinutes: 10,
  /** Spec: no pickup scan 15 minutes past the driver's ETA. */
  pickupGraceMinutes: 15,
  /** Spec: still preparing 20 minutes past prep_lead_minutes (per item; the slowest item counts). */
  prepGraceMinutes: 20,
  /** Spec: open shift within 2 hours of start. */
  shiftEscalationHours: 2,
  shiftEscalationRadiusMiles: 30,
  /** Spec: masked chat closes 2 hours after delivered / approved. */
  chatCloseHours: 2,
} as const;

const LOCK_KEY = 0x48525744; // "HRWD"

async function redispatch(c: Db, o: { id: string; driver_id: string; customer_id: string; owner_id: string; order_number: number }, reason: string, event: string) {
  await c.query(`update orders set driver_id = null, claim_expires_at = null, claim_acknowledged_at = null, assigned_at = null, eta_minutes = null,
                                   dispatch_priority = dispatch_priority + 1, redispatch_count = redispatch_count + 1
                  where id = $1`, [o.id]);
  await c.query('update worker_profiles set strike_count = strike_count + 1 where user_id = $1', [o.driver_id]);
  await recordReliabilityEvent(c, { workerId: o.driver_id, kind: event === 'pickup_late_redispatched' ? 'late' : 'no_show', orderId: o.id, note: reason });
  await c.query('insert into order_events (order_id, type, data) values ($1, $2, $3)', [o.id, event, JSON.stringify({ previous_driver: o.driver_id, reason })]);
  await notify(c, o.owner_id, 'redispatch', 'Finding a new driver', `Order #${o.order_number}: ${reason}. It is back on the board with priority.`, { order_id: o.id });
  await notify(c, o.customer_id, 'order_update', 'Finding a new driver', 'Your driver could not make it; we are re-dispatching your order.', { order_id: o.id });
  await notify(c, o.driver_id, 'redispatch', 'Gig released', `Order #${o.order_number} was reassigned: ${reason}. A strike was added.`, { order_id: o.id });
}

/** 1. Stale claims: not moving within the lease, or no pickup 15 min past ETA (or no GPS for 15 min). */
export async function releaseStaleDrivers() {
  return asService(async (c) => {
    const notMoving = await many<{ id: string; driver_id: string; customer_id: string; owner_id: string; order_number: number }>(c,
      `select o.id, o.driver_id, o.customer_id, f.owner_id, o.order_number from orders o join farms f on f.id = o.farm_id
        where o.driver_id is not null and o.claim_acknowledged_at is null and o.batch_route_id is null
          and o.status in ('pending', 'preparing', 'substitution_pending', 'ready_for_pickup')
          and coalesce(o.claim_expires_at, o.assigned_at + make_interval(mins => $1)) < now()
        for update of o skip locked`, [WATCHDOG.noMovementMinutes]);
    for (const o of notMoving) await redispatch(c, o, 'driver did not start moving within 10 minutes of claiming', 'claim_expired_redispatched');

    // Pickup ETA: when the last ETA was computed plus the drive-to-farm share of it. Without an ETA, the claim time
    // plus the lease stands in. GPS silence for the same grace period also counts as no-show.
    const late = await many<{ id: string; driver_id: string; customer_id: string; owner_id: string; order_number: number }>(c,
      `select o.id, o.driver_id, o.customer_id, f.owner_id, o.order_number from orders o join farms f on f.id = o.farm_id
        where o.driver_id is not null and o.claim_acknowledged_at is not null and o.picked_up_at is null and o.batch_route_id is null
          and o.status = 'ready_for_pickup'
          and greatest(o.ready_at, coalesce(o.route_eta_at, o.claim_acknowledged_at) + make_interval(mins => coalesce(o.eta_minutes, $1)))
                + make_interval(mins => $2) < now()
        for update of o skip locked`, [WATCHDOG.noMovementMinutes, WATCHDOG.pickupGraceMinutes]);
    for (const o of late) await redispatch(c, o, 'no pickup scan 15 minutes past the driver ETA', 'pickup_late_redispatched');

    // Batch routes: a claimed route whose driver never acknowledged any stop goes back to forming.
    const routes = await many<{ id: string; driver_id: string }>(c,
      `select b.id, b.driver_id from batch_routes b
        where b.status = 'assigned' and b.assigned_at < now() - make_interval(mins => $1)
          and not exists (select 1 from orders o where o.batch_route_id = b.id and (o.claim_acknowledged_at is not null or o.picked_up_at is not null))
        for update skip locked`, [WATCHDOG.noMovementMinutes]);
    for (const b of routes) {
      await c.query(`update orders set driver_id = null, assigned_at = null, dispatch_priority = dispatch_priority + 1, redispatch_count = redispatch_count + 1
                      where batch_route_id = $1 and status in ('pending', 'preparing', 'substitution_pending', 'ready_for_pickup')`, [b.id]);
      await c.query("update batch_routes set driver_id = null, status = 'forming', assigned_at = null where id = $1", [b.id]);
      await c.query('update worker_profiles set strike_count = strike_count + 1 where user_id = $1', [b.driver_id]);
      await recordReliabilityEvent(c, { workerId: b.driver_id, kind: 'no_show', note: 'batch route not started within 10 minutes' });
      await notify(c, b.driver_id, 'redispatch', 'Route released', 'You did not start the route within 10 minutes. A strike was added.', { batch_route_id: b.id });
    }
    // Shifts whose claim lease ran out without a clock-in re-open (same rule as before).
    const shifts = await one<{ n: number }>(c, 'select app.release_stale_claims() as n');
    return { not_moving: notMoving.length, late_pickup: late.length, routes_released: routes.length, other_released: shifts?.n ?? 0 };
  });
}

/** 2. Prep delay: still pending/preparing 20 minutes past the order's prep lead time (slowest item). One alert per order. */
export async function prepDelayAlerts() {
  return asService(async (c) => {
    const rows = await many<{ id: string; order_number: number; customer_id: string; owner_id: string; farm_name: string; late_min: number }>(c,
      `update orders o set prep_alerted_at = now(), eta_minutes = coalesce(o.eta_minutes, 0) + $1
         from farms f
        where f.id = o.farm_id and o.prep_alerted_at is null and o.status in ('pending', 'preparing')
          and (o.mode <> 'scheduled_batch' or o.scheduled_window_start <= now())
          -- An order's lead time is the slowest item's prep_lead_minutes.
          and coalesce(o.prep_started_at, o.created_at)
                + make_interval(mins => (select coalesce(max(i.prep_lead_minutes), 15) from order_items oi join inventory_items i on i.id = oi.item_id where oi.order_id = o.id) + $1)
              < now()
       returning o.id, o.order_number, o.customer_id, f.owner_id, f.name as farm_name,
                 floor(extract(epoch from now() - coalesce(o.prep_started_at, o.created_at)) / 60)::int as late_min`, [WATCHDOG.prepGraceMinutes]);
    for (const r of rows) {
      await notify(c, r.owner_id, 'prep_delay', 'Order is running late', `Order #${r.order_number} has been waiting ${r.late_min} min. Mark it ready or propose a substitution.`, { order_id: r.id });
      await notify(c, r.customer_id, 'order_update', 'Running a little late', `${r.farm_name} is taking longer than usual; your ETA was updated.`, { order_id: r.id });
      await c.query("insert into order_events (order_id, type, data) values ($1, 'prep_delayed', $2)", [r.id, JSON.stringify({ minutes: r.late_min })]);
    }
    return { prep_alerts: rows.length };
  });
}

/** 3. Unclaimed shifts within 2 hours of start: push nearby approved farm-labor workers once. */
export async function escalateShifts() {
  return asService(async (c) => {
    const shifts = await many<{ id: string; title: string; farm_id: string; farm_name: string; start_time: Date }>(c,
      `update farm_shifts s set escalated_at = now() from farms f
        where f.id = s.farm_id and s.status = 'open' and s.worker_id is null and s.escalated_at is null
          and s.start_time > now() and s.start_time <= now() + make_interval(hours => $1)
       returning s.id, s.title, s.farm_id, f.name as farm_name, s.start_time`, [WATCHDOG.shiftEscalationHours]);
    let pushed = 0;
    for (const s of shifts) {
      const workers = await many<{ user_id: string }>(c,
        `select w.user_id from worker_profiles w join farms f on f.id = $1
          where w.farm_labor_approved and not w.next_selfie_required
            and app.worker_tier_block_reason(w.user_id, 'farm_shift', array[f.state_code::text]) is null
            and w.current_location is not null and st_dwithin(w.current_location, f.location, $2)`,
        [s.farm_id, WATCHDOG.shiftEscalationRadiusMiles * 1609.344]);
      const mins = Math.max(0, Math.round((s.start_time.getTime() - Date.now()) / 60000));
      await notifyMany(c, workers.map((w) => w.user_id), 'shift_urgent', 'Urgent shift nearby', `${s.farm_name}: ${s.title} starts in ${mins} min`, { shift_id: s.id });
      pushed += workers.length;
    }
    return { shifts_escalated: shifts.length, workers_notified: pushed };
  });
}

/** 5. Masked chat closes 2 hours after delivery / approval (or at once when cancelled). */
export async function closeThreads() {
  return asService(async (c) => {
    const r = await c.query(
      `update masked_threads t set status = 'closed', closed_at = now()
        where t.status = 'open' and (
              t.closes_at < now()
           or exists (select 1 from orders o where o.id = t.order_id and (o.status in ('cancelled', 'refunded')
                         or (o.status in ('delivered', 'disputed') and o.delivered_at < now() - make_interval(hours => $1))))
           or exists (select 1 from farm_shifts s where s.id = t.shift_id and (s.status = 'cancelled'
                         or (s.status = 'completed' and s.updated_at < now() - make_interval(hours => $1)))))`,
      [WATCHDOG.chatCloseHours]);
    return { threads_closed: r.rowCount ?? 0 };
  });
}

/** 6. Compliance documents past their expiry date: re-check each affected farm (insurance gate, meat verification). */
export async function expireComplianceDocs() {
  return asService(async (c) => {
    const farms = await many<{ farm_id: string }>(c,
      `select distinct d.farm_id from farm_compliance_docs d join farms f on f.id = d.farm_id
        where d.status = 'approved' and d.expires_at < current_date and f.onboarding_status = 'approved'`);
    let hidden = 0;
    for (const f of farms) if ((await recomputeFarmOnboarding(c, f.farm_id)) !== 'approved') hidden++;
    return { farms_checked: farms.length, farms_hidden: hidden };
  });
}

/** Run every rule once. Returns null when another run holds the lock. */
export async function runWatchdog() {
  const lockClient = await pool().connect();
  try {
    const got = await lockClient.query<{ ok: boolean }>('select pg_try_advisory_lock($1) as ok', [LOCK_KEY]);
    if (!got.rows[0]?.ok) return null;
    const started = Date.now();
    const out: Record<string, unknown> = {};
    const steps: [string, () => Promise<unknown>][] = [
      ['drivers', releaseStaleDrivers],
      ['prep', prepDelayAlerts],
      ['shifts', escalateShifts],
      ['substitutions', async () => ({ expired: await expireSubstitutions() })],
      ['threads', closeThreads],
      ['compliance', expireComplianceDocs],
      ['batches', () => optimizeBatches(null)],
      ['transfers', async () => { await processPendingTransfers(); return { ok: true }; }],
    ];
    // One failing rule must not stop the others.
    for (const [name, fn] of steps) {
      try { out[name] = await fn(); } catch (e) { out[name] = { error: String(e instanceof Error ? e.message : e) }; log('error', { msg: 'watchdog step failed', step: name, error: String(e) }); }
    }
    return { ...out, ms: Date.now() - started };
  } finally {
    await lockClient.query('select pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => {});
    lockClient.release();
  }
}
