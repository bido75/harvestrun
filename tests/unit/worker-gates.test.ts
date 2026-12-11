import { describe, expect, it } from 'vitest';
import {
  ageOn, backgroundBlockMessage, backgroundCheckRequired, canPurge, DEFAULT_BACKGROUND_CHECK_AFTER_GIGS, gigsBeforeBackgroundCheck, evaluateTiers, gigKindForOrder, gigKindForShift, requiredDocKeys, retainUntil, RETENTION_CLASS,
  STATE_ADDENDUM_STATES, stateFromAddress, tierGateReason, TIER3_EARNINGS_CENTS, TIER3_GIGS, type WorkerComplianceSnapshot,
} from '@/domain/worker-gates';

const TODAY = '2026-12-08';

/** A worker who has finished Tier 1 and Tier 2 on the delivery track. */
const ready: WorkerComplianceSnapshot = {
  account_suspended: false,
  email_verified: true, phone_verified: true, legal_name: 'Marcus Bell', date_of_birth: '1990-04-02', gov_id_verified: true, selfie_verified: true,
  w9_submitted: true, payout_account_ready: true, emergency_contact: true, gps_permission_granted: true, contractor_agreement: true, outstanding_agreements: [],
  license_ok: true, insurance_ok: true, vehicle_verified: true, driving_suspended: false, farm_labor_approved: false, equipment_operator_approved: false,
  completed_gigs: 0, lifetime_earnings_cents: 0, strike_count: 0, review_flagged: false, background_status: 'not_started',
};

describe('tier 1: Identity Verified', () => {
  it('needs email, phone, legal name, an adult DOB, a verified government ID and a selfie', () => {
    expect(evaluateTiers(ready, TODAY).tier1).toEqual({ met: true, missing: [] });
    const t = evaluateTiers({ ...ready, phone_verified: false, gov_id_verified: false, selfie_verified: false }, TODAY).tier1;
    expect(t.met).toBe(false);
    expect(t.missing).toEqual(['Verify your phone number', 'Government ID approved', 'Selfie check approved']);
  });
  it('rejects a missing or under-18 date of birth', () => {
    expect(evaluateTiers({ ...ready, date_of_birth: null }, TODAY).tier1.missing).toContain('Date of birth (18 or older)');
    expect(evaluateTiers({ ...ready, date_of_birth: '2009-12-09' }, TODAY).tier1.missing).toContain('Date of birth (18 or older)');
    expect(evaluateTiers({ ...ready, date_of_birth: '2008-12-08' }, TODAY).tier1.met).toBe(true);
    expect(ageOn('2008-12-08', TODAY)).toBe(18);
    expect(ageOn('2008-12-09', TODAY)).toBe(17);
  });
});

describe('tier 2: Approved Worker', () => {
  it('builds on Tier 1 and needs W-9, payouts, emergency contact, GPS, the contractor agreement and one work track', () => {
    expect(evaluateTiers(ready, TODAY).tier2).toEqual({ met: true, missing: [] });
    const t = evaluateTiers({ ...ready, w9_submitted: false, gps_permission_granted: false }, TODAY).tier2;
    expect(t).toEqual({ met: false, missing: ['W-9 tax form', 'Location (GPS) permission'] });
    expect(evaluateTiers({ ...ready, selfie_verified: false }, TODAY).tier2.missing[0]).toBe('Finish Tier 1 (Identity Verified)');
  });
  it('blocks on agreements that are required and not yet accepted', () => {
    const t = evaluateTiers({ ...ready, outstanding_agreements: ['California Addendum'] }, TODAY).tier2;
    expect(t.missing).toEqual(['Accept: California Addendum']);
  });
  it('accepts the farm or equipment track instead of the delivery track', () => {
    const farmOnly = { ...ready, license_ok: false, insurance_ok: false, vehicle_verified: false, farm_labor_approved: true };
    expect(evaluateTiers(farmOnly, TODAY)).toMatchObject({ tier2: { met: true }, tracks: { delivery: false, farm: true, equipment: false } });
    const none = { ...farmOnly, farm_labor_approved: false };
    expect(evaluateTiers(none, TODAY).tier2.missing).toEqual(['One work track approved: delivery (licence, insurance, VIN) or farm labor (safety training)']);
    expect(evaluateTiers({ ...ready, driving_suspended: true }, TODAY).tracks.delivery).toBe(false);
  });
  it('never requires a background check', () => {
    for (const background_status of ['not_started', 'pending', 'invitation_sent']) {
      expect(evaluateTiers({ ...ready, background_status }, TODAY).tier2.met).toBe(true);
    }
  });
});

describe('tier 3: Trusted Worker', () => {
  const clear = { ...ready, background_status: 'clear' };
  it(`unlocks at ${TIER3_GIGS} completed gigs or $${TIER3_EARNINGS_CENTS / 100} earned`, () => {
    expect(evaluateTiers({ ...clear, completed_gigs: 9, lifetime_earnings_cents: 99_999 }, TODAY).tier3).toMatchObject({ met: false, eligible_by: null });
    expect(evaluateTiers({ ...clear, completed_gigs: 10 }, TODAY).tier3).toMatchObject({ met: true, eligible_by: 'gigs' });
    expect(evaluateTiers({ ...clear, lifetime_earnings_cents: 100_000 }, TODAY).tier3).toMatchObject({ met: true, eligible_by: 'earnings' });
  });
  it('needs a clear background check: the check unlocks the next level', () => {
    const t = evaluateTiers({ ...ready, completed_gigs: 12 }, TODAY).tier3;
    expect(t).toMatchObject({ met: false, eligible_by: 'gigs' });
    expect(t.missing).toEqual(['Background check clear']);
  });
  it('reports progress toward both thresholds', () => {
    expect(evaluateTiers({ ...ready, completed_gigs: 4, lifetime_earnings_cents: 25_000 }, TODAY).tier3).toMatchObject({ gigs: 4, gigs_needed: 10, earnings_cents: 25_000, earnings_needed_cents: 100_000 });
  });
  it('needs clean standing and Tier 2', () => {
    const veteran = { ...ready, completed_gigs: 50 };
    expect(evaluateTiers({ ...veteran, review_flagged: true }, TODAY).tier3.met).toBe(false);
    expect(evaluateTiers({ ...veteran, strike_count: 3 }, TODAY).tier3.met).toBe(false);
    expect(evaluateTiers({ ...veteran, background_status: 'consider' }, TODAY).tier3.met).toBe(false);
    expect(evaluateTiers({ ...veteran, account_suspended: true }, TODAY).tier3.met).toBe(false);
    expect(evaluateTiers({ ...veteran, w9_submitted: false }, TODAY).tier3.met).toBe(false);
  });
  it('awards badges in order', () => {
    expect(evaluateTiers({ ...clear, completed_gigs: 12 }, TODAY).badges).toEqual(['Identity Verified', 'Approved Worker', 'Trusted Worker']);
    expect(evaluateTiers({ ...ready, w9_submitted: false }, TODAY).badges).toEqual(['Identity Verified']);
  });
});

describe('background check policy', () => {
  it('all_paid_gigs requires the check everywhere', () => {
    for (const k of ['delivery', 'hybrid_pick_deliver', 'livestock_haul', 'farm_shift', 'equipment'] as const) expect(backgroundCheckRequired('all_paid_gigs', k)).toBe(true);
  });
  it('home_delivery_and_high_risk lets supervised farm shifts through', () => {
    expect(backgroundCheckRequired('home_delivery_and_high_risk', 'farm_shift')).toBe(false);
    for (const k of ['delivery', 'hybrid_pick_deliver', 'livestock_haul', 'equipment'] as const) expect(backgroundCheckRequired('home_delivery_and_high_risk', k)).toBe(true);
  });
  it('is progressive: covered, non high-risk kinds need the check only after the threshold', () => {
    expect(backgroundCheckRequired('home_delivery_and_high_risk', 'delivery', 0, 10)).toBe(false);
    expect(backgroundCheckRequired('home_delivery_and_high_risk', 'delivery', 10, 10)).toBe(true);
    expect(backgroundCheckRequired('all_paid_gigs', 'farm_shift', 9, 10)).toBe(false);
    expect(backgroundCheckRequired('all_paid_gigs', 'farm_shift', 10, 10)).toBe(true);
    expect(backgroundCheckRequired('home_delivery_and_high_risk', 'farm_shift', 50, 10)).toBe(false);
    for (const k of ['livestock_haul', 'equipment'] as const) expect(backgroundCheckRequired('home_delivery_and_high_risk', k, 0, 10)).toBe(true);
  });
  it('high_risk_only keeps livestock and equipment', () => {
    expect(backgroundCheckRequired('high_risk_only', 'delivery')).toBe(false);
    expect(backgroundCheckRequired('high_risk_only', 'equipment')).toBe(true);
    expect(backgroundCheckRequired('high_risk_only', 'livestock_haul')).toBe(true);
  });
  it('classifies gigs', () => {
    expect(gigKindForOrder({ mode: 'express_delivery', requires_livestock_hauler: false })).toBe('delivery');
    expect(gigKindForOrder({ mode: 'hybrid_pick_deliver', requires_livestock_hauler: false })).toBe('hybrid_pick_deliver');
    expect(gigKindForOrder({ mode: 'express_delivery', requires_livestock_hauler: true })).toBe('livestock_haul');
    expect(gigKindForShift({ task_type: 'harvest', requires_equipment: false })).toBe('farm_shift');
    expect(gigKindForShift({ task_type: 'harvest', requires_equipment: true })).toBe('equipment');
    expect(gigKindForShift({ task_type: 'hybrid_pick_deliver', requires_equipment: false })).toBe('hybrid_pick_deliver');
  });
});

describe('claim gate', () => {
  const tiers = evaluateTiers(ready, TODAY);
  const policy = 'home_delivery_and_high_risk' as const;
  it('checks suspension, agreements, Tier 2, background policy and equipment in that order', () => {
    expect(tierGateReason({ snapshot: { ...ready, account_suspended: true }, tiers, kind: 'farm_shift', policy })).toMatch(/suspended/);
    expect(tierGateReason({ snapshot: { ...ready, outstanding_agreements: ['Texas Addendum'] }, tiers, kind: 'farm_shift', policy })).toBe('Accept the updated agreements first: Texas Addendum');
    const noT2 = evaluateTiers({ ...ready, w9_submitted: false }, TODAY);
    expect(tierGateReason({ snapshot: ready, tiers: noT2, kind: 'farm_shift', policy })).toBe('Approved Worker (Tier 2) needed: W-9 tax form');
    expect(tierGateReason({ snapshot: ready, tiers, kind: 'farm_shift', policy })).toBeNull();
    expect(tierGateReason({ snapshot: { ...ready, completed_gigs: 10 }, tiers, kind: 'delivery', policy })).toMatch(/Finish your background check/);
    expect(tierGateReason({ snapshot: { ...ready, background_status: 'clear', completed_gigs: 10 }, tiers, kind: 'delivery', policy })).toBeNull();
  });
  it('lets a new Approved Worker deliver before the background check, until the threshold', () => {
    expect(DEFAULT_BACKGROUND_CHECK_AFTER_GIGS).toBe(10);
    for (const kind of ['delivery', 'hybrid_pick_deliver'] as const) {
      expect(tierGateReason({ snapshot: ready, tiers, kind, policy })).toBeNull();
      expect(tierGateReason({ snapshot: { ...ready, completed_gigs: 9 }, tiers, kind, policy })).toBeNull();
      expect(tierGateReason({ snapshot: { ...ready, completed_gigs: 10 }, tiers, kind, policy }))
        .toBe('You have completed 10 gigs. Finish your background check to keep taking these gigs (needed after 10)');
    }
    // An admin-set threshold is honoured; 0 means the check is needed before the first gig.
    expect(tierGateReason({ snapshot: { ...ready, completed_gigs: 3 }, tiers, kind: 'delivery', policy, backgroundAfterGigs: 3 })).toMatch(/Finish your background check/);
    expect(tierGateReason({ snapshot: ready, tiers, kind: 'delivery', policy, backgroundAfterGigs: 0 })).toBe('Your background check is not clear yet');
    // Livestock hauls need the check from the first gig.
    expect(tierGateReason({ snapshot: ready, tiers, kind: 'livestock_haul', policy })).toBe('Your background check is not clear yet');
    // Tier 2 is still required: the progressive window never skips it.
    expect(tierGateReason({ snapshot: ready, tiers: evaluateTiers({ ...ready, phone_verified: false }, TODAY), kind: 'delivery', policy })).toMatch(/^Approved Worker \(Tier 2\) needed/);
    // An adverse report blocks Trusted Worker and, past the threshold, deliveries.
    expect(tierGateReason({ snapshot: { ...ready, background_status: 'consider', completed_gigs: 10 }, tiers, kind: 'delivery', policy })).toMatch(/Finish your background check/);
  });
  it('counts gigs left before the check', () => {
    expect(gigsBeforeBackgroundCheck({ completed_gigs: 4, background_status: 'not_started' }, 10)).toBe(6);
    expect(gigsBeforeBackgroundCheck({ completed_gigs: 14, background_status: 'pending' }, 10)).toBe(0);
    expect(gigsBeforeBackgroundCheck({ completed_gigs: 4, background_status: 'clear' }, 10)).toBeNull();
    expect(backgroundBlockMessage('equipment', 20, 10)).toBe('Your background check is not clear yet');
  });
  it('delivery gigs need the driving documents even when Tier 2 came from the farm track', () => {
    const farmer = { ...ready, license_ok: false, insurance_ok: false, vehicle_verified: false, farm_labor_approved: true, background_status: 'clear' };
    const t = evaluateTiers(farmer, TODAY);
    expect(tierGateReason({ snapshot: farmer, tiers: t, kind: 'farm_shift', policy })).toBeNull();
    expect(tierGateReason({ snapshot: farmer, tiers: t, kind: 'delivery', policy })).toBe('Delivery gigs need an approved driver\'s licence and auto insurance');
    expect(tierGateReason({ snapshot: { ...ready, background_status: 'clear', driving_suspended: true }, tiers, kind: 'delivery', policy })).toMatch(/^Driving gigs are paused/);
    expect(tierGateReason({ snapshot: { ...ready, contractor_agreement: false }, tiers, kind: 'farm_shift', policy })).toBe('Accept the independent contractor agreement first');
  });
  it('equipment gigs need an approved operator who is a Trusted Worker', () => {
    const clear = { ...ready, background_status: 'clear' };
    expect(tierGateReason({ snapshot: clear, tiers: evaluateTiers(clear, TODAY), kind: 'equipment', policy })).toBe('Equipment gigs need equipment operator approval');
    const op = { ...clear, equipment_operator_approved: true };
    expect(tierGateReason({ snapshot: op, tiers: evaluateTiers(op, TODAY), kind: 'equipment', policy })).toBe('Equipment gigs need the Trusted Worker (Tier 3) badge');
    const vet = { ...op, completed_gigs: 10 };
    expect(tierGateReason({ snapshot: vet, tiers: evaluateTiers(vet, TODAY), kind: 'equipment', policy })).toBeNull();
  });
});

describe('agreements', () => {
  it('lists the base agreements per role', () => {
    expect(requiredDocKeys('customer', [])).toEqual(['tos', 'privacy_policy']);
    expect(requiredDocKeys('gig_worker', ['CA'])).toEqual(['tos', 'privacy_policy', 'data_retention_policy', 'worker_ica', 'produce_food_safety', 'state_addendum_ca']);
    expect(requiredDocKeys('farmer', ['OH'])).toEqual(['tos', 'privacy_policy', 'data_retention_policy', 'farmer_agreement', 'produce_food_safety', 'state_terms_default']);
  });
  it('adds one addendum per distinct state, falling back to default terms', () => {
    expect(STATE_ADDENDUM_STATES).toEqual(['CA', 'NY', 'NJ', 'MA', 'WA', 'CO', 'VA', 'CT', 'TX', 'FL']);
    expect(requiredDocKeys('gig_worker', ['ny', 'NY', 'PA', null]).slice(5)).toEqual(['state_addendum_ny', 'state_terms_default']);
    expect(requiredDocKeys('gig_worker', []).slice(5)).toEqual(['state_terms_default']);
  });
  it('reads the state from a US address', () => {
    expect(stateFromAddress('412 Orchard Rd, Rising Sun, MD 21911, United States')).toBe('MD');
    expect(stateFromAddress('12 Main St, Austin, Texas 78701')).toBe('TX');
    expect(stateFromAddress('1200 Shepherd Ln, Cecil County, MD')).toBe('MD');
    expect(stateFromAddress('1 Elm St, Boston, MA 02108-1234, USA')).toBe('MA');
    expect(stateFromAddress('Somewhere without a state')).toBeNull();
  });
});

describe('data retention', () => {
  it('maps entity types to the policy classes', () => {
    expect(RETENTION_CLASS).toEqual({ identity: '7_years', financial_tax: '7_years', gig_telemetry: '7_years', messages: '3_years', incident: '10_years_plus', legal_insurance: '10_years_plus' });
    expect(retainUntil('messages', new Date('2026-01-31T00:00:00Z')).toISOString()).toBe('2029-01-31T00:00:00.000Z');
    expect(retainUntil('incident', new Date('2026-01-31T00:00:00Z')).toISOString()).toBe('2036-01-31T00:00:00.000Z');
  });
  it('never purges a record on litigation hold', () => {
    const now = new Date('2040-01-01T00:00:00Z');
    expect(canPurge({ retain_until: '2030-01-01T00:00:00Z', litigation_hold: false }, now)).toBe(true);
    expect(canPurge({ retain_until: '2030-01-01T00:00:00Z', litigation_hold: true }, now)).toBe(false);
    expect(canPurge({ retain_until: '2045-01-01T00:00:00Z', litigation_hold: false }, now)).toBe(false);
  });
});

describe('legacy grace period (workers approved under the old rules)', () => {
  // Approved before tiers existed: agreement signed and background clear, but no DOB, ID, selfie, GPS or driving documents on file.
  const legacy: WorkerComplianceSnapshot = {
    ...ready, date_of_birth: null, gov_id_verified: false, selfie_verified: false, gps_permission_granted: false,
    license_ok: false, insurance_ok: false, background_status: 'clear', legacy_grace_until: '2027-01-07',
  };
  const policy = 'home_delivery_and_high_risk' as const;
  it('keeps them working under the old rules until the deadline, and says so', () => {
    const t = evaluateTiers(legacy, TODAY);
    expect(t.tier2.met).toBe(false);
    expect(t.grace).toEqual({ active: true, until: '2027-01-07' });
    expect(tierGateReason({ snapshot: legacy, tiers: t, kind: 'delivery', policy })).toBeNull();
    expect(tierGateReason({ snapshot: legacy, tiers: t, kind: 'farm_shift', policy })).toBeNull();
  });
  it('does not loosen anything: old rules (background clear for every gig), suspension and driving pauses still apply', () => {
    const notClear = { ...legacy, background_status: 'pending' };
    const t = evaluateTiers(notClear, TODAY);
    expect(tierGateReason({ snapshot: notClear, tiers: t, kind: 'farm_shift', policy })).toBe('Your background check is not clear yet');
    const paused = { ...legacy, driving_suspended: true };
    expect(tierGateReason({ snapshot: paused, tiers: evaluateTiers(paused, TODAY), kind: 'delivery', policy })).toMatch(/^Driving gigs are paused/);
    expect(tierGateReason({ snapshot: legacy, tiers: evaluateTiers(legacy, TODAY), kind: 'equipment', policy })).toBe('Equipment gigs need equipment operator approval');
  });
  it('ends on the deadline: after it the Tier 2 rule applies', () => {
    const t = evaluateTiers(legacy, '2027-01-08');
    expect(t.grace.active).toBe(false);
    expect(tierGateReason({ snapshot: legacy, tiers: t, kind: 'delivery', policy })).toBe('Approved Worker (Tier 2) needed: Finish Tier 1 (Identity Verified)');
    expect(evaluateTiers(legacy, '2027-01-07').grace.active).toBe(true);
  });
  it('is not active once Tier 2 is met, or for workers who never had one', () => {
    expect(evaluateTiers({ ...ready, legacy_grace_until: '2027-01-07' }, TODAY).grace.active).toBe(false);
    expect(evaluateTiers(ready, TODAY).grace).toEqual({ active: false, until: null });
  });
});
