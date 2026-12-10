// 3-tier worker verification, the claim gate built on it, legal-agreement resolution and data-retention
// classes. Pure, no I/O: shared by the server, the app and the tests. The database enforces the same
// gate in app.worker_tier_block_reason (migration 0017); the server keeps the cached tier flags fresh.
//
// Tier 1 "Identity Verified": who the person is.
// Tier 2 "Approved Worker":   everything needed before the first paid gig (tax, payouts, safety, agreements,
//                             one approved work track). No criminal background check is part of Tier 2.
// Tier 3 "Trusted Worker":    10 completed gigs or $1,000 earned, a clear background check, in clean standing.
//                             Unlocks equipment gigs.
// Background checks are progressive (founder rule, 2026-12-10): nobody waits on a check to start working.
// An Approved Worker takes standard deliveries and farm shifts right away. Once they have completed
// `background_check_after_gigs` gigs (compliance_settings, default 10), the gig kinds the policy covers need a
// clear check to keep going, and the check is part of Tier 3. High-risk kinds (livestock hauls, equipment) still
// need the check from the first gig.

export const TIER3_GIGS = 10;
export const TIER3_EARNINGS_CENTS = 100_000;
/** Strikes at or above this number cost clean standing (and with it the Trusted Worker badge). */
export const MAX_STRIKES_FOR_CLEAN_STANDING = 3;
export const MIN_WORKER_AGE = 18;
/** Completed gigs a worker may do before the background check is needed for policy-covered gig kinds. */
export const DEFAULT_BACKGROUND_CHECK_AFTER_GIGS = 10;

export const TIER_BADGES = ['Identity Verified', 'Approved Worker', 'Trusted Worker'] as const;
export type TierBadge = (typeof TIER_BADGES)[number];

export interface WorkerComplianceSnapshot {
  account_suspended: boolean;
  // Tier 1
  email_verified: boolean;
  phone_verified: boolean;
  legal_name: string | null;
  date_of_birth: string | null;
  /** Driver's licence or another government ID approved by compliance. */
  gov_id_verified: boolean;
  selfie_verified: boolean;
  // Tier 2
  w9_submitted: boolean;
  payout_account_ready: boolean;
  emergency_contact: boolean;
  gps_permission_granted: boolean;
  contractor_agreement: boolean;
  /** Titles of enforced agreements (current version) the worker has not accepted yet. */
  outstanding_agreements: string[];
  // Work tracks
  license_ok: boolean;
  insurance_ok: boolean;
  vehicle_verified: boolean;
  driving_suspended: boolean;
  farm_labor_approved: boolean;
  equipment_operator_approved: boolean;
  // Tier 3 and standing
  completed_gigs: number;
  lifetime_earnings_cents: number;
  strike_count: number;
  review_flagged: boolean;
  background_status: string;
  /**
   * Workers approved under the pre-tier rules keep working under those rules until this date (YYYY-MM-DD)
   * while they finish Tier 1/2. Null for everyone else.
   */
  legacy_grace_until?: string | null;
}

export interface TierResult { met: boolean; missing: string[] }
export interface Tier3Result extends TierResult {
  eligible_by: 'gigs' | 'earnings' | null;
  gigs: number;
  gigs_needed: number;
  earnings_cents: number;
  earnings_needed_cents: number;
}
export interface TierEvaluation {
  tier1: TierResult;
  tier2: TierResult;
  tier3: Tier3Result;
  tracks: { delivery: boolean; farm: boolean; equipment: boolean };
  badges: TierBadge[];
  /** Legacy grace: active while Tier 2 is unmet and the deadline has not passed. */
  grace: { active: boolean; until: string | null };
}

/** Whole years between a YYYY-MM-DD birth date and today (YYYY-MM-DD). */
export function ageOn(dob: string, today: string) {
  const [by, bm, bd] = dob.slice(0, 10).split('-').map(Number);
  const [ty, tm, td] = today.slice(0, 10).split('-').map(Number);
  return ty - by - (tm < bm || (tm === bm && td < bd) ? 1 : 0);
}

export function cleanStanding(s: Pick<WorkerComplianceSnapshot, 'account_suspended' | 'review_flagged' | 'strike_count' | 'background_status'>) {
  return !s.account_suspended && !s.review_flagged && s.strike_count < MAX_STRIKES_FOR_CLEAN_STANDING
    && !['consider', 'suspended'].includes(s.background_status);
}

export function evaluateTiers(s: WorkerComplianceSnapshot, today: string): TierEvaluation {
  const t1: string[] = [];
  if (!s.email_verified) t1.push('Verify your email address');
  if (!s.phone_verified) t1.push('Verify your phone number');
  if (!s.legal_name?.trim()) t1.push('Legal name');
  if (!s.date_of_birth || ageOn(s.date_of_birth, today) < MIN_WORKER_AGE) t1.push('Date of birth (18 or older)');
  if (!s.gov_id_verified) t1.push('Government ID approved');
  if (!s.selfie_verified) t1.push('Selfie check approved');
  const tier1 = { met: !t1.length, missing: t1 };

  const tracks = {
    delivery: s.license_ok && s.insurance_ok && s.vehicle_verified && !s.driving_suspended,
    farm: s.farm_labor_approved,
    equipment: s.equipment_operator_approved,
  };
  const t2: string[] = [];
  if (!tier1.met) t2.push('Finish Tier 1 (Identity Verified)');
  if (!s.w9_submitted) t2.push('W-9 tax form');
  if (!s.payout_account_ready) t2.push('Payout account connected');
  if (!s.emergency_contact) t2.push('Emergency contact');
  if (!s.gps_permission_granted) t2.push('Location (GPS) permission');
  if (!s.contractor_agreement) t2.push('Independent contractor agreement');
  for (const title of s.outstanding_agreements) t2.push(`Accept: ${title}`);
  if (!tracks.delivery && !tracks.farm && !tracks.equipment) {
    t2.push('One work track approved: delivery (licence, insurance, VIN) or farm labor (safety training)');
  }
  const tier2 = { met: !t2.length, missing: t2 };

  const eligibleBy = s.completed_gigs >= TIER3_GIGS ? 'gigs' : s.lifetime_earnings_cents >= TIER3_EARNINGS_CENTS ? 'earnings' : null;
  const t3: string[] = [];
  if (!tier2.met) t3.push('Finish Tier 2 (Approved Worker)');
  if (!eligibleBy) t3.push(`${TIER3_GIGS} completed gigs or $${TIER3_EARNINGS_CENTS / 100} earned`);
  if (s.background_status !== 'clear') t3.push('Background check clear');
  if (!cleanStanding(s)) t3.push('Clean standing (no open review, suspension or 3+ strikes)');
  const tier3: Tier3Result = {
    met: !t3.length, missing: t3, eligible_by: eligibleBy,
    gigs: s.completed_gigs, gigs_needed: TIER3_GIGS, earnings_cents: s.lifetime_earnings_cents, earnings_needed_cents: TIER3_EARNINGS_CENTS,
  };

  const badges: TierBadge[] = [];
  if (tier1.met) badges.push('Identity Verified');
  if (tier2.met) badges.push('Approved Worker');
  if (tier3.met) badges.push('Trusted Worker');
  const until = s.legacy_grace_until ?? null;
  const grace = { active: !tier2.met && !!until && until >= today, until };
  return { tier1, tier2, tier3, tracks, badges, grace };
}

// --- Gig kinds and the background check policy ------------------------------------------------------

export type GigKind = 'delivery' | 'hybrid_pick_deliver' | 'livestock_haul' | 'farm_shift' | 'equipment';
export const BACKGROUND_POLICIES = ['all_paid_gigs', 'home_delivery_and_high_risk', 'high_risk_only'] as const;
export type BackgroundPolicy = (typeof BACKGROUND_POLICIES)[number];
/** Chosen by the founder on 2026-12-08: deliveries to homes and high-risk gigs keep the check. */
export const DEFAULT_BACKGROUND_POLICY: BackgroundPolicy = 'home_delivery_and_high_risk';

/** Gig kinds that need the background check from the first gig, whatever the worker's history. */
export const HIGH_RISK_KINDS: ReadonlySet<GigKind> = new Set(['livestock_haul', 'equipment']);

/**
 * Whether this gig needs a clear background check. The policy decides which kinds are covered at all; covered
 * kinds that are not high risk only need it once the worker has `completedGigs >= afterGigs`.
 * Called with two arguments it answers for a worker past the threshold (the policy alone).
 */
export function backgroundCheckRequired(policy: BackgroundPolicy, kind: GigKind, completedGigs = Number.POSITIVE_INFINITY, afterGigs = 0) {
  const covered = policy === 'all_paid_gigs' ? true
    : policy === 'home_delivery_and_high_risk' ? kind !== 'farm_shift'
      : HIGH_RISK_KINDS.has(kind);
  if (!covered) return false;
  if (HIGH_RISK_KINDS.has(kind)) return true;
  return completedGigs >= afterGigs;
}

/** Mirrors the wording in app.worker_tier_block_reason (migration 0023). */
export function backgroundBlockMessage(kind: GigKind, completedGigs: number, afterGigs: number, grace = false) {
  if (grace || HIGH_RISK_KINDS.has(kind) || afterGigs <= 0) return 'Your background check is not clear yet';
  return `You have completed ${completedGigs} gigs. Finish your background check to keep taking these gigs (needed after ${afterGigs})`;
}

/** Gigs left before standard deliveries need the background check; null once the check is clear. */
export function gigsBeforeBackgroundCheck(s: Pick<WorkerComplianceSnapshot, 'completed_gigs' | 'background_status'>, afterGigs: number) {
  if (s.background_status === 'clear') return null;
  return Math.max(0, afterGigs - s.completed_gigs);
}

/** Gigs that put the worker behind the wheel with a customer's goods. */
export const DRIVING_KINDS: ReadonlySet<GigKind> = new Set(['delivery', 'hybrid_pick_deliver', 'livestock_haul']);

export function gigKindForOrder(o: { mode: string; requires_livestock_hauler?: boolean | null }): GigKind {
  if (o.requires_livestock_hauler) return 'livestock_haul';
  return o.mode === 'hybrid_pick_deliver' ? 'hybrid_pick_deliver' : 'delivery';
}

export function gigKindForShift(s: { task_type: string; requires_equipment?: boolean | null }): GigKind {
  if (s.requires_equipment) return 'equipment';
  return s.task_type === 'hybrid_pick_deliver' ? 'hybrid_pick_deliver' : 'farm_shift';
}

/**
 * The compliance part of "can this worker claim this gig" (role gear like coolers and vehicles is checked
 * by the existing guardrails). Mirrors app.worker_tier_block_reason. Null when allowed.
 */
export function tierGateReason(p: { snapshot: WorkerComplianceSnapshot; tiers: TierEvaluation; kind: GigKind; policy: BackgroundPolicy; backgroundAfterGigs?: number }): string | null {
  const { snapshot: s, tiers, kind, policy } = p;
  const afterGigs = p.backgroundAfterGigs ?? DEFAULT_BACKGROUND_CHECK_AFTER_GIGS;
  if (s.account_suspended) return 'Your account is suspended pending a compliance review';
  if (!s.contractor_agreement) return 'Accept the independent contractor agreement first';
  if (s.outstanding_agreements.length) return `Accept the updated agreements first: ${s.outstanding_agreements.join(', ')}`;
  // Legacy grace keeps the old rules (background clear for every paid gig) instead of Tier 2, never fewer checks.
  const grace = tiers.grace.active;
  if (!tiers.tier2.met && !grace) return `Approved Worker (Tier 2) needed: ${tiers.tier2.missing[0]}`;
  if ((grace || backgroundCheckRequired(policy, kind, s.completed_gigs, afterGigs)) && s.background_status !== 'clear') {
    return backgroundBlockMessage(kind, s.completed_gigs, afterGigs, grace);
  }
  if (DRIVING_KINDS.has(kind)) {
    if (s.driving_suspended) return 'Driving gigs are paused: update your auto insurance or driver\'s licence';
    if (!grace && (!s.license_ok || !s.insurance_ok)) return 'Delivery gigs need an approved driver\'s licence and auto insurance';
  }
  if (kind === 'equipment') {
    if (!s.equipment_operator_approved) return 'Equipment gigs need equipment operator approval';
    if (!tiers.tier3.met) return 'Equipment gigs need the Trusted Worker (Tier 3) badge';
  }
  return null;
}

// --- Legal agreements ----------------------------------------------------------------------------------

export const STATE_ADDENDUM_STATES = ['CA', 'NY', 'NJ', 'MA', 'WA', 'CO', 'VA', 'CT', 'TX', 'FL'] as const;
export type AgreementRole = 'customer' | 'farmer' | 'gig_worker';

const BASE_DOCS: Record<AgreementRole, string[]> = {
  customer: ['tos', 'privacy_policy'],
  gig_worker: ['tos', 'privacy_policy', 'data_retention_policy', 'worker_ica', 'produce_food_safety'],
  farmer: ['tos', 'privacy_policy', 'data_retention_policy', 'farmer_agreement', 'produce_food_safety'],
};

/**
 * Which document keys a role must accept for the given states (the person's home state and the gig's farm
 * state). Workers and farmers get one addendum per distinct state, or the default state terms where no
 * addendum exists or no state is known. Customers accept the platform terms only.
 */
export function requiredDocKeys(role: AgreementRole, states: (string | null | undefined)[]): string[] {
  const keys = [...BASE_DOCS[role]];
  if (role === 'customer') return keys;
  const known = [...new Set(states.filter((s): s is string => !!s).map((s) => s.toUpperCase()))];
  let needsDefault = !known.length;
  for (const st of known) {
    if ((STATE_ADDENDUM_STATES as readonly string[]).includes(st)) keys.push(`state_addendum_${st.toLowerCase()}`);
    else needsDefault = true;
  }
  if (needsDefault) keys.push('state_terms_default');
  return keys;
}

const STATE_NAMES: Record<string, string> = {
  alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO', connecticut: 'CT', delaware: 'DE', florida: 'FL', georgia: 'GA',
  hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA', kansas: 'KS', kentucky: 'KY', louisiana: 'LA', maine: 'ME', maryland: 'MD',
  massachusetts: 'MA', michigan: 'MI', minnesota: 'MN', mississippi: 'MS', missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH',
  'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK', oregon: 'OR',
  pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC', 'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT',
  virginia: 'VA', washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY', 'district of columbia': 'DC',
};
export const US_STATE_CODES = new Set(Object.values(STATE_NAMES));

/** "…, Rising Sun, MD 21911, United States" → MD. Also understands full state names. Null when unsure. */
export function stateFromAddress(address: string | null | undefined): string | null {
  if (!address) return null;
  const code = /,\s*([A-Z]{2})(?:\s+\d{5}(?:-\d{4})?)?\s*(?:,|$)/.exec(address);
  if (code && US_STATE_CODES.has(code[1])) return code[1];
  const lower = address.toLowerCase();
  // Longest names first so "west virginia" wins over "virginia".
  for (const name of Object.keys(STATE_NAMES).sort((a, b) => b.length - a.length)) {
    if (new RegExp(`,\\s*${name}\\b`).test(lower)) return STATE_NAMES[name];
  }
  return null;
}

// --- Data retention ------------------------------------------------------------------------------------

export type RetentionEntity = 'identity' | 'financial_tax' | 'gig_telemetry' | 'messages' | 'incident' | 'legal_insurance';
export type RetentionClass = '7_years' | '3_years' | '10_years_plus';
export const RETENTION_CLASS: Record<RetentionEntity, RetentionClass> = {
  identity: '7_years', financial_tax: '7_years', gig_telemetry: '7_years', messages: '3_years', incident: '10_years_plus', legal_insurance: '10_years_plus',
};
const RETENTION_YEARS: Record<RetentionClass, number> = { '7_years': 7, '3_years': 3, '10_years_plus': 10 };

export function retainUntil(entity: RetentionEntity, from: Date) {
  const d = new Date(from);
  d.setUTCFullYear(d.getUTCFullYear() + RETENTION_YEARS[RETENTION_CLASS[entity]]);
  return d;
}

/** A record may be deleted or anonymized only after its window, and never while on litigation hold. */
export function canPurge(r: { retain_until: string | Date; litigation_hold: boolean }, now: Date) {
  return !r.litigation_hold && new Date(r.retain_until).getTime() < now.getTime();
}
