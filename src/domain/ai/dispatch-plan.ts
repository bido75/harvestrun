// Multi-stop batching for dispatch. The deterministic planner always runs; a model may propose
// a different grouping, but every proposal is re-timed and re-checked here (cold-chain transit
// limit, vehicle capacity, no duplicate or unknown orders) before anyone sees it.
import { distanceMeters, METERS_PER_MILE } from '../geo';
import type { GeoPoint, VehicleType } from '../types';

export const MAX_COLD_CHAIN_TRANSIT_MIN = 90;
export const MAX_STOPS_PER_LOOP = 4;
const ROAD_FACTOR = 1.25;
const AVG_MPH = 40;
const DWELL_MIN = 5;
/** Pounds each vehicle class may carry on one loop. */
export const VEHICLE_CAPACITY_LBS: Record<VehicleType, number> = { sedan: 40, suv: 150, pickup_truck: 600, refrigerated_van: 1000 };
const VEHICLES_BY_SIZE: VehicleType[] = ['sedan', 'suv', 'pickup_truck', 'refrigerated_van'];
const FARM_CLUSTER_MILES = 10;
const DROP_CLUSTER_MILES = 15;

export interface PlanOrder {
  id: string;
  order_number?: number;
  farm_id: string;
  farm_name?: string;
  farm: GeoPoint;
  delivery: GeoPoint;
  weight_lbs: number;
  requires_cold_chain: boolean;
  mode: 'express_delivery' | 'scheduled_batch' | 'hybrid_pick_deliver';
  status: string;
  /** 2 = meat (frozen/chilled), 1 = other chilled (dairy, eggs, cold-chain), 0 = hardy produce. */
  perishability?: number;
}

/** Perishability tier used to order drop-offs: meat first, then other chilled goods, then hardy produce. */
export function perishabilityRank(categories: readonly string[], requiresColdChain: boolean): number {
  if (categories.includes('meat')) return 2;
  if (requiresColdChain || categories.includes('dairy') || categories.includes('eggs')) return 1;
  return 0;
}
const tier = (o: PlanOrder) => o.perishability ?? (o.requires_cold_chain ? 1 : 0);

export interface PlanShift {
  id: string;
  farm_id: string;
  task_type: string;
  start_time: string;
  estimated_hours: number;
}

export interface Batch {
  order_ids: string[];
  farm_ids: string[];
  stops: { kind: 'pickup' | 'dropoff'; order_id: string; farm_id: string }[];
  total_miles: number;
  total_minutes: number;
  max_cold_chain_transit_min: number | null;
  total_weight_lbs: number;
  vehicle_required: VehicleType;
  needs_cooler: boolean;
  hybrid_shift_id: string | null;
  rationale?: string;
}

export interface Proposal {
  order_ids: string[];
  hybrid_shift_id?: string | null;
  rationale?: string;
}

const miles = (a: GeoPoint, b: GeoPoint) => (distanceMeters(a, b) / METERS_PER_MILE) * ROAD_FACTOR;
const minutes = (a: GeoPoint, b: GeoPoint) => (miles(a, b) / AVG_MPH) * 60;

/** Time a loop: all pickups (grouped by farm, in given order), then drop-offs in the given order. */
export function evaluateLoop(orders: PlanOrder[], hybridShiftId: string | null = null): { batch: Batch; problems: string[] } {
  const problems: string[] = [];
  const farmOrder: string[] = [];
  for (const o of orders) if (!farmOrder.includes(o.farm_id)) farmOrder.push(o.farm_id);
  const pickups = farmOrder.flatMap((fid) => orders.filter((o) => o.farm_id === fid));
  const stops: Batch['stops'] = [
    ...pickups.map((o) => ({ kind: 'pickup' as const, order_id: o.id, farm_id: o.farm_id })),
    ...orders.map((o) => ({ kind: 'dropoff' as const, order_id: o.id, farm_id: o.farm_id })),
  ];
  let t = 0, m = 0;
  let here: GeoPoint | null = null;
  const pickedAt = new Map<string, number>();
  const transit = new Map<string, number>();
  for (const s of stops) {
    const o = orders.find((x) => x.id === s.order_id)!;
    const at = s.kind === 'pickup' ? o.farm : o.delivery;
    if (here) { t += minutes(here, at); m += miles(here, at); }
    const samePlace = here && distanceMeters(here, at) < 50;
    if (!samePlace) t += DWELL_MIN;
    here = at;
    if (s.kind === 'pickup') pickedAt.set(o.id, t);
    else transit.set(o.id, t - pickedAt.get(o.id)!);
  }
  const weight = orders.reduce((s, o) => s + o.weight_lbs, 0);
  const vehicle = VEHICLES_BY_SIZE.find((v) => VEHICLE_CAPACITY_LBS[v] >= weight);
  if (!vehicle) problems.push(`Too heavy for one vehicle (${Math.round(weight)} lb)`);
  const cold = orders.filter((o) => o.requires_cold_chain);
  const maxTransit = cold.length ? Math.max(...cold.map((o) => transit.get(o.id)!)) : null;
  if (maxTransit != null && maxTransit > MAX_COLD_CHAIN_TRANSIT_MIN) problems.push(`Cold-chain transit ${Math.round(maxTransit)} min exceeds ${MAX_COLD_CHAIN_TRANSIT_MIN} min`);
  if (orders.length > MAX_STOPS_PER_LOOP) problems.push(`More than ${MAX_STOPS_PER_LOOP} orders in one loop`);
  return {
    problems,
    batch: {
      order_ids: orders.map((o) => o.id), farm_ids: farmOrder, stops,
      total_miles: Math.round(m * 10) / 10, total_minutes: Math.round(t),
      max_cold_chain_transit_min: maxTransit == null ? null : Math.round(maxTransit),
      total_weight_lbs: Math.round(weight * 10) / 10, vehicle_required: vehicle ?? 'refrigerated_van',
      needs_cooler: cold.length > 0, hybrid_shift_id: hybridShiftId,
    },
  };
}

/**
 * Order drop-offs: the most perishable tier first (meat before chilled before hardy produce),
 * nearest-neighbour from the last farm within a tier. Ties break on order id so the result is stable.
 */
export function sequence(orders: PlanOrder[]): PlanOrder[] {
  if (orders.length < 2) return orders;
  const farms: string[] = [];
  for (const o of orders) if (!farms.includes(o.farm_id)) farms.push(o.farm_id);
  let here = orders.find((o) => o.farm_id === farms[farms.length - 1])!.farm;
  const left = [...orders], out: PlanOrder[] = [];
  while (left.length) {
    left.sort((a, b) => tier(b) - tier(a) || distanceMeters(here, a.delivery) - distanceMeters(here, b.delivery) || a.id.localeCompare(b.id));
    const next = left.shift()!;
    out.push(next);
    here = next.delivery;
  }
  return out;
}

/** Orders eligible for batching: unassigned and ready, or scheduled batch orders being prepared. */
export function batchable(o: PlanOrder) {
  return o.status === 'ready_for_pickup' || (o.mode === 'scheduled_batch' && ['pending', 'preparing'].includes(o.status));
}

/** Hybrid Pick & Deliver: pair hybrid orders with an open harvest shift at the same farm in the next 24 h. */
export function hybridShiftFor(orders: PlanOrder[], shifts: PlanShift[], now = Date.now()): string | null {
  const hybrid = orders.filter((o) => o.mode === 'hybrid_pick_deliver');
  if (!hybrid.length) return null;
  const s = shifts
    .filter((x) => hybrid.some((o) => o.farm_id === x.farm_id) && ['harvest', 'hybrid_pick_deliver'].includes(x.task_type))
    .filter((x) => { const st = Date.parse(x.start_time); return st >= now - 3600_000 && st <= now + 24 * 3600_000; })
    .sort((a, b) => Date.parse(a.start_time) - Date.parse(b.start_time))[0];
  return s?.id ?? null;
}

/** Deterministic greedy planner: seed with the oldest order, add nearby ones while the loop stays valid. */
export function planBatches(all: PlanOrder[], shifts: PlanShift[] = [], now = Date.now()): Batch[] {
  const pool = all.filter(batchable);
  const used = new Set<string>();
  const batches: Batch[] = [];
  for (const seed of pool) {
    if (used.has(seed.id)) continue;
    let group = [seed];
    const candidates = pool
      .filter((o) => !used.has(o.id) && o.id !== seed.id)
      .filter((o) => miles(o.farm, seed.farm) <= FARM_CLUSTER_MILES && miles(o.delivery, seed.delivery) <= DROP_CLUSTER_MILES)
      .sort((a, b) => miles(a.delivery, seed.delivery) - miles(b.delivery, seed.delivery));
    for (const c of candidates) {
      if (group.length >= MAX_STOPS_PER_LOOP) break;
      const trial = sequence([...group, c]);
      if (!evaluateLoop(trial).problems.length) group = trial;
    }
    group.forEach((o) => used.add(o.id));
    const { batch } = evaluateLoop(group, hybridShiftFor(group, shifts, now));
    batches.push({ ...batch, rationale: group.length > 1 ? `${group.length} nearby orders in one loop` : 'Single delivery' });
  }
  return batches;
}

/**
 * Post-validate a model's proposal. Unknown or duplicate ids are dropped, each loop is re-timed with
 * the deterministic estimator, invalid loops are rejected, and anything left over is planned greedily.
 */
export function validateProposal(proposals: Proposal[], all: PlanOrder[], shifts: PlanShift[] = [], now = Date.now()) {
  const byId = new Map(all.filter(batchable).map((o) => [o.id, o]));
  const seen = new Set<string>();
  const accepted: Batch[] = [];
  const rejected: { order_ids: string[]; reason: string }[] = [];
  for (const p of proposals) {
    const ids = [...new Set(p.order_ids)].filter((id) => byId.has(id) && !seen.has(id));
    if (!ids.length) { rejected.push({ order_ids: p.order_ids, reason: 'No valid, unassigned orders' }); continue; }
    // Drop-off order is always re-sequenced deterministically (perishability first), whatever the model said.
    const group = sequence(ids.map((id) => byId.get(id)!));
    const { batch, problems } = evaluateLoop(group);
    if (problems.length) { rejected.push({ order_ids: ids, reason: problems.join('; ') }); continue; }
    let shiftId: string | null = null;
    if (p.hybrid_shift_id) {
      const s = shifts.find((x) => x.id === p.hybrid_shift_id);
      if (s && group.some((o) => o.farm_id === s.farm_id && o.mode === 'hybrid_pick_deliver')) shiftId = s.id;
      else rejected.push({ order_ids: ids, reason: 'Suggested shift is not at this farm; pairing dropped' });
    }
    ids.forEach((id) => seen.add(id));
    accepted.push({ ...batch, hybrid_shift_id: shiftId ?? hybridShiftFor(group, shifts, now), rationale: p.rationale?.slice(0, 300) });
  }
  const leftovers = all.filter((o) => byId.has(o.id) && !seen.has(o.id));
  return { batches: [...accepted, ...planBatches(leftovers, shifts, now)], rejected };
}
