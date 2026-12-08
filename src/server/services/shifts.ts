// Farm shifts: CRUD by the farm, leased claims by approved workers, geofenced clock in/out,
// timecard approval with adjustment, then the farm is charged and the worker paid.
import { hoursBetween, shiftSplit } from '@/domain/pricing';
import { asService, asUser, geoJson, many, one, point, type Db } from '../db';
import { conflict, forbidden, invalid, notFound } from '../errors';
import { audit, log } from '../http';
import * as pay from '../providers/payments';
import { notify, notifyMany } from './notify';
import { processPendingTransfers, writeShiftLedger } from './settlement';
import { agreementsIn, evaluateIn, evaluateWorkerTierStatus } from './worker-gates';

export interface ShiftInput {
  title: string;
  description?: string | null;
  task_type: 'harvest' | 'packing' | 'livestock_prep' | 'hybrid_pick_deliver';
  pay_type: 'hourly' | 'per_crate';
  rate_cents: number;
  estimated_hours: number;
  estimated_crates?: number | null;
  requires_cooler_vehicle?: boolean;
  requires_heavy_lifting?: boolean;
  /** Tractors, forklifts, skid steers: needs an approved equipment operator with the Trusted Worker badge. */
  requires_equipment?: boolean;
  wps_confirmed: boolean;
  water_shade_confirmed: boolean;
  start_time: string;
  end_time: string;
}

const MAX_GPS_ACCURACY_M = 100;
const SHIFT_COLS = `s.*, f.name as farm_name, f.address as farm_address, ${geoJson('f.location')} as farm_location, w.full_name as worker_name`;

async function ownFarm(c: Db, userId: string, farmId: string) {
  const f = await one<{ owner_id: string; wps_attested_at: string | null; onboarding_status: string; name: string; can_post_labor_shifts: boolean; suspended_at: string | null; location: { lat: number; lng: number } }>(c,
    `select owner_id, wps_attested_at, onboarding_status, name, can_post_labor_shifts, suspended_at, ${geoJson('location')} as location from farms where id = $1`, [farmId]);
  if (!f) throw notFound('Farm');
  if (f.owner_id !== userId) throw forbidden('Only the farm owner can manage its shifts');
  return f;
}

function validateWindow(i: ShiftInput) {
  const start = Date.parse(i.start_time), end = Date.parse(i.end_time);
  if (!(end > start)) throw invalid('The shift must end after it starts');
  if (start < Date.now() - 5 * 60_000) throw invalid('The shift must start in the future');
  if (!i.wps_confirmed || !i.water_shade_confirmed) throw invalid('Confirm WPS training/clearance and water, shade and rest before posting');
  if (i.pay_type === 'hourly' && i.rate_cents < 725) throw invalid('Hourly pay must be at least the federal minimum wage ($7.25)');
}

export async function createShift(userId: string, farmId: string, i: ShiftInput, ip: string) {
  validateWindow(i);
  return asUser(userId, async (c) => {
    const f = await ownFarm(c, userId, farmId);
    if (!f.wps_attested_at) throw invalid('Attest to the EPA Worker Protection Standard in Compliance before posting shifts');
    if (f.onboarding_status !== 'approved') throw invalid('Your farm must pass compliance review before posting shifts');
    if (!f.can_post_labor_shifts || f.suspended_at) throw invalid('Posting labor shifts is paused for this farm. Check Compliance for the document HarvestRun needs.');
    const legal = await asService((sc) => agreementsIn(sc, userId, 'farmer'));
    if (legal.blocking.length) throw invalid('Accept the updated HarvestRun agreements in Set up before posting shifts');
    const s = await one<{ id: string }>(c,
      `insert into farm_shifts (farm_id, title, description, task_type, pay_type, rate_cents, estimated_hours, estimated_crates, requires_cooler_vehicle,
         requires_heavy_lifting, wps_confirmed, water_shade_confirmed, start_time, end_time, requires_equipment)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) returning id`,
      [farmId, i.title, i.description ?? null, i.task_type, i.pay_type, i.rate_cents, i.estimated_hours, i.estimated_crates ?? null, !!i.requires_cooler_vehicle,
       !!i.requires_heavy_lifting, i.wps_confirmed, i.water_shade_confirmed, i.start_time, i.end_time, !!i.requires_equipment]);
    await audit(c, userId, 'shift.created', 'farm_shift', s!.id, { rate: i.rate_cents }, ip);
    // Alert approved workers who are online nearby (in-app + SMS/push).
    const nearby = await asService((sc) => many<{ user_id: string }>(sc,
      `select user_id from worker_profiles where farm_labor_approved and is_online and current_location is not null
         and st_dwithin(current_location, $1::geography, 40000)`, [point(f.location.lng, f.location.lat)]));
    await asService((sc) => notifyMany(sc, nearby.map((n) => n.user_id), 'shift_posted', 'New farm shift', `${f.name}: ${i.title}`, { shift_id: s!.id }));
    return s!.id;
  });
}

export async function updateShift(userId: string, shiftId: string, i: ShiftInput, ip: string) {
  validateWindow(i);
  return asUser(userId, async (c) => {
    const s = await one<{ farm_id: string; status: string }>(c, 'select farm_id, status from farm_shifts where id = $1 for update', [shiftId]);
    if (!s) throw notFound('Shift');
    await ownFarm(c, userId, s.farm_id);
    if (s.status !== 'open') throw conflict('Only open shifts can be edited. Cancel it instead.');
    await c.query(
      `update farm_shifts set title=$2, description=$3, task_type=$4, pay_type=$5, rate_cents=$6, estimated_hours=$7, estimated_crates=$8, requires_cooler_vehicle=$9,
         requires_heavy_lifting=$10, wps_confirmed=$11, water_shade_confirmed=$12, start_time=$13, end_time=$14, requires_equipment=$15, updated_at=now() where id=$1`,
      [shiftId, i.title, i.description ?? null, i.task_type, i.pay_type, i.rate_cents, i.estimated_hours, i.estimated_crates ?? null, !!i.requires_cooler_vehicle,
       !!i.requires_heavy_lifting, i.wps_confirmed, i.water_shade_confirmed, i.start_time, i.end_time, !!i.requires_equipment]);
    await audit(c, userId, 'shift.updated', 'farm_shift', shiftId, {}, ip);
  });
}

export async function cancelShift(userId: string, shiftId: string, reason: string, ip: string) {
  return asService(async (c) => {
    const s = await one<{ farm_id: string; status: string; worker_id: string | null; title: string }>(c, 'select * from farm_shifts where id = $1 for update', [shiftId]);
    if (!s) throw notFound('Shift');
    await ownFarm(c, userId, s.farm_id);
    if (!['open', 'claimed'].includes(s.status)) throw conflict('This shift has started; approve or adjust the timecard instead');
    await c.query("update farm_shifts set status = 'cancelled', cancelled_at = now(), cancel_reason = $2, updated_at = now() where id = $1", [shiftId, reason]);
    if (s.worker_id) await notify(c, s.worker_id, 'shift_update', 'Shift cancelled', `${s.title}: ${reason}`, { shift_id: shiftId });
    await audit(c, userId, 'shift.cancelled', 'farm_shift', shiftId, { reason }, ip);
  }, userId);
}

export async function farmShifts(userId: string, farmId?: string) {
  return asUser(userId, async (c) => {
    const shifts = await many<{ id: string }>(c,
      `select ${SHIFT_COLS} from farm_shifts s join farms f on f.id = s.farm_id left join app.user_names w on w.id = s.worker_id
        where f.owner_id = $1 and ($2::uuid is null or s.farm_id = $2) order by s.start_time desc limit 200`, [userId, farmId ?? null]);
    const cards = await many<{ shift_id: string }>(c, 'select * from shift_timecards where shift_id = any($1::uuid[])', [shifts.map((s) => s.id)]);
    return shifts.map((s) => ({ ...s, timecard: cards.find((t) => t.shift_id === s.id) ?? null }));
  });
}

export async function workerShifts(userId: string, here?: { lat: number; lng: number }) {
  await asService(async (c) => {
    await c.query('select app.release_stale_claims()');
    await evaluateIn(c, userId);
  });
  return asUser(userId, async (c) => {
    const w = await one<{ farm_labor_approved: boolean; has_insulated_cooler: boolean; loc: { lat: number; lng: number } | null }>(c,
      `select farm_labor_approved, has_insulated_cooler, case when current_location is null then null else ${geoJson('current_location')} end as loc from worker_profiles where user_id = $1`, [userId]);
    const origin = here ?? w?.loc ?? null;
    const open = await many<Record<string, unknown> & { id: string; requires_cooler_vehicle: boolean; compliance_reason: string | null }>(c,
      `select ${SHIFT_COLS},
              case when $2::float8 is null then null else round((st_distance(f.location, st_makepoint($3, $2)::geography) / 1609.344)::numeric, 1) end as miles_away,
              app.worker_tier_block_reason($1,
                case when s.requires_equipment then 'equipment' when s.task_type = 'hybrid_pick_deliver' then 'hybrid_pick_deliver' else 'farm_shift' end,
                array[f.state_code::text]) as compliance_reason
         from farm_shifts s join farms f on f.id = s.farm_id left join app.user_names w on w.id = s.worker_id
        where s.status = 'open' and s.end_time > now() order by miles_away nulls last, s.start_time limit 100`,
      [userId, origin?.lat ?? null, origin?.lng ?? null]);
    const mine = await many<{ id: string }>(c,
      `select ${SHIFT_COLS} from farm_shifts s join farms f on f.id = s.farm_id left join app.user_names w on w.id = s.worker_id
        where s.worker_id = $1 and s.status in ('claimed', 'in_progress', 'pending_approval') order by s.start_time`, [userId]);
    const cards = await many<{ shift_id: string }>(c, 'select * from shift_timecards where shift_id = any($1::uuid[])', [mine.map((s) => s.id)]);
    const blocked = !w?.farm_labor_approved ? 'Farm shifts need Farm Labor approval' : null;
    const pref = await one<{ preferred_gig_types: string }>(c, 'select preferred_gig_types from user_preferences where user_id = $1', [userId]);
    const shiftsHidden = pref?.preferred_gig_types === 'deliveries';
    return {
      blocked_reason: blocked,
      shifts_hidden: shiftsHidden,
      open: (shiftsHidden ? [] : open).map((s) => {
        const { compliance_reason, ...rest } = s;
        return { ...rest, blocked_reason: compliance_reason ?? blocked ?? (rest.requires_cooler_vehicle && !w?.has_insulated_cooler ? 'Needs a verified cooler vehicle' : null) };
      }),
      mine: mine.map((s) => ({ ...s, timecard: cards.find((t) => t.shift_id === s.id) ?? null })),
    };
  });
}

export async function claimShift(userId: string, shiftId: string, ip: string) {
  await evaluateWorkerTierStatus(userId);
  return asService(async (c) => {
    const s = await one<{ farm_id: string; title: string; start_time: string }>(c, 'select * from app.claim_shift($1, $2)', [shiftId, userId]);
    const f = await one<{ owner_id: string }>(c, 'select owner_id from farms where id = $1', [s!.farm_id]);
    const w = await one<{ full_name: string }>(c, 'select full_name from users where id = $1', [userId]);
    await notify(c, f!.owner_id, 'shift_update', 'Shift claimed', `${w!.full_name} claimed "${s!.title}"`, { shift_id: shiftId });
    await audit(c, userId, 'shift.claimed', 'farm_shift', shiftId, {}, ip);
    return s;
  }, userId);
}

type Fix = { lat: number; lng: number; accuracy_m: number };

function checkAccuracy(fix: Fix) {
  if (!(fix.accuracy_m >= 0) || fix.accuracy_m > MAX_GPS_ACCURACY_M) {
    throw invalid(`GPS accuracy is ${Math.round(fix.accuracy_m)} m; move into the open and try again (need ${MAX_GPS_ACCURACY_M} m or better)`);
  }
}

/** Geofence is enforced by the shift_timecards trigger (≤200 m from the farm pin). */
export async function clockIn(userId: string, shiftId: string, fix: Fix, ip: string) {
  checkAccuracy(fix);
  return asService(async (c) => {
    const s = await one<{ worker_id: string; status: string; start_time: string; end_time: string; farm_id: string; title: string }>(c, 'select * from farm_shifts where id = $1 for update', [shiftId]);
    if (!s) throw notFound('Shift');
    if (s.worker_id !== userId) throw forbidden('This shift is not yours');
    if (s.status !== 'claimed') throw conflict('You are already clocked in, or the shift is closed');
    if (Date.now() < Date.parse(s.start_time) - 30 * 60_000) throw conflict('You can clock in up to 30 minutes before the start');
    if (Date.now() > Date.parse(s.end_time)) throw conflict('This shift has ended');
    const t = await one<{ clock_in_distance_m: number }>(c,
      `insert into shift_timecards (shift_id, worker_id, clock_in_at, clock_in_location, clock_in_accuracy_m, clock_in_distance_m)
       values ($1, $2, now(), $3, $4, 0) returning clock_in_distance_m`, [shiftId, userId, point(fix.lng, fix.lat), fix.accuracy_m]);
    await c.query("update farm_shifts set status = 'in_progress', claim_expires_at = null, updated_at = now() where id = $1", [shiftId]);
    const f = await one<{ owner_id: string }>(c, 'select owner_id from farms where id = $1', [s.farm_id]);
    await notify(c, f!.owner_id, 'clock_event', 'Worker clocked in', `${s.title} · ${t!.clock_in_distance_m} m from the farm pin`, { shift_id: shiftId });
    await audit(c, userId, 'shift.clock_in', 'farm_shift', shiftId, { distance_m: t!.clock_in_distance_m, accuracy_m: fix.accuracy_m }, ip);
    return t;
  }, userId);
}

export async function clockOut(userId: string, shiftId: string, fix: Fix, crates: number | null, ip: string) {
  checkAccuracy(fix);
  return asService(async (c) => {
    const s = await one<{ worker_id: string; status: string; pay_type: string; farm_id: string; title: string }>(c, 'select * from farm_shifts where id = $1 for update', [shiftId]);
    if (!s) throw notFound('Shift');
    if (s.worker_id !== userId) throw forbidden('This shift is not yours');
    if (s.status !== 'in_progress') throw conflict('Clock in first');
    if (s.pay_type === 'per_crate' && (crates == null || crates < 0)) throw invalid('Enter the number of crates you picked');
    const t = await one<{ clock_out_distance_m: number }>(c,
      `update shift_timecards set clock_out_at = now(), clock_out_location = $2, clock_out_accuracy_m = $3, crates_logged = $4
        where shift_id = $1 returning clock_out_distance_m`, [shiftId, point(fix.lng, fix.lat), fix.accuracy_m, crates]);
    await c.query("update farm_shifts set status = 'pending_approval', updated_at = now() where id = $1", [shiftId]);
    const f = await one<{ owner_id: string }>(c, 'select owner_id from farms where id = $1', [s.farm_id]);
    await notify(c, f!.owner_id, 'clock_event', 'Timecard ready for approval', s.title, { shift_id: shiftId });
    await audit(c, userId, 'shift.clock_out', 'farm_shift', shiftId, { distance_m: t!.clock_out_distance_m }, ip);
    return t;
  }, userId);
}

/**
 * Farmer approves (optionally adjusting hours/crates with a note). The farm is charged wages + 15%,
 * ledger rows are written, and the worker's transfer is attempted.
 */
export async function approveTimecard(userId: string, shiftId: string, adj: { hours?: number; crates?: number; note?: string | null }, ip: string) {
  const out = await asService(async (c) => {
    const s = await one<{ farm_id: string; status: string; worker_id: string; pay_type: 'hourly' | 'per_crate'; rate_cents: number; title: string }>(c,
      'select * from farm_shifts where id = $1 for update', [shiftId]);
    if (!s) throw notFound('Shift');
    await ownFarm(c, userId, s.farm_id);
    if (s.status !== 'pending_approval') throw conflict('The worker has not clocked out yet');
    const t = await one<{ clock_in_at: Date; clock_out_at: Date; crates_logged: number | null }>(c, 'select * from shift_timecards where shift_id = $1 for update', [shiftId]);
    const measured = hoursBetween(t!.clock_in_at.toISOString(), t!.clock_out_at.toISOString());
    const hours = adj.hours ?? measured;
    const crates = adj.crates ?? t!.crates_logged ?? 0;
    const adjusted = (adj.hours != null && adj.hours !== measured) || (adj.crates != null && adj.crates !== t!.crates_logged);
    if (adjusted && !adj.note?.trim()) throw invalid('Add a note explaining the adjustment; the worker will see it');
    if (hours < 0 || hours > 16) throw invalid('Hours must be between 0 and 16');
    const split = shiftSplit({ pay_type: s.pay_type, rate_cents: s.rate_cents, hours_worked: hours, crates });

    const billing = await one<{ stripe_customer_id: string | null; default_payment_method: string | null }>(c,
      'select u.stripe_customer_id, p.default_payment_method from users u left join customer_profiles p on p.user_id = u.id where u.id = $1', [userId]);
    const charge = split.total_billed_to_farm_cents > 0
      ? await pay.chargeNow({ amountCents: split.total_billed_to_farm_cents, customerId: billing?.stripe_customer_id ?? null, paymentMethod: billing?.default_payment_method ?? null,
          description: `HarvestRun labor: ${s.title}`, metadata: { shift_id: shiftId }, idempotencyKey: `shift_charge_${shiftId}` })
      : null;
    if (charge) {
      await c.query(`insert into payments (shift_id, payer_id, provider, provider_intent_id, provider_charge_id, status, amount_authorized_cents, amount_captured_cents)
                     values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict do nothing`,
        [shiftId, userId, charge.provider, charge.intentId, charge.chargeId, charge.status === 'succeeded' ? 'succeeded' : 'processing',
         split.total_billed_to_farm_cents, charge.status === 'succeeded' ? split.total_billed_to_farm_cents : 0]);
    }
    await c.query(`update shift_timecards set approved_hours = $2, approved_crates = $3, approved_by = $4, approved_at = now(), adjustment_note = $5 where shift_id = $1`,
      [shiftId, s.pay_type === 'hourly' ? hours : null, s.pay_type === 'per_crate' ? crates : null, userId, adj.note ?? null]);
    await c.query(`update farm_shifts set status = 'completed', total_worker_payout_cents = $2, platform_fee_cents = $3, updated_at = now() where id = $1`,
      [shiftId, split.worker_payout_cents, split.platform_fee_cents]);
    await writeShiftLedger(c, shiftId, s.worker_id, split.worker_payout_cents, hours, charge?.provider ?? pay.provider());
    await c.query('select app.count_completed_gig($1)', [s.worker_id]);
    await notify(c, s.worker_id, 'payout', adjusted ? 'Timecard approved with changes' : 'Timecard approved',
      `${(split.worker_payout_cents / 100).toFixed(2)} USD${adjusted ? ` · ${adj.note}` : ''}`, { shift_id: shiftId });
    await audit(c, userId, 'shift.approved', 'farm_shift', shiftId, { hours, crates, adjusted, billed: split.total_billed_to_farm_cents }, ip);
    return split;
  }, userId);
  processPendingTransfers({ shiftId }).catch((e) => log('error', { msg: 'shift transfer failed', shift_id: shiftId, error: String(e) }));
  return out;
}
