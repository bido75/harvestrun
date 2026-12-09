// Delivery Pricing & Driver Guarantee Engine. Pure functions, integer cents, no I/O.
//
// Customers pay a transparent delivery fee: Neighborhood Batch is cheaper (planned, shared route);
// Express is on demand and can carry a visible peak multiplier (max 1.5x) when it is busy.
// Drivers are paid the higher of an $18/hr active-time floor and a mileage (+ per-stop) floor,
// plus a rush bonus at peak, plus 100% of tips. Peak incentives are opt-in: nothing here ever
// penalizes a worker for declining a gig or not working a peak window.

export const DELIVERY_PRICING = {
  // Customer fees
  EXPRESS_BASE_CENTS: 899,
  EXPRESS_PER_MILE_CENTS: 95,
  BATCH_BASE_CENTS: 699,
  BATCH_PER_MILE_CENTS: 25,
  BATCH_DEFAULT_MULTIPLIER: 1.0,
  /** Batches never surge above this, even when Express does. */
  BATCH_MAX_MULTIPLIER: 1.1,
  /** At checkout the route is not planned yet: an order's share of the loop is its road miles / this. */
  BATCH_ASSUMED_STOPS_PER_ROUTE: 4,

  // Peak multiplier
  MAX_MULTIPLIER: 1.5,
  SCHEDULE_BONUS: 0.15,
  DEMAND_BONUS_MIN: 0.1,
  DEMAND_BONUS_MAX: 0.25,
  WEATHER_BONUS: 0.1,

  // Driver guarantee
  DRIVER_HOURLY_FLOOR_CENTS: 1800,
  DRIVER_MILE_RATE_CENTS: 65,
  EXPRESS_RUSH_BONUS_CENTS: 300,
  BATCH_STOP_BONUS_CENTS: 125,
  /** Loading at the farm and handing off at the door, added to drive time for a single delivery. */
  HANDOFF_MINUTES: 10,
} as const;

/**
 * Peak windows, in the server's local time (same clock as the batch window).
 * day: 0 = Sunday ... 6 = Saturday. Hours are [start, end).
 */
export const PEAK_WINDOWS: { days: number[]; startHour: number; endHour: number; label: string }[] = [
  { days: [0, 6], startHour: 8, endHour: 14, label: 'Weekend market rush' },
  { days: [1, 2, 3, 4, 5], startHour: 17, endHour: 19, label: 'Dinner rush' },
  { days: [0, 1, 2, 3, 4, 5, 6], startHour: 6, endHour: 8, label: 'Early harvest rush' },
];

export type DeliveryMode = 'express_delivery' | 'scheduled_batch' | 'hybrid_pick_deliver';

export interface ZoneMetrics {
  at: Date;
  /** Unclaimed on-demand gigs near the farm. */
  openGigs: number;
  /** Workers online near the farm. */
  onlineDrivers: number;
  adverseWeather: boolean;
}

export interface PeakResult {
  multiplier: number;
  breakdown: { scheduleBonus: number; demandBonus: number; weatherBonus: number };
  isPeakActive: boolean;
  /** Human label of the active schedule window, if any. */
  window: string | null;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
/** miles x rate in cents, computed on hundredths of a mile so 2.3 mi x 25 is 57.5, not 57.4999... */
const perMile = (miles: number, rateCents: number) => (Math.round(Math.max(0, miles) * 100) * rateCents) / 100;

export function peakWindowAt(at: Date): string | null {
  const day = at.getDay();
  const hour = at.getHours();
  return PEAK_WINDOWS.find((w) => w.days.includes(day) && hour >= w.startHour && hour < w.endHour)?.label ?? null;
}

/** 0 when drivers keep up; 0.10 once open gigs outnumber drivers, rising to 0.25 at 2x or with nobody online. */
export function demandBonus(openGigs: number, onlineDrivers: number): number {
  const { DEMAND_BONUS_MIN: lo, DEMAND_BONUS_MAX: hi } = DELIVERY_PRICING;
  if (openGigs <= 0 || openGigs <= onlineDrivers) return 0;
  if (onlineDrivers <= 0) return hi;
  const ratio = openGigs / onlineDrivers; // > 1 here
  return r2(Math.min(hi, lo + (ratio - 1) * (hi - lo)));
}

/** M_rush = min(1.50, 1.00 + scheduleBonus + demandBonus + weatherBonus). */
export function calculatePeakMultiplier(z: ZoneMetrics): PeakResult {
  const window = peakWindowAt(z.at);
  const scheduleBonus = window ? DELIVERY_PRICING.SCHEDULE_BONUS : 0;
  const demand = demandBonus(z.openGigs, z.onlineDrivers);
  const weatherBonus = z.adverseWeather ? DELIVERY_PRICING.WEATHER_BONUS : 0;
  const multiplier = r2(Math.min(DELIVERY_PRICING.MAX_MULTIPLIER, 1 + scheduleBonus + demand + weatherBonus));
  return { multiplier, breakdown: { scheduleBonus, demandBonus: demand, weatherBonus }, isPeakActive: multiplier > 1, window };
}

export const OFF_PEAK: PeakResult = { multiplier: 1, breakdown: { scheduleBonus: 0, demandBonus: 0, weatherBonus: 0 }, isPeakActive: false, window: null };

/** Miles of a planned loop an order is charged for before the route exists. */
export function estimatedStopShareMiles(roadMiles: number): number {
  return Math.round((roadMiles / DELIVERY_PRICING.BATCH_ASSUMED_STOPS_PER_ROUTE) * 10) / 10;
}

/** Batch multiplier: 1.00 by default, never above the 1.10 batch cap. */
export function batchMultiplier(m: number = DELIVERY_PRICING.BATCH_DEFAULT_MULTIPLIER): number {
  return Math.max(1, Math.min(DELIVERY_PRICING.BATCH_MAX_MULTIPLIER, m));
}

/**
 * Customer delivery fee.
 *  Express / Pick & Deliver: round((899 + miles * 95) * multiplier)
 *  Batch: round((699 + stopShareMiles * 25) * batchMultiplier)
 */
export function calculateCustomerDeliveryFee(p: { mode: DeliveryMode; miles: number; stopShareMiles?: number; multiplier?: number }): number {
  const m = p.multiplier ?? 1;
  if (p.mode === 'scheduled_batch') {
    const share = p.stopShareMiles ?? estimatedStopShareMiles(p.miles);
    return Math.round((DELIVERY_PRICING.BATCH_BASE_CENTS + perMile(share, DELIVERY_PRICING.BATCH_PER_MILE_CENTS)) * batchMultiplier(m));
  }
  const mult = Math.max(1, Math.min(DELIVERY_PRICING.MAX_MULTIPLIER, m));
  return Math.round((DELIVERY_PRICING.EXPRESS_BASE_CENTS + perMile(p.miles, DELIVERY_PRICING.EXPRESS_PER_MILE_CENTS)) * mult);
}

export interface DriverPayout {
  timeFloorCents: number;
  /** Express: miles x rate. Batch: miles x rate + stops x stop bonus. */
  distanceFloorCents: number;
  rushBonusCents: number;
  /** max(time floor, distance floor) + rush bonus. Excludes tips. */
  baseGuaranteeCents: number;
  tipsCents: number;
  /** baseGuarantee + 100% of tips. */
  totalPayoutCents: number;
  /** Gross $/hr over the estimated active time, in cents. */
  effectiveHourlyCents: number;
}

/** Guaranteed upfront driver pay (SPEC: time floor vs mileage/stop floor, + rush bonus, + 100% tips). */
export function calculateDriverGuaranteedPayout(p: {
  mode: DeliveryMode;
  estMinutes: number;
  totalMiles: number;
  stopsCount?: number;
  isPeakActive?: boolean;
  /** Batch only: route-level rush bonus (express uses the fixed $3 when peak is active). */
  rushBonusCents?: number;
  tipsCents?: number;
}): DriverPayout {
  const D = DELIVERY_PRICING;
  const minutes = Math.max(0, p.estMinutes);
  const timeFloorCents = Math.round((minutes / 60) * D.DRIVER_HOURLY_FLOOR_CENTS);
  const batch = p.mode === 'scheduled_batch';
  const distanceFloorCents = batch
    ? Math.round(perMile(p.totalMiles, D.DRIVER_MILE_RATE_CENTS) + Math.max(1, p.stopsCount ?? 1) * D.BATCH_STOP_BONUS_CENTS)
    : Math.round(perMile(p.totalMiles, D.DRIVER_MILE_RATE_CENTS));
  const rushBonusCents = batch ? Math.max(0, Math.round(p.rushBonusCents ?? 0)) : p.isPeakActive ? D.EXPRESS_RUSH_BONUS_CENTS : 0;
  const baseGuaranteeCents = Math.max(timeFloorCents, distanceFloorCents) + rushBonusCents;
  const tipsCents = Math.max(0, Math.round(p.tipsCents ?? 0));
  const totalPayoutCents = baseGuaranteeCents + tipsCents;
  return {
    timeFloorCents, distanceFloorCents, rushBonusCents, baseGuaranteeCents, tipsCents, totalPayoutCents,
    effectiveHourlyCents: minutes > 0 ? Math.round((totalPayoutCents / minutes) * 60) : 0,
  };
}

/** Active minutes for one delivery: drive time plus loading and handoff. */
export function singleDeliveryMinutes(driveMinutes: number): number {
  return Math.max(0, Math.round(driveMinutes)) + DELIVERY_PRICING.HANDOFF_MINUTES;
}

/** Split a route-level guarantee across its orders so each order settles its own share (remainder to the first). */
export function allocateRouteGuarantee(totalCents: number, orders: number): number[] {
  if (orders <= 0) return [];
  const each = Math.floor(totalCents / orders);
  return Array.from({ length: orders }, (_, i) => each + (i === 0 ? totalCents - each * orders : 0));
}
