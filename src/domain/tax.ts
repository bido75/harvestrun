// US information-return thresholds (deterministic; no AI). Gig workers are paid for services, so
// HarvestRun reports them on 1099-NEC. Farmers sell goods through the marketplace, so their sales
// are reported on 1099-K. Stripe Connect can file both; these rules decide who needs a form.
//
// 1099-NEC: $600 through tax year 2025, $2,000 from tax year 2026 (One Big Beautiful Bill Act),
//           indexed for inflation after 2026. Confirm the figure each January.
// 1099-K:   $20,000 AND more than 200 transactions (threshold restored by the same Act).

export const NEC_THRESHOLD_CENTS = (year: number) => (year >= 2026 ? 200_000 : 60_000);
export const K_THRESHOLD_CENTS = 2_000_000;
export const K_MIN_TRANSACTIONS = 200;

export type TaxForm = '1099-NEC' | '1099-K';

export interface TaxSummary {
  year: number;
  form: TaxForm;
  gross_cents: number;
  transactions: number;
  threshold_cents: number;
  form_required: boolean;
  w9_on_file: boolean;
  /** Plain-language status for the app. */
  note: string;
}

export function taxSummary(p: { year: number; role: 'gig_worker' | 'farmer'; grossCents: number; transactions: number; w9OnFile: boolean }): TaxSummary {
  const form: TaxForm = p.role === 'gig_worker' ? '1099-NEC' : '1099-K';
  const threshold = form === '1099-NEC' ? NEC_THRESHOLD_CENTS(p.year) : K_THRESHOLD_CENTS;
  const required = form === '1099-NEC' ? p.grossCents >= threshold : p.grossCents > threshold && p.transactions > K_MIN_TRANSACTIONS;
  const dollars = (c: number) => `$${(c / 100).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;
  const note = !p.w9OnFile
    ? 'Submit your W-9 so payouts are not held and your tax form is correct.'
    : required
      ? `You will receive a ${form} for ${p.year} by January 31.`
      : form === '1099-NEC'
        ? `No ${form} unless you earn ${dollars(threshold)} or more in ${p.year}. You still report all income.`
        : `No ${form} unless sales pass ${dollars(threshold)} and ${K_MIN_TRANSACTIONS} transactions in ${p.year}. You still report all income.`;
  return { year: p.year, form, gross_cents: p.grossCents, transactions: p.transactions, threshold_cents: threshold, form_required: required, w9_on_file: p.w9OnFile, note };
}
