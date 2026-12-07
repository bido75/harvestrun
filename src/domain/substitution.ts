// Out-of-stock substitutions: price a proposed change to one order line (deterministic).
//   swap   -> a different item from the same farm (quantity, and weight for per-lb items)
//   adjust -> same item, smaller quantity or a different weight
//   remove -> drop the line; it is refunded (never captured)

export const SUBSTITUTION_WINDOW_MINUTES = 10;

export type SubstitutionKind = 'swap' | 'adjust' | 'remove';

export interface ProposedLine { quantity: number | null; weight_lbs: number | null; unit_price_cents: number | null; line_total_cents: number }

export function priceSubstitution(p: {
  kind: SubstitutionKind;
  unit_price_cents: number;      // price of the item being supplied (substitute for swap)
  is_variable_weight: boolean;   // of the item being supplied
  quantity?: number | null;
  weight_lbs?: number | null;    // total weight for per-lb items
}): ProposedLine {
  if (p.kind === 'remove') return { quantity: null, weight_lbs: null, unit_price_cents: null, line_total_cents: 0 };
  const qty = p.quantity ?? 1;
  if (!Number.isInteger(qty) || qty < 1) throw new Error('Quantity must be a whole number of at least 1');
  if (p.is_variable_weight) {
    if (!p.weight_lbs || p.weight_lbs <= 0) throw new Error('Enter the weight of the replacement');
    return { quantity: qty, weight_lbs: p.weight_lbs, unit_price_cents: p.unit_price_cents, line_total_cents: Math.round(p.unit_price_cents * p.weight_lbs) };
  }
  return { quantity: qty, weight_lbs: null, unit_price_cents: p.unit_price_cents, line_total_cents: p.unit_price_cents * qty };
}
