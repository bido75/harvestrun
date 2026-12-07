// SPEC §4 unit economics. Pure functions, integer cents, no I/O.

export const PRICING = {
  EXPRESS_BASE_CENTS: 499,
  EXPRESS_PER_MILE_CENTS: 95,
  BATCH_FLAT_CENTS: 499,
  HYBRID_PICK_FEE_CENTS: 600,
  SERVICE_FEE_RATE: 0.06,
  VARIABLE_WEIGHT_HOLD_BUFFER: 0.15,
  DEFAULT_FARM_COMMISSION: 0.1,
  LABOR_MARKUP_RATE: 0.15,
  BATCH_WINDOW: { startHour: 16, endHour: 19 },
} as const;

export type Mode = 'express_delivery' | 'scheduled_batch' | 'hybrid_pick_deliver';

const round = (n: number) => Math.round(n);

export function deliveryFeeCents(mode: Mode, miles: number): number {
  if (mode === 'scheduled_batch') return PRICING.BATCH_FLAT_CENTS;
  return PRICING.EXPRESS_BASE_CENTS + round(PRICING.EXPRESS_PER_MILE_CENTS * miles);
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
}

/** Variable-weight lines are priced per lb on estimated weight; others per unit. */
export function estimatedLineCents(line: LineInput): number {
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
}): Quote {
  const subtotal = params.lines.reduce((s, l) => s + estimatedLineCents(l), 0);
  const variable = params.lines
    .filter((l) => l.is_variable_weight)
    .reduce((s, l) => s + estimatedLineCents(l), 0);
  const delivery = deliveryFeeCents(params.mode, params.miles);
  const pick = pickFeeCents(params.mode);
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
}): OrderSplit {
  const commission = round(o.subtotal_cents * o.commission_rate);
  const delivery = o.delivery_fee_cents + (o.pick_fee_cents ?? 0);
  return {
    sales_tax_cents: o.tax_cents ?? 0,
    customer_total_cents: o.subtotal_cents + delivery + o.service_fee_cents + o.tip_cents + (o.tax_cents ?? 0),
    farmer_payout_cents: o.subtotal_cents - commission,
    worker_payout_cents: delivery + o.tip_cents,
    worker_delivery_cents: delivery,
    worker_tip_cents: o.tip_cents,
    platform_revenue_cents: commission + o.service_fee_cents,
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
