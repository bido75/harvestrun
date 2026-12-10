// Offline replay. Devices record field actions (voice-copilot tool calls) in an encrypted local
// queue with a hash chain and send them here when they have signal. Each event is accepted once
// (unique client_event_id), its hash is re-computed, and it runs through the same services and
// guardrails as the online app. Events that no longer make sense come back as conflicts.
import { z } from 'zod';
import { eventHash } from '@/domain/ai/sha256';
import { voiceTools } from '@/domain/ai/voice-tools';
import { checkColdChainTemp } from '@/domain/guardrails';
import { handlingBlockReason } from '@/domain/pickup';
import { asService, many, one } from '../db';
import { HttpError } from '../errors';
import { audit } from '../http';
import { assertOwnUpload } from './uploads';
import { notify } from './notify';
import * as dispatch from './dispatch';
import * as orders from './orders';
import * as shifts from './shifts';

export const MAX_EVENT_AGE_MS = 7 * 24 * 3600_000;
const CLOCK_SKEW_MS = 5 * 60_000;

export const syncEvent = z.object({
  client_event_id: z.string().uuid(),
  type: z.enum(['finalize_order_weight', 'log_harvest_crates', 'post_urgent_shift', 'verify_cold_chain_temp', 'clock_in', 'clock_out', 'deliver', 'field_photo']),
  payload: z.record(z.string(), z.unknown()),
  occurred_at: z.string().datetime({ offset: true }),
  prev_hash: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
});
export const syncBody = z.object({ device_id: z.string().min(8).max(100), events: z.array(syncEvent).min(1).max(100) });
export type SyncEvent = z.infer<typeof syncEvent>;

// Context a device adds when it queues an action (resolved ids, confirmations shown on screen).
const ctxSchemas = {
  finalize_order_weight: voiceTools.finalize_order_weight.extend({ farm_id: z.string().uuid().optional() }),
  log_harvest_crates: voiceTools.log_harvest_crates.extend({ shift_id: z.string().uuid().optional() }),
  post_urgent_shift: voiceTools.post_urgent_shift.extend({ farm_id: z.string().uuid(), wps_confirmed: z.literal(true), water_shade_confirmed: z.literal(true) }),
  verify_cold_chain_temp: voiceTools.verify_cold_chain_temp.extend({ order_id: z.string().uuid().optional() }),
};

/** A photo taken offline: the image is uploaded first (when there is signal), then this event links it to a shift or an order. */
const fieldPhoto = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('harvest'), photo_upload_id: z.string().uuid(), shift_id: z.string().uuid().optional() }),
  z.object({ kind: z.literal('pickup'), photo_upload_id: z.string().uuid(), order_id: z.string().uuid() }),
]);

type Outcome = { status: 'applied' | 'rejected' | 'conflict'; message: string; data?: unknown };

export async function sync(userId: string, deviceId: string, events: SyncEvent[], ip: string) {
  const results: (Outcome & { client_event_id: string; duplicate?: boolean; chain_gap?: boolean })[] = [];
  let last = await asService((c) => one<{ hash: string }>(c, 'select hash from offline_sync_events where user_id = $1 and device_id = $2 order by occurred_at desc, received_at desc limit 1', [userId, deviceId]));
  const ordered = [...events].sort((a, b) => Date.parse(a.occurred_at) - Date.parse(b.occurred_at));
  for (const e of ordered) {
    // Idempotency: claim the event id first; a replay gets the stored outcome back.
    const claimed = await asService((c) => one<{ id: string }>(c,
      `insert into offline_sync_events (user_id, device_id, client_event_id, type, payload, occurred_at, prev_hash, hash, status)
       values ($1, $2, $3, $4, $5, $6, $7, $8, 'pending') on conflict (user_id, client_event_id) do nothing returning id`,
      [userId, deviceId, e.client_event_id, e.type, JSON.stringify(e.payload), e.occurred_at, e.prev_hash, e.hash]));
    if (!claimed) {
      const prev = await asService((c) => one<{ status: Outcome['status'] | 'pending'; result: { message?: string; data?: unknown } | null }>(c,
        'select status, result from offline_sync_events where user_id = $1 and client_event_id = $2', [userId, e.client_event_id]));
      results.push({ client_event_id: e.client_event_id, duplicate: true, status: prev?.status === 'pending' ? 'conflict' : prev!.status,
        message: prev?.status === 'pending' ? 'Still being processed' : prev?.result?.message ?? 'Already synced', data: prev?.result?.data });
      continue;
    }
    const chainGap = !!last && e.prev_hash !== last.hash;
    let out: Outcome;
    if (eventHash(e.prev_hash, e) !== e.hash) out = { status: 'rejected', message: 'Event signature does not match its contents' };
    else if (Date.parse(e.occurred_at) > Date.now() + CLOCK_SKEW_MS) out = { status: 'rejected', message: 'Event time is in the future; check the phone clock' };
    else if (Date.parse(e.occurred_at) < Date.now() - MAX_EVENT_AGE_MS) out = { status: 'rejected', message: 'Event is older than 7 days' };
    else out = await apply(userId, e, ip).catch((err): Outcome => ({
      status: err instanceof HttpError && [409, 422, 403, 404].includes(err.status) ? 'conflict' : 'rejected',
      message: err instanceof HttpError ? err.message : 'Could not apply this action',
    }));
    await asService((c) => c.query('update offline_sync_events set status = $2, result = $3 where id = $1',
      [claimed.id, out.status, JSON.stringify({ message: out.message, data: out.data ?? null, chain_gap: chainGap })]));
    last = { hash: e.hash };
    results.push({ client_event_id: e.client_event_id, ...out, chain_gap: chainGap || undefined });
  }
  return { results };
}

async function apply(userId: string, e: SyncEvent, ip: string): Promise<Outcome> {
  const occurred = Date.parse(e.occurred_at);
  switch (e.type) {
    case 'finalize_order_weight': {
      const p = ctxSchemas.finalize_order_weight.parse(e.payload);
      const o = await asService((c) => one<{ id: string; status: string; owner_id: string }>(c,
        `select o.id, o.status, f.owner_id from orders o join farms f on f.id = o.farm_id where o.order_number = $1 and ($2::uuid is null or f.id = $2)`, [p.order_number, p.farm_id ?? null]));
      if (!o || o.owner_id !== userId) return { status: 'conflict', message: `Order #${p.order_number} is not one of your farm's orders` };
      if (!['pending', 'preparing'].includes(o.status)) return { status: 'conflict', message: `Order #${p.order_number} is already ${o.status.replace(/_/g, ' ')}` };
      const lines = await asService((c) => many<{ id: string; name: string; is_variable_weight: boolean }>(c,
        'select oi.id, i.name, oi.is_variable_weight from order_items oi join inventory_items i on i.id = oi.item_id where oi.order_id = $1', [o.id]));
      const weighed = lines.filter((l) => l.is_variable_weight);
      if (weighed.length !== 1) {
        return { status: 'conflict', message: weighed.length ? `Order #${p.order_number} has ${weighed.length} weighed items; enter each weight on the order card` : `Order #${p.order_number} has no weighed items; mark it ready on the order card` };
      }
      if (!p.package_count) return { status: 'conflict', message: `Say how many sealed packages order #${p.order_number} has, e.g. "order ${p.order_number} at ${p.weight_lbs} pounds, 2 packages, 36 degrees"` };
      const r = await orders.finalizeAndReady(userId, o.id, [{ order_item_id: weighed[0].id, final_weight_lbs: p.weight_lbs }], ip,
        { package_count: p.package_count, farmer_verified_temp_f: p.holding_temp_f });
      return { status: 'applied', message: `Order #${p.order_number} weighed at ${p.weight_lbs} lb, charged ${(r.captured_cents / 100).toFixed(2)} USD, pickup code ready`, data: { order_id: o.id, captured_cents: r.captured_cents } };
    }
    case 'log_harvest_crates': {
      const p = ctxSchemas.log_harvest_crates.parse(e.payload);
      return asService(async (c) => {
        const s = await one<{ id: string; title: string; start_time: Date; end_time: Date; status: string; clock_in_at: Date | null; clock_out_at: Date | null; farm_labor_approved: boolean }>(c,
          `select s.id, s.title, s.start_time, s.end_time, s.status, t.clock_in_at, t.clock_out_at, coalesce(w.farm_labor_approved, false) as farm_labor_approved
             from farm_shifts s left join shift_timecards t on t.shift_id = s.id left join worker_profiles w on w.user_id = s.worker_id
            where s.worker_id = $1 and s.status = 'in_progress' and ($2::uuid is null or s.id = $2) order by s.start_time desc limit 1 for update of s`,
          [userId, p.shift_id ?? null]);
        if (!s) return { status: 'conflict', message: 'No shift in progress to log crates against' } satisfies Outcome;
        // Only a Farm Labor-approved worker clocked into the farm's shift handles or packs food.
        const blocked = handlingBlockReason({ farm_labor_approved: s.farm_labor_approved, clock_in_at: s.clock_in_at, clock_out_at: s.clock_out_at, shift_status: s.status });
        if (blocked) return { status: 'rejected', message: blocked } satisfies Outcome;
        const t = await one<{ crates_logged: number }>(c, 'update shift_timecards set crates_logged = coalesce(crates_logged, 0) + $2 where shift_id = $1 and clock_out_at is null returning crates_logged', [s.id, p.crates]);
        if (!t) return { status: 'conflict', message: 'You already clocked out of this shift' } satisfies Outcome;
        await audit(c, userId, 'shift.crates_logged', 'farm_shift', s.id, { crates: p.crates, occurred_at: e.occurred_at, via: 'voice' }, ip);
        return { status: 'applied', message: `${p.crates} crates logged on ${s.title} (total ${t.crates_logged})`, data: { shift_id: s.id, total: t.crates_logged } } satisfies Outcome;
      }, userId);
    }
    case 'post_urgent_shift': {
      const p = ctxSchemas.post_urgent_shift.parse(e.payload);
      const start = Math.max(occurred + p.start_in_minutes * 60_000, Date.now() + 15 * 60_000);
      if (start - (occurred + p.start_in_minutes * 60_000) > 2 * 3600_000) return { status: 'conflict', message: 'This urgent shift was recorded too long ago; post it again if you still need help' };
      const rate = Math.round((p.rate_dollars ?? (p.pay_type === 'hourly' ? 18 : 3)) * 100);
      const ids: string[] = [];
      for (let i = 0; i < p.workers; i++) {
        ids.push(await shifts.createShift(userId, p.farm_id, {
          title: p.title ?? `Urgent ${p.task_type.replace(/_/g, ' ')} help`, description: 'Posted by voice from the field', task_type: p.task_type, pay_type: p.pay_type,
          rate_cents: rate, estimated_hours: p.hours, estimated_crates: null, requires_cooler_vehicle: p.task_type === 'hybrid_pick_deliver', requires_heavy_lifting: true,
          wps_confirmed: true, water_shade_confirmed: true, start_time: new Date(start).toISOString(), end_time: new Date(start + p.hours * 3600_000).toISOString(),
        }, ip));
      }
      return { status: 'applied', message: `Posted ${ids.length} shift${ids.length === 1 ? '' : 's'} starting ${new Date(start).toISOString()}`, data: { shift_ids: ids } };
    }
    // Geofenced shift clock-ins/outs and delivery photos recorded in a dead zone. The 200 m geofence
    // and accuracy checks run server-side on replay, same as online.
    case 'clock_in':
    case 'clock_out': {
      const p = z.object({ shift_id: z.string().uuid(), lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180),
        accuracy_m: z.number().min(0).max(5000), crates: z.number().int().min(0).nullable().optional() }).parse(e.payload);
      const fix = { lat: p.lat, lng: p.lng, accuracy_m: p.accuracy_m };
      const data = e.type === 'clock_in' ? await shifts.clockIn(userId, p.shift_id, fix, ip) : await shifts.clockOut(userId, p.shift_id, fix, p.crates ?? null, ip);
      return { status: 'applied', message: e.type === 'clock_in' ? 'Clocked in' : 'Clocked out', data };
    }
    case 'deliver': {
      const p = z.object({ order_id: z.string().uuid(), photo_upload_id: z.string().uuid() }).parse(e.payload);
      await dispatch.deliver(userId, p.order_id, { photo_upload_id: p.photo_upload_id }, ip);
      return { status: 'applied', message: 'Delivery recorded' };
    }
    case 'field_photo': {
      const p = fieldPhoto.parse(e.payload);
      if (p.kind === 'harvest') {
        return asService(async (c) => {
          await assertOwnUpload(c, userId, p.photo_upload_id, ['other']);
          const s = await one<{ id: string; title: string; clock_in_at: Date | null; clock_out_at: Date | null; status: string; farm_labor_approved: boolean }>(c,
            `select s.id, s.title, s.status, t.clock_in_at, t.clock_out_at, coalesce(w.farm_labor_approved, false) as farm_labor_approved
               from farm_shifts s left join shift_timecards t on t.shift_id = s.id left join worker_profiles w on w.user_id = s.worker_id
              where s.worker_id = $1 and s.status = 'in_progress' and ($2::uuid is null or s.id = $2) order by s.start_time desc limit 1`,
            [userId, p.shift_id ?? null]);
          if (!s) return { status: 'conflict', message: 'No shift in progress for this photo' } satisfies Outcome;
          const blocked = handlingBlockReason({ farm_labor_approved: s.farm_labor_approved, clock_in_at: s.clock_in_at, clock_out_at: s.clock_out_at, shift_status: s.status });
          if (blocked) return { status: 'rejected', message: blocked } satisfies Outcome;
          await audit(c, userId, 'shift.photo_logged', 'farm_shift', s.id, { photo_upload_id: p.photo_upload_id, occurred_at: e.occurred_at, via: 'offline' }, ip);
          return { status: 'applied', message: `Photo saved to ${s.title}`, data: { shift_id: s.id } } satisfies Outcome;
        }, userId);
      }
      return asService(async (c) => {
        await assertOwnUpload(c, userId, p.photo_upload_id, ['cooler_pickup']);
        const o = await one<{ id: string; order_number: number }>(c, 'select id, order_number from orders where id = $1 and driver_id = $2', [p.order_id, userId]);
        if (!o) return { status: 'conflict', message: 'That pickup is not yours' } satisfies Outcome;
        await c.query("insert into order_events (order_id, type, actor_id, data) values ($1, 'pickup_photo', $2, $3)",
          [o.id, userId, JSON.stringify({ photo_upload_id: p.photo_upload_id, occurred_at: e.occurred_at, via: 'offline' })]);
        return { status: 'applied', message: `Pickup photo saved for order #${o.order_number}`, data: { order_id: o.id } } satisfies Outcome;
      }, userId);
    }
    case 'verify_cold_chain_temp': {
      const p = ctxSchemas.verify_cold_chain_temp.parse(e.payload);
      return asService(async (c) => {
        const o = await one<{ id: string; order_number: number; owner_id: string; status: string }>(c,
          `select o.id, o.order_number, f.owner_id, o.status from orders o join farms f on f.id = o.farm_id
            where o.driver_id = $1 and o.status in ('ready_for_pickup', 'in_transit', 'preparing', 'pending')
              and ($2::uuid is null or o.id = $2) and ($3::bigint is null or o.order_number = $3)
            order by (o.status = 'ready_for_pickup') desc, o.created_at limit 1`, [userId, p.order_id ?? null, p.order_number ?? null]);
        if (!o) return { status: 'conflict', message: 'No active delivery to log this temperature against' } satisfies Outcome;
        const problem = checkColdChainTemp(p.temperature_f);
        await c.query("insert into order_events (order_id, type, actor_id, data) values ($1, 'cold_chain_reading', $2, $3)",
          [o.id, userId, JSON.stringify({ temperature_f: p.temperature_f, ok: !problem, occurred_at: e.occurred_at, via: 'voice' })]);
        if (problem) await notify(c, o.owner_id, 'cold_chain_alert', 'Cooler too warm', `Driver logged ${p.temperature_f}°F for order #${o.order_number}`, { order_id: o.id });
        return { status: 'applied', message: problem ? `Logged ${p.temperature_f}°F. ${problem}` : `Logged ${p.temperature_f}°F for order #${o.order_number}. Cold chain OK.`, data: { order_id: o.id, ok: !problem } } satisfies Outcome;
      }, userId);
    }
  }
}
