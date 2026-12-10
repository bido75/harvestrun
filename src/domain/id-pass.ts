// Digital ID Pass rules: badge IDs, pass titles, the gig worker unlock gate, the avatar status ring,
// what a verifier may see, and the QR timing. Pure, no I/O: shared by the server, the app and the tests.

export type PassRole = 'customer' | 'farmer' | 'gig_worker';
export const PASS_ROLES: PassRole[] = ['customer', 'farmer', 'gig_worker'];

/** Emerald = active, amber = onboarding or renewal pending, red = suspended or expired. */
export type Ring = 'active' | 'pending' | 'suspended';
export const RING_COLORS: Record<Ring, string> = { active: '#166534', pending: '#D97706', suspended: '#991B1B' };

/**
 * Titles on the card. The gig worker pass is deliberately not an "Employee ID": gig workers are 1099
 * independent contractors, and an employee-style credential is used as evidence in misclassification claims.
 */
export const PASS_TITLES: Record<PassRole, string> = {
  gig_worker: 'Verified Independent Partner Pass',
  farmer: 'Verified Farm Merchant & Producer Pass',
  customer: 'Verified Member & Ownership Pickup Pass',
};
export const PASS_SUBTITLES: Record<PassRole, string> = {
  gig_worker: 'Independent contractor · not a HarvestRun employee',
  farmer: 'Storefront & gate check-in',
  customer: 'Farm-gate pickup & live-animal ownership',
};
export const ID_LABELS: Record<PassRole, string> = { gig_worker: 'Partner ID', farmer: 'Farm Business ID', customer: 'Member ID' };

const LETTER: Record<PassRole, string> = { customer: 'C', farmer: 'F', gig_worker: 'W' };

/** HR-C-1001 / HR-F-1001 / HR-W-1001. Workers and customers share the person's number; farms have their own. */
export function badgeId(role: PassRole, n: number) {
  return `HR-${LETTER[role]}-${n}`;
}
export function parseBadgeId(id: string): { role: PassRole; number: number } | null {
  const m = /^HR-([CFW])-(\d{3,9})$/.exec(id.trim().toUpperCase());
  if (!m) return null;
  const role = (Object.entries(LETTER).find(([, l]) => l === m[1])![0]) as PassRole;
  return { role, number: Number(m[2]) };
}

/** First name + last initial for people. Business names (farms) are shown in full. */
export function displayName(fullName: string) {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return parts[0] ?? '';
  return `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
}

// --- QR timing -------------------------------------------------------------------------------------

/** A pass token is accepted for this long after it was minted. */
export const PASS_TOKEN_TTL_S = 60;
/** The app fetches a new token this often, so a fresh one is always on screen with time to spare. */
export const PASS_REFRESH_S = 30;
/** Allowed clock skew between the server instances that mint and verify. */
export const PASS_CLOCK_SKEW_S = 5;

export type TokenCheck = 'valid' | 'expired' | 'not_yet_valid';
export function checkTokenTime(iat: number, exp: number, nowS: number): TokenCheck {
  if (iat - PASS_CLOCK_SKEW_S > nowS) return 'not_yet_valid';
  if (nowS > exp + PASS_CLOCK_SKEW_S) return 'expired';
  return 'valid';
}

// --- Gig worker gate -------------------------------------------------------------------------------

export interface WorkerGateInput {
  background_status: string | null;
  license_status: string | null;
  license_expires_at: string | null;
  insurance_status: string | null;
  insurance_expires_at: string | null;
  driving_suspended_at: string | null;
  payouts_enabled: boolean;
  account_suspended: boolean;
  /**
   * The worker is inside the progressive background-check window (fewer completed gigs than the threshold), so a
   * check that is not started or still running does not lock the pass. A "consider" or "suspended" report still does.
   */
  background_provisional?: boolean;
}

const unexpired = (d: string | null, today: string) => !d || String(d).slice(0, 10) >= today;

/**
 * The partner pass unlocks only when Checkr is clear, the driver's licence and auto insurance are
 * approved and in date, and Stripe Connect payouts are enabled. `missing` lists what is left, in order.
 */
export function workerGate(w: WorkerGateInput | null, today: string): { unlocked: boolean; ring: Ring; missing: string[]; provisional: boolean } {
  if (!w) return { unlocked: false, ring: 'pending', missing: ['Finish gig worker onboarding'], provisional: false };
  const missing: string[] = [];
  const provisional = !!w.background_provisional && w.background_status !== 'clear' && !['consider', 'suspended'].includes(w.background_status ?? '');
  if (w.background_status !== 'clear' && !provisional) missing.push('Checkr background check is clear');
  const licenceOk = w.license_status === 'approved' && unexpired(w.license_expires_at, today);
  const insuranceOk = w.insurance_status === 'approved' && unexpired(w.insurance_expires_at, today);
  if (!licenceOk) missing.push("Driver's licence approved and in date");
  if (!insuranceOk) missing.push('Auto insurance approved and in date');
  if (w.driving_suspended_at) missing.push('Driving is paused: update your licence or insurance');
  if (!w.payouts_enabled) missing.push('Stripe Connect payouts verified');
  const hardStop = w.account_suspended || w.background_status === 'suspended' || w.background_status === 'consider'
    || !!w.driving_suspended_at
    || (w.license_status === 'approved' && !unexpired(w.license_expires_at, today))
    || (w.insurance_status === 'approved' && !unexpired(w.insurance_expires_at, today))
    || w.license_status === 'rejected' || w.insurance_status === 'rejected';
  if (w.account_suspended) missing.unshift('Account is suspended');
  const unlocked = !missing.length;
  return { unlocked, ring: unlocked ? 'active' : hardStop ? 'suspended' : 'pending', missing, provisional: unlocked && provisional };
}

export interface FarmGateInput {
  onboarding_status: string;
  suspended_at: string | null;
  is_active: boolean;
  liability_insurance_expires_at: string | null;
  liability_insurance_approved: boolean;
  account_suspended: boolean;
}

export function farmGate(f: FarmGateInput | null, today: string): { unlocked: boolean; ring: Ring; missing: string[] } {
  if (!f) return { unlocked: false, ring: 'pending', missing: ['Create your farm profile'] };
  const missing: string[] = [];
  if (f.account_suspended) missing.push('Account is suspended');
  if (f.suspended_at || !f.is_active) missing.push('Farm is suspended or inactive');
  if (f.onboarding_status !== 'approved') missing.push('Farm approved by HarvestRun compliance');
  const insuranceExpired = f.liability_insurance_approved && !unexpired(f.liability_insurance_expires_at, today);
  if (!f.liability_insurance_approved || insuranceExpired) missing.push('Liability insurance approved and in date');
  const hardStop = f.account_suspended || !!f.suspended_at || f.onboarding_status === 'rejected' || insuranceExpired;
  const unlocked = !missing.length;
  return { unlocked, ring: unlocked ? 'active' : hardStop ? 'suspended' : 'pending', missing };
}

export function customerGate(c: { email_verified: boolean; account_suspended: boolean }): { unlocked: boolean; ring: Ring; missing: string[] } {
  if (c.account_suspended) return { unlocked: false, ring: 'suspended', missing: ['Account is suspended'] };
  if (!c.email_verified) return { unlocked: false, ring: 'pending', missing: ['Verify your email address'] };
  return { unlocked: true, ring: 'active', missing: [] };
}

// --- Capability badges ------------------------------------------------------------------------------

export interface WorkerCapabilityInput {
  has_insulated_cooler: boolean;
  farm_labor_approved: boolean;
  vehicle_type: string;
  vehicle_verified: boolean;
}

export const VEHICLE_LABELS: Record<string, string> = { sedan: 'Sedan', suv: 'SUV', pickup_truck: 'Pickup Truck / Trailer', refrigerated_van: 'Refrigerated Van' };

/** Badges a worker has earned (each one is backed by an admin approval or a VIN check). */
export function workerCapabilities(w: WorkerCapabilityInput): string[] {
  const out: string[] = [];
  if (w.has_insulated_cooler) out.push('Cold-Chain Certified ≤ 40°F');
  if (w.vehicle_verified) out.push(VEHICLE_LABELS[w.vehicle_type] ?? w.vehicle_type);
  if (w.farm_labor_approved) out.push('Farm Labor & WPS Cleared');
  if (w.vehicle_verified && w.vehicle_type === 'pickup_truck') out.push('Livestock Hauler');
  return out;
}

export interface FarmBadgeInput {
  usda_inspection_number: string | null;
  meat_verified: boolean;
  custom_exempt: boolean;
  fsma: boolean;
  wps: boolean;
  liability_insured: boolean;
}
export function farmBadges(f: FarmBadgeInput): string[] {
  const out: string[] = [];
  if (f.meat_verified && f.usda_inspection_number) out.push(`${f.usda_inspection_number} Inspected`);
  if (f.custom_exempt) out.push('Custom-Exempt Eligible');
  if (f.fsma) out.push('FSMA Verified');
  if (f.wps) out.push('WPS Cleared');
  if (f.liability_insured) out.push('Liability Insurance Active');
  return out;
}

// --- Fields that must never be on a pass or a verification answer ---------------------------------

/** Keys a pass payload or verification response must never contain (checked by tests). */
export const FORBIDDEN_PASS_KEYS = ['ssn', 'tin', 'w9_tin_last4', 'phone', 'email', 'home_address', 'delivery_address', 'emergency_contact_phone', 'emergency_contact_name', 'license_last4', 'vin', 'stripe_account_id', 'stripe_customer_id', 'password_hash', 'location'];
