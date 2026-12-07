// Sales tax. Stripe Tax (paid Stripe product) when STRIPE_TAX_ENABLED=1 and a Stripe key is set;
// otherwise no tax is charged and the order is marked tax_source 'none'. The amount always comes
// from Stripe's calculation, never from a model, and is captured with the order.
import { env } from '../env';
import { log } from '../http';
import { stripe } from './payments';

export interface TaxLine { reference: string; amount_cents: number }
export interface TaxResult { tax_cents: number; source: 'none' | 'stripe_tax'; calculation_id: string | null }

export const taxEnabled = () => env.stripeTax && !!env.stripeSecretKey;

/** US ZIP from a free-text address ("..., Elkton, MD 21921"). */
export function zipFrom(address: string) {
  return address.match(/\b(\d{5})(?:-\d{4})?\b(?!.*\b\d{5}\b)/)?.[1] ?? null;
}

export async function calculateTax(p: { lines: TaxLine[]; shipping_cents: number; address: string }): Promise<TaxResult> {
  if (!taxEnabled()) return { tax_cents: 0, source: 'none', calculation_id: null };
  const postal = zipFrom(p.address);
  if (!postal) {
    // Without a ZIP Stripe cannot place the sale; we do not guess a rate.
    log('warn', { msg: 'stripe tax skipped: no ZIP in delivery address' });
    return { tax_cents: 0, source: 'none', calculation_id: null };
  }
  const calc = await stripe().tax.calculations.create({
    currency: 'usd',
    line_items: p.lines.filter((l) => l.amount_cents > 0).map((l) => ({ amount: l.amount_cents, reference: l.reference.slice(0, 200), tax_code: env.stripeTaxCodeFood, tax_behavior: 'exclusive' as const })),
    shipping_cost: p.shipping_cents > 0 ? { amount: p.shipping_cents, tax_code: env.stripeTaxCodeDelivery, tax_behavior: 'exclusive' } : undefined,
    customer_details: { address: { line1: p.address.slice(0, 200), postal_code: postal, country: 'US' }, address_source: 'shipping' },
  });
  return { tax_cents: calc.tax_amount_exclusive, source: 'stripe_tax', calculation_id: calc.id };
}
