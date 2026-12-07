// Predictive shift & yield advisor. The baseline below is pure arithmetic on the farm's own
// history; a model may only nudge it inside the bounds in `clampAdjustments` and add tips.

export interface InsightInput {
  daily_orders: number[];                      // oldest → newest, one entry per day (last 28 days)
  weighed: { item: string; estimated_lbs: number; final_lbs: number }[];
  prep_minutes: number[];                      // order created → ready, minutes
  past_shifts: { pay_type: 'hourly' | 'per_crate'; rate_cents: number; hours: number | null; crates: number | null }[];
  upcoming_open_shifts: number;
}

export interface Baseline {
  velocity: { avg_daily_orders: number; last_7_avg: number; trend_pct: number; projected_next_7_days: number };
  yield_variance: { item: string; avg_variance_pct: number; samples: number }[];
  prep_lead_minutes: number;
  shift: { headcount: number; pay_type: 'hourly' | 'per_crate'; rate_cents: number; crates_per_hour: number | null };
  notes: string[];
}

export const MIN_HOURLY_CENTS = 1500;       // floor used when recommending pay (above the federal minimum)
const DEFAULT_HOURLY_CENTS = 1800;
const DEFAULT_CRATE_CENTS = 300;
const ORDERS_PER_WORKER_DAY = 8;

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const round1 = (x: number) => Math.round(x * 10) / 10;
function percentile(xs: number[], p: number) {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1) + 0.5))];
}
function median(xs: number[]) { return percentile(xs, 0.5); }

export function baselineInsights(i: InsightInput): Baseline {
  const notes: string[] = [];
  const all = avg(i.daily_orders);
  const last7 = avg(i.daily_orders.slice(-7));
  const prev = avg(i.daily_orders.slice(0, -7));
  const trend = prev > 0 ? ((last7 - prev) / prev) * 100 : last7 > 0 ? 100 : 0;
  const projected = Math.round(last7 * 7 * (1 + Math.max(-0.5, Math.min(0.5, trend / 100)) / 2));

  const byItem = new Map<string, number[]>();
  for (const w of i.weighed) {
    if (!(w.estimated_lbs > 0)) continue;
    byItem.set(w.item, [...(byItem.get(w.item) ?? []), ((w.final_lbs - w.estimated_lbs) / w.estimated_lbs) * 100]);
  }
  const yieldVariance = [...byItem.entries()].map(([item, v]) => ({ item, avg_variance_pct: round1(avg(v)), samples: v.length }))
    .sort((a, b) => Math.abs(b.avg_variance_pct) - Math.abs(a.avg_variance_pct));
  for (const y of yieldVariance) {
    if (y.samples >= 3 && Math.abs(y.avg_variance_pct) >= 10) notes.push(`${y.item} weighs ${y.avg_variance_pct > 0 ? 'more' : 'less'} than listed by ${Math.abs(y.avg_variance_pct)}% on average; update its typical weight so card holds match.`);
  }

  const lead = i.prep_minutes.length ? Math.max(10, Math.ceil(percentile(i.prep_minutes, 0.75) / 5) * 5) : 30;
  const hourlyRates = i.past_shifts.filter((s) => s.pay_type === 'hourly').map((s) => s.rate_cents);
  const crateRates = i.past_shifts.filter((s) => s.pay_type === 'per_crate').map((s) => s.rate_cents);
  const payType: 'hourly' | 'per_crate' = crateRates.length > hourlyRates.length ? 'per_crate' : 'hourly';
  const rate = payType === 'hourly' ? Math.max(MIN_HOURLY_CENTS, median(hourlyRates) || DEFAULT_HOURLY_CENTS) : median(crateRates) || DEFAULT_CRATE_CENTS;
  const worked = i.past_shifts.filter((s) => (s.hours ?? 0) > 0 && s.crates != null);
  const cph = worked.length ? round1(worked.reduce((a, s) => a + (s.crates ?? 0), 0) / worked.reduce((a, s) => a + (s.hours ?? 0), 0)) : null;
  const peakDay = Math.max(last7, ...i.daily_orders.slice(-7));
  const headcount = Math.max(1, Math.min(12, Math.ceil(peakDay / ORDERS_PER_WORKER_DAY)) - i.upcoming_open_shifts);
  if (!i.daily_orders.some((d) => d > 0)) notes.push('No orders in the last 4 weeks yet; recommendations use defaults.');

  return {
    velocity: { avg_daily_orders: round1(all), last_7_avg: round1(last7), trend_pct: Math.round(trend), projected_next_7_days: projected },
    yield_variance: yieldVariance.slice(0, 8),
    prep_lead_minutes: lead,
    shift: { headcount, pay_type: payType, rate_cents: rate, crates_per_hour: cph },
    notes,
  };
}

export interface ModelAdjustments { headcount?: number; rate_cents?: number; prep_lead_minutes?: number; tips?: string[] }

/** A model may move headcount ±2, pay ±15% (never under the floor) and lead time ±50%. */
export function clampAdjustments(b: Baseline, a: ModelAdjustments) {
  const clamp = (v: number | undefined, lo: number, hi: number, d: number) => (v == null || !Number.isFinite(v) ? d : Math.min(hi, Math.max(lo, v)));
  const floor = b.shift.pay_type === 'hourly' ? MIN_HOURLY_CENTS : 1;
  return {
    headcount: Math.round(clamp(a.headcount, Math.max(1, b.shift.headcount - 2), b.shift.headcount + 2, b.shift.headcount)),
    rate_cents: Math.round(clamp(a.rate_cents, Math.max(floor, b.shift.rate_cents * 0.85), b.shift.rate_cents * 1.15, b.shift.rate_cents)),
    prep_lead_minutes: Math.round(clamp(a.prep_lead_minutes, b.prep_lead_minutes * 0.5, b.prep_lead_minutes * 1.5, b.prep_lead_minutes)),
    tips: (a.tips ?? []).filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim().slice(0, 240)).slice(0, 5),
  };
}
