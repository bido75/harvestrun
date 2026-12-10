// SPEC §4 unit economics. Pure functions, integer cents, no I/O.
import { calculateCustomerDeliveryFee, DELIVERY_PRICING } from './delivery-pricing';

export const PRICING = {
  /** Delivery fees live in the delivery pricing engine (./delivery-pricing); mirrored here for older callers. */
  EXPRESS_BASE_CENTS: DELIVERY_PRICING.EXPRESS_BASE_CENTS,
  EXPRESS_PER_MILE_CENTS: DELIVERY_PRICING.EXPRESS_PER_MILE_CENTS,
  BATCH_BASE_CENTS: DELIVERY_PRICING.BATCH_BASE_CENTS,
  BATCH_PER_MILE_CENTS: DELIVERY_PRICING.BATCH_PER_MILE_CENTS,
  HYBRID_PICK_FEE_CENTS: 600,
  SERVICE_FEE_RATE: 0.06,
  VARIABLE_WEIGHT_HOLD_BUFFER: 0.15,
  DEFAULT_FARM_COMMISSION: 0.1,
  LABOR_MARKUP_RATE: 0.15,
  BATCH_WINDOW: { startHour: 16, endHour: 19 },
} as const;

export type Mode = 'express_delivery' | 'scheduled_batch' | 'hybrid_pick_deliver';

/**
 * Live animals. A butchered animal is the animal's price plus a processing charge (base + per lb of
 * dressed/hanging weight). The dressed weight is estimated from live weight x yield and only known
 * after slaughter, so the per-lb part is held with the usual 15% buffer and billed on the real weight,
 * capped at that buffer (the customer never pays more than they authorized).
 */
export const LIVESTOCK = {
  PROCESSING_BASE_CENTS: 4500,
  PROCESSING_PER_DRESSED_LB_CENTS: 150,
  /** Paid to the gig hauler on top of the express delivery fee for live-animal transport. */
  LIVE_HAUL_FEE_CENTS: 2500,
  BUTCHER_LEAD_MINUTES: 24 * 60,
  LIVE_PICKUP_LEAD_MINUTES: 90,
} as const;

export type LivestockFulfillment = 'butcher_delivery' | 'live_pickup';

export function estimatedDressedLbs(liveWeightLbs: number, yieldPct: number): number {
  return Math.round(liveWeightLbs * yieldPct * 0.1) / 10;
}

export function processingFeeCents(dressedLbs: number): number {
  return LIVESTOCK.PROCESSING_BASE_CENTS + round(LIVESTOCK.PROCESSING_PER_DRESSED_LB_CENTS * dressedLbs);
}

/** Dressed weight that is billed: the real weight, but never more than the estimate + the hold buffer. */
export function billableDressedLbs(finalLbs: number, estimatedLbs: number): number {
  return Math.min(finalLbs, Math.floor(estimatedLbs * (1 + PRICING.VARIABLE_WEIGHT_HOLD_BUFFER) * 10 + 1e-9) / 10);
}

/** Price of one live animal: a flat price per head, or $/lb of live weight. */
export function animalPriceCents(a: { price_basis: 'per_head' | 'per_lb_live'; unit_price_cents: number; price_per_lb_live_cents?: number | null; live_weight_lbs: number }): number {
  return a.price_basis === 'per_lb_live' && a.price_per_lb_live_cents ? round(a.price_per_lb_live_cents * a.live_weight_lbs) : a.unit_price_cents;
}

const round = (n: number) => Math.round(n);

/**
 * Customer delivery fee. Express and Pick & Deliver: $8.99 + $0.95/mi, times the peak multiplier.
 * Neighborhood Batch: $6.99 + $0.25/mi of the order's share of the route (no peak surge by default).
 */
export function deliveryFeeCents(mode: Mode, miles: number, opts: { multiplier?: number; stopShareMiles?: number } = {}): number {
  return calculateCustomerDeliveryFee({ mode, miles, multiplier: opts.multiplier, stopShareMiles: opts.stopShareMiles });
}

export function pickFeeCents(mode: Mode): number {
  return mode === 'hybrid_pick_deliver' ? PRICING.HYBRID_PICK_FEE_CENTS : 0;
}

export function serviceFeeCents(subtotalCents: number): number {
  return round(subtotalCents * PRICING.SERVICE_FEE_RATE);
}

export interface LineInput {
  unit_price_cents: number;
  quantity: number;
  is_variable_weight: boolean;
  /** Estimated weight per unit (lbs) for variable-weight items. */
  estimated_weight_lbs: number | null;
  /** Live animal sent to the butcher: estimated dressed weight that the processing charge is based on. */
  processing_dressed_lbs?: number | null;
}

/** Per-lb processing part of a butchered animal, the part that varies with the real dressed weight. */
function variableProcessingCents(line: LineInput): number {
  return line.processing_dressed_lbs ? round(LIVESTOCK.PROCESSING_PER_DRESSED_LB_CENTS * line.processing_dressed_lbs) * line.quantity : 0;
}

/** Variable-weight lines are priced per lb on estimated weight; others per unit. */
export function estimatedLineCents(line: LineInput): number {
  if (line.processing_dressed_lbs) {
    return (line.unit_price_cents + processingFeeCents(line.processing_dressed_lbs)) * line.quantity;
  }
  if (line.is_variable_weight) {
    return round(line.unit_price_cents * (line.estimated_weight_lbs ?? 0) * line.quantity);
  }
  return line.unit_price_cents * line.quantity;
}

export function finalLineCents(unitPriceCents: number, finalWeightLbs: number): number {
  return round(unitPriceCents * finalWeightLbs);
}

export interface Quote {
  subtotal_cents: number;
  variable_subtotal_cents: number;
  delivery_fee_cents: number;
  pick_fee_cents: number;
  service_fee_cents: number;
  tip_cents: number;
  /** Sales tax from Stripe Tax when enabled; 0 otherwise. */
  tax_cents: number;
  total_cents: number;
  /** Extra held on the card while meat is weighed (15% of variable lines + its service fee and tax). */
  hold_buffer_cents: number;
  authorized_amount_cents: number;
}

export function quoteOrder(params: {
  lines: LineInput[];
  mode: Mode;
  miles: number;
  tip_cents: number;
  tax_cents?: number;
  /** Live-animal pickup: the hauler's surcharge is added to the pick/handling fee the worker keeps. */
  live_haul?: boolean;
  /** Peak multiplier for on-demand delivery (1.00-1.50). Defaults to 1.00. */
  multiplier?: number;
}): Quote {
  const subtotal = params.lines.reduce((s, l) => s + estimatedLineCents(l), 0);
  const variable = params.lines
    .reduce((s, l) => s + (l.is_variable_weight && !l.processing_dressed_lbs ? estimatedLineCents(l) : variableProcessingCents(l)), 0);
  const delivery = deliveryFeeCents(params.mode, params.miles, { multiplier: params.multiplier });
  const pick = pickFeeCents(params.mode) + (params.live_haul ? LIVESTOCK.LIVE_HAUL_FEE_CENTS : 0);
  const service = serviceFeeCents(subtotal);
  const tip = Math.max(0, round(params.tip_cents));
  const tax = Math.max(0, round(params.tax_cents ?? 0));
  const total = subtotal + delivery + pick + service + tip + tax;
  const bufferBase = round(variable * PRICING.VARIABLE_WEIGHT_HOLD_BUFFER);
  const buffer = bufferBase + round(bufferBase * PRICING.SERVICE_FEE_RATE) + (subtotal > 0 ? round((bufferBase * tax) / subtotal) : 0);
  return {
    subtotal_cents: subtotal,
    variable_subtotal_cents: variable,
    delivery_fee_cents: delivery,
    pick_fee_cents: pick,
    service_fee_cents: service,
    tip_cents: tip,
    tax_cents: tax,
    total_cents: total,
    hold_buffer_cents: buffer,
    authorized_amount_cents: total + buffer,
  };
}

export interface OrderSplit {
  customer_total_cents: number;
  farmer_payout_cents: number;
  worker_payout_cents: number;
  worker_delivery_cents: number;
  worker_tip_cents: number;
  /** What the platform adds so the driver reaches the guaranteed floor (0 when the fees already cover it). */
  driver_guarantee_topup_cents: number;
  platform_revenue_cents: number;
  /** Collected for the state and remitted; never platform revenue. */
  sales_tax_cents: number;
}

/** SPEC §4.2. Every cent of the customer total lands with exactly one party. */
export function orderSplit(o: {
  subtotal_cents: number;
  delivery_fee_cents: number;
  pick_fee_cents?: number;
  service_fee_cents: number;
  tip_cents: number;
  tax_cents?: number;
  commission_rate: number;
  /**
   * Guaranteed delivery pay for this order (time/mileage floor + rush bonus, tips excluded), snapshotted
   * at checkout or allocated from its batch route. The driver always gets at least the delivery fees they
   * got before; when the guarantee is higher, the platform tops it up out of its own take.
   */
  driver_guarantee_cents?: number | null;
}): OrderSplit {
  const commission = round(o.subtotal_cents * o.commission_rate);
  const fees = o.delivery_fee_cents + (o.pick_fee_cents ?? 0);
  const topup = Math.max(0, round(o.driver_guarantee_cents ?? 0) - fees);
  const delivery = fees + topup;
  return {
    sales_tax_cents: o.tax_cents ?? 0,
    customer_total_cents: o.subtotal_cents + fees + o.service_fee_cents + o.tip_cents + (o.tax_cents ?? 0),
    farmer_payout_cents: o.subtotal_cents - commission,
    worker_payout_cents: delivery + o.tip_cents,
    worker_delivery_cents: delivery,
    worker_tip_cents: o.tip_cents,
    driver_guarantee_topup_cents: topup,
    platform_revenue_cents: commission + o.service_fee_cents - topup,
  };
}

export interface ShiftSplit {
  worker_payout_cents: number;
  platform_fee_cents: number;
  total_billed_to_farm_cents: number;
}

/** SPEC §4.3: wages, plus a 15% markup billed to the farm. */
export function shiftSplit(s: {
  pay_type: 'hourly' | 'per_crate';
  rate_cents: number;
  hours_worked?: number;
  crates?: number;
}): ShiftSplit {
  const units = s.pay_type === 'hourly' ? (s.hours_worked ?? 0) : (s.crates ?? 0);
  const worker = round(units * s.rate_cents);
  const fee = round(worker * PRICING.LABOR_MARKUP_RATE);
  return { worker_payout_cents: worker, platform_fee_cents: fee, total_billed_to_farm_cents: worker + fee };
}

/** Hours between clock-in and clock-out, to the nearest minute. */
export function hoursBetween(startIso: string, endIso: string): number {
  const minutes = Math.round((Date.parse(endIso) - Date.parse(startIso)) / 60000);
  return Math.max(0, minutes) / 60;
}

export function formatCents(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  return `${sign}$${(Math.abs(cents) / 100).toFixed(2)}`;
}
