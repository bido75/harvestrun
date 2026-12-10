// 3-tier worker verification (Pass 1 & 2): tier progression and badges, the claim gate (Tier 2, background check
// policy per gig kind, equipment + Tier 3, suspension), versioned agreement acceptance with state addenda,
// and data-retention records with litigation holds. Runs on its own users, farm and shifts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as adminRoute from '@/app/api/admin/[view]+api';
import * as authRoute from '@/app/api/auth/[action]+api';
import * as complianceRoute from '@/app/api/compliance/[action]+api';
import * as meRoute from '@/app/api/me+api';
import * as onboardingRoute from '@/app/api/onboarding/[step]+api';
import * as farmShifts from '@/app/api/farms/[id]/shifts+api';
import * as shiftAction from '@/app/api/shifts/[id]/[action]+api';
import { hashPassword } from '@/server/auth';
import { asService, pool } from '@/server/db';
import { canWorkerClaimGig, evaluateWorkerTierStatus } from '@/server/services/worker-gates';
import { purgeable, recordRetention, setLitigationHold } from '@/server/services/retention';
import { call, PASSWORD, sql, enableTwoStep, resetTwoStep } from './helpers';

const W = { fresh: 'd0000000-0000-4000-8000-0000000000c1', vet: 'd0000000-0000-4000-8000-0000000000c2', farmer: 'd0000000-0000-4000-8000-0000000000c3', legacy: 'd0000000-0000-4000-8000-0000000000c4' };
const FARM = 'e0000000-0000-4000-8000-0000000000c1';
const SHIFT = { a: 'e3000000-0000-4000-8000-0000000000c1', b: 'e3000000-0000-4000-8000-0000000000c2', equip: 'e3000000-0000-4000-8000-0000000000c3', c: 'e3000000-0000-4000-8000-0000000000c4', legacy: 'e3000000-0000-4000-8000-0000000000c5' };
const T: Record<string, string> = {};

async function login(email: string) {
  const r = await call(authRoute.POST, 'POST', '/api/auth/login', { params: { action: 'login' }, body: { email, password: PASSWORD } });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r.json.access_token as string;
}
const step = (s: string, token: string, body?: unknown) => call(onboardingRoute.POST, 'POST', `/api/onboarding/${s}`, { token, params: { step: s }, body });
const compliance = (action: string, token: string, query?: Record<string, string>) => call(complianceRoute.GET, 'GET', `/api/compliance/${action}`, { token, params: { action }, query });
const accept = (token: string, body: unknown) => call(complianceRoute.POST, 'POST', '/api/compliance/accept-agreements', { token, params: { action: 'accept-agreements' }, body });
const adminPost = (view: string, body: unknown) => call(adminRoute.POST, 'POST', `/api/admin/${view}`, { token: T.admin, params: { view }, body });
const claimShift = (id: string, token: string) => call(shiftAction.POST, 'POST', `/api/shifts/${id}/claim`, { token, params: { id, action: 'claim' }, body: {} });
const shiftSql = (id: string, extra = '') => sql(`insert into farm_shifts (id, farm_id, title, task_type, pay_type, rate_cents, estimated_hours, wps_confirmed, water_shade_confirmed, start_time, end_time${extra ? ', requires_equipment' : ''})
  values ($1, $2, 'Tier test shift', 'harvest', 'hourly', 1800, 4, true, true, now() + interval '1 day', now() + interval '1 day 4 hours'${extra ? ', true' : ''})`, [id, FARM]);

afterAll(() => resetTwoStep());
beforeAll(async () => {
  const hash = await hashPassword(PASSWORD);
  for (const [id, email, name, role] of [[W.fresh, 'tier-fresh@test.harvestrun.app', 'Fern Fresh', 'gig_worker'], [W.vet, 'tier-vet@test.harvestrun.app', 'Val Veteran', 'gig_worker'],
    [W.farmer, 'tier-farmer@test.harvestrun.app', 'Cal Farmer', 'farmer'], [W.legacy, 'tier-legacy@test.harvestrun.app', 'Lee Legacy', 'gig_worker']] as const) {
    await sql('insert into users (id, email, phone, full_name, password_hash, email_verified_at) values ($1, $2, $3, $4, $5, now())', [id, email, '+15555550177', name, hash]);
    await sql('insert into user_roles (user_id, role) values ($1, $2)', [id, role]);
  }
  await sql(`insert into farms (id, owner_id, name, location, address, fsma_attested_at, wps_attested_at, onboarding_status, state_code)
             values ($1, $2, 'Golden State Test Farm', 'SRID=4326;POINT(-121.5 38.5)', '1 Delta Rd, Sacramento, CA 95814', now(), now(), 'approved', 'CA')`, [FARM, W.farmer]);
  for (const id of [SHIFT.a, SHIFT.b, SHIFT.c, SHIFT.legacy]) await shiftSql(id);
  await shiftSql(SHIFT.equip, 'equipment');
  T.admin = await login('admin@demo.harvestrun.app');
  await enableTwoStep(T.admin);
  T.fresh = await login('tier-fresh@test.harvestrun.app');
  T.vet = await login('tier-vet@test.harvestrun.app');
  T.legacy = await login('tier-legacy@test.harvestrun.app');
  T.farmer = await login('tier-farmer@test.harvestrun.app');
  expect((await adminPost('step-up', { password: PASSWORD })).status).toBe(200);
});

afterAll(async () => {
  await sql("update compliance_settings set background_check_policy = 'home_delivery_and_high_risk', background_check_after_gigs = 10");
  await sql("update legal_documents set enforced = false where version = '2026-12-draft-1'");
  await pool().end().catch(() => {});
});

describe('tier 1 → tier 2 progression', () => {
  it('starts with nothing and lists what is missing', async () => {
    expect((await step('worker-profile', T.fresh, { vehicle_type: 'sedan' })).status).toBe(200);
    const s = await compliance('status', T.fresh);
    expect(s.status).toBe(200);
    expect(s.json.badges).toEqual([]);
    expect(s.json.tier1.missing).toEqual(['Verify your phone number', 'Date of birth (18 or older)', 'Government ID approved', 'Selfie check approved']);
    expect(s.json.background_check_policy).toBe('home_delivery_and_high_risk');
  });

  it('refuses an under-18 worker and records date of birth + home state', async () => {
    const kid = await step('identity', T.fresh, { date_of_birth: `${new Date().getUTCFullYear() - 16}-01-01`, state_code: 'CA' });
    expect(kid.status).toBe(422);
    const ok = await step('identity', T.fresh, { date_of_birth: '1994-05-06', state_code: 'ca' });
    expect(ok.status).toBe(200);
    expect(ok.json.user).toMatchObject({ date_of_birth: '1994-05-06', state_code: 'CA' });
    expect((await sql("select retention_class from data_retention_records where entity_type = 'identity' and entity_id = $1", [W.fresh]))[0].retention_class).toBe('7_years');
  });

  it('earns Identity Verified once phone, government ID and selfie are approved', async () => {
    await sql('update users set phone_verified_at = now() where id = $1', [W.fresh]);
    await sql("update worker_profiles set identity_status = 'pending', last_selfie_verified_at = now() where user_id = $1", [W.fresh]);
    const r = await adminPost('gear-review', { worker_id: W.fresh, item: 'identity', decision: 'approve' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const row = (await sql('select tier1_identity_verified, tier1_verified_at, tier2_active_worker from worker_profiles where user_id = $1', [W.fresh]))[0];
    expect(row).toMatchObject({ tier1_identity_verified: true, tier2_active_worker: false });
    expect(row.tier1_verified_at).not.toBeNull();
    expect((await sql("select title from notifications where user_id = $1 and title like 'Badge earned%'", [W.fresh])).map((n) => n.title)).toEqual(['Badge earned: Identity Verified']);
  });

  it('blocks a paid shift until Tier 2 is complete', async () => {
    const c = await claimShift(SHIFT.a, T.fresh);
    expect(c.status).toBe(422);
    expect(c.json.error.message).toBe('Accept the independent contractor agreement first');
  });

  it('earns Approved Worker with W-9, payouts, emergency contact, GPS, agreement and a farm track (no background check)', async () => {
    expect((await step('w9', T.fresh, { legal_name: 'Fern Fresh', tax_classification: 'individual', tin_last4: '1234', signature_name: 'Fern Fresh', certify: true })).status).toBe(200);
    expect((await step('emergency-contact', T.fresh, { name: 'Pat Fresh', phone: '+15555550188' })).status).toBe(200);
    expect((await step('gps-permission', T.fresh, { granted: true })).status).toBe(200);
    expect((await step('contractor-agreement', T.fresh)).status).toBe(200);
    // The one-tap agreement also records which version of the contractor agreement was accepted.
    expect(await sql("select doc_key, version from user_legal_acceptances where user_id = $1", [W.fresh])).toEqual([{ doc_key: 'worker_ica', version: '2026-12-draft-1' }]);
    let me = await call(meRoute.GET, 'GET', '/api/me', { token: T.fresh });
    expect(me.json.onboarding.gig_worker.tiers.tier2.missing).toEqual(['One work track approved: delivery (licence, insurance, VIN) or farm labor (safety training)']);
    expect(me.json.onboarding.gig_worker.complete).toBe(false);
    await step('farm-labor', T.fresh);
    expect((await adminPost('worker-review', { worker_id: W.fresh, field: 'labor', decision: 'approved' })).status).toBe(200);
    me = await call(meRoute.GET, 'GET', '/api/me', { token: T.fresh });
    expect(me.json.onboarding.gig_worker.tiers.badges).toEqual(['Identity Verified', 'Approved Worker']);
    expect(me.json.onboarding.gig_worker.complete).toBe(true);
    expect((await sql('select background_status from worker_profiles where user_id = $1', [W.fresh]))[0].background_status).toBe('not_started');
  });
});

describe('claim gate and the background check policy', () => {
  it('lets a Tier 2 worker claim a supervised farm shift without a background check', async () => {
    const c = await claimShift(SHIFT.a, T.fresh);
    expect(c.status, JSON.stringify(c.json)).toBe(200);
  });

  it('lets a new Approved Worker deliver before the background check and needs it after the threshold; driving documents always', async () => {
    const reason = async () => (await sql("select app.worker_tier_block_reason($1, 'delivery', '{}') as reason", [W.fresh]))[0].reason;
    // No background check yet and 0 gigs: the only thing missing for deliveries is the driving documents.
    expect(await reason()).toBe('Delivery gigs need an approved driver\'s licence and auto insurance');
    await sql("update worker_profiles set completed_gigs = 9 where user_id = $1", [W.fresh]);
    expect(await reason()).toBe('Delivery gigs need an approved driver\'s licence and auto insurance');
    await sql("update worker_profiles set completed_gigs = 10 where user_id = $1", [W.fresh]);
    expect(await reason()).toBe('You have completed 10 gigs. Finish your background check to keep taking these gigs (needed after 10)');
    // Livestock hauls need the check from the first gig.
    await sql("update worker_profiles set completed_gigs = 0 where user_id = $1", [W.fresh]);
    expect((await sql("select app.worker_tier_block_reason($1, 'livestock_haul', '{}') as reason", [W.fresh]))[0].reason).toBe('Your background check is not clear yet');
    await sql("update worker_profiles set background_status = 'clear', completed_gigs = 10 where user_id = $1", [W.fresh]);
    expect(await reason()).toBe('Delivery gigs need an approved driver\'s licence and auto insurance');
    await sql("update worker_profiles set background_status = 'not_started', completed_gigs = 0 where user_id = $1", [W.fresh]);
  });

  it('lets a Tier 2 worker go online without a background check', async () => {
    const r = await step('online', T.fresh, { online: true });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    await step('online', T.fresh, { online: false });
  });

  it('follows the policy switch and the gig threshold, which only compliance can change', async () => {
    const denied = await call(adminRoute.POST, 'POST', '/api/admin/background-policy', { token: T.fresh, params: { view: 'background-policy' }, body: { policy: 'all_paid_gigs', reason_code: 'policy_change' } });
    expect(denied.status).toBe(403);
    expect((await adminPost('background-policy', { policy: 'all_paid_gigs', reason_code: 'nope' })).status).toBe(422);
    expect((await adminPost('background-policy', { policy: 'all_paid_gigs', reason_code: 'policy_change', note: 'test' })).status).toBe(200);
    // Progressive even under all_paid_gigs: a new worker keeps working until the threshold.
    expect(await canWorkerClaimGig(W.fresh, { type: 'shift', id: SHIFT.b })).toEqual({ allowed: true, reason: null });
    await sql("update worker_profiles set completed_gigs = 10 where user_id = $1", [W.fresh]);
    expect(await canWorkerClaimGig(W.fresh, { type: 'shift', id: SHIFT.b }))
      .toEqual({ allowed: false, reason: 'You have completed 10 gigs. Finish your background check to keep taking these gigs (needed after 10)' });
    await sql("update worker_profiles set completed_gigs = 0 where user_id = $1", [W.fresh]);
    // Threshold 0 = the check is needed before the first gig.
    expect((await adminPost('background-after-gigs', { gigs: 0, reason_code: 'nope' })).status).toBe(422);
    expect((await adminPost('background-after-gigs', { gigs: 0, reason_code: 'policy_change' })).status).toBe(200);
    expect(await canWorkerClaimGig(W.fresh, { type: 'shift', id: SHIFT.b })).toEqual({ allowed: false, reason: 'Your background check is not clear yet' });
    expect((await adminPost('background-after-gigs', { gigs: 10, reason_code: 'policy_change' })).status).toBe(200);
    expect((await adminPost('background-policy', { policy: 'home_delivery_and_high_risk', reason_code: 'policy_change' })).status).toBe(200);
    expect(await canWorkerClaimGig(W.fresh, { type: 'shift', id: SHIFT.b })).toEqual({ allowed: true, reason: null });
    expect((await sql("select count(*)::int n from admin_audit_logs where action_type = 'compliance.background_policy'"))[0].n).toBe(2);
    expect((await sql("select count(*)::int n from admin_audit_logs where action_type = 'compliance.background_after_gigs'"))[0].n).toBe(2);
    const st = await compliance('status', T.fresh);
    expect(st.json).toMatchObject({ background_check_after_gigs: 10, gigs_before_background_check: 10 });
  });

  it('shows the compliance reason on the shift board', async () => {
    const { workerShifts } = await import('@/server/services/shifts');
    const board = await workerShifts(W.fresh);
    const equip = board.open.find((s: { id: string }) => s.id === SHIFT.equip) as { blocked_reason: string } | undefined;
    expect(equip?.blocked_reason).toBe('Your background check is not clear yet');
  });

  it('blocks a suspended account', async () => {
    await sql('update users set is_suspended = true where id = $1', [W.fresh]);
    expect(await canWorkerClaimGig(W.fresh, { type: 'shift', id: SHIFT.b })).toEqual({ allowed: false, reason: 'Your account is suspended pending a compliance review' });
    await sql('update users set is_suspended = false where id = $1', [W.fresh]);
    expect((await evaluateWorkerTierStatus(W.fresh))!.tier2.met).toBe(true);
  });
});

describe('agreements and state addenda', () => {
  it('stops a farmer posting shifts while an enforced farmer agreement is unaccepted, and never for drafts', async () => {
    const start = new Date(Date.now() + 2 * 86400e3);
    const body = { title: 'Agreement gate shift', task_type: 'harvest', pay_type: 'hourly', rate_cents: 1800, estimated_hours: 4, wps_confirmed: true, water_shade_confirmed: true,
      start_time: start.toISOString(), end_time: new Date(start.getTime() + 4 * 3600e3).toISOString() };
    const post = () => call(farmShifts.POST, 'POST', `/api/farms/${FARM}/shifts`, { token: T.farmer, params: { id: FARM }, body });
    expect((await post()).status).toBe(201);
    await sql("update legal_documents set enforced = true where doc_key = 'farmer_agreement' and version = '2026-12-draft-1'");
    try {
      const blocked = await post();
      expect(blocked.status).toBe(422);
      expect(blocked.json.error.message).toMatch(/Accept the updated HarvestRun agreements/);
      const me = await call(meRoute.GET, 'GET', '/api/me', { token: T.farmer });
      expect(me.json.onboarding.farmer.steps.agreements).toBe(false);
      const docs = await compliance('agreements', T.farmer, { role: 'farmer' });
      const fa = docs.json.documents.find((d: { doc_key: string }) => d.doc_key === 'farmer_agreement');
      expect((await accept(T.farmer, { role: 'farmer', document_ids: [fa.id], agree: true })).status).toBe(200);
      expect((await post()).status).toBe(201);
    } finally {
      await sql("update legal_documents set enforced = false where doc_key = 'farmer_agreement'");
    }
  });

  it('resolves the base documents plus the home and farm state addenda', async () => {
    const r = await compliance('agreements', T.fresh, { role: 'gig_worker', state: 'TX' });
    expect(r.status).toBe(200);
    expect(r.json.states).toEqual(['CA', 'TX']);
    expect(r.json.documents.map((d: { doc_key: string }) => d.doc_key)).toEqual(
      ['tos', 'privacy_policy', 'data_retention_policy', 'worker_ica', 'produce_food_safety', 'state_addendum_ca', 'state_addendum_tx']);
    expect(r.json.documents[0].body_markdown).toContain('DRAFT, pending counsel review');
    // Drafts are visible and acceptable, but nothing blocks until compliance enforces a version.
    expect(r.json.blocking).toEqual([]);
    expect(r.json.outstanding).not.toContain('worker_ica');
  });

  it('blocks claims once an addendum is enforced, until the worker accepts it', async () => {
    const [ca] = await sql("select id from legal_documents where doc_key = 'state_addendum_ca' and version = '2026-12-draft-1'");
    expect((await adminPost('legal-enforce', { document_id: ca.id, enforced: true, reason_code: 'counsel_approved' })).status).toBe(200);
    expect(await canWorkerClaimGig(W.fresh, { type: 'shift', id: SHIFT.b })).toEqual({ allowed: false, reason: 'Accept the updated agreements first: California Addendum' });
    const me = await call(meRoute.GET, 'GET', '/api/me', { token: T.fresh });
    expect(me.json.onboarding.gig_worker.tiers.tier2.missing).toEqual(['Accept: California Addendum']);

    expect((await accept(T.fresh, { role: 'gig_worker', document_ids: [ca.id], agree: false })).status).toBe(400);
    const first = await accept(T.fresh, { role: 'gig_worker', document_ids: [ca.id], agree: true });
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    expect(first.json.recorded).toBe(1);
    expect(first.json.blocking).toEqual([]);
    const again = await accept(T.fresh, { role: 'gig_worker', document_ids: [ca.id], agree: true });
    expect(again.json.recorded).toBe(0);
    const rows = await sql("select accepted_at, ip_address, state_code, role from user_legal_acceptances where user_id = $1 and doc_key = 'state_addendum_ca'", [W.fresh]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state_code: 'CA', role: 'gig_worker' });
    expect(rows[0].ip_address).not.toBeNull();
    const [ret] = await sql(`select r.retention_class, r.retain_until > now() + interval '9 years' as long from data_retention_records r
                              join user_legal_acceptances a on a.id = r.entity_id where a.user_id = $1 and a.doc_key = 'state_addendum_ca'`, [W.fresh]);
    expect(ret).toEqual({ retention_class: '10_years_plus', long: true });
    expect(await canWorkerClaimGig(W.fresh, { type: 'shift', id: SHIFT.b })).toEqual({ allowed: true, reason: null });
  });

  it('asks again when a new enforced version is published, and refuses stale document ids', async () => {
    const [old] = await sql("select id from legal_documents where doc_key = 'state_addendum_ca' and version = '2026-12-draft-1'");
    const pub = await adminPost('legal-publish', { doc_key: 'state_addendum_ca', version: '2027-01-v1', title: 'California Addendum', state_code: 'CA',
      body_markdown: '# California Addendum\n\nCounsel-approved test text for the California addendum.', applies_to: ['gig_worker', 'farmer'], enforced: true, reason_code: 'counsel_approved' });
    expect(pub.status, JSON.stringify(pub.json)).toBe(200);
    expect((await canWorkerClaimGig(W.fresh, { type: 'shift', id: SHIFT.b })).reason).toBe('Accept the updated agreements first: California Addendum');
    expect((await accept(T.fresh, { role: 'gig_worker', document_ids: [old.id], agree: true })).status).toBe(409);
    expect((await accept(T.fresh, { role: 'gig_worker', document_ids: [pub.json.id], agree: true })).json.recorded).toBe(1);
    expect((await canWorkerClaimGig(W.fresh, { type: 'shift', id: SHIFT.b })).allowed).toBe(true);
    await sql("update legal_documents set is_active = false where doc_key = 'state_addendum_ca' and version = '2027-01-v1'");
    await sql("update legal_documents set enforced = false where doc_key = 'state_addendum_ca'");
  });

  it('adds the farm state addendum for a gig in another state', async () => {
    await sql("update farms set state_code = 'TX' where id = $1", [FARM]);
    const [tx] = await sql("select id from legal_documents where doc_key = 'state_addendum_tx' and version = '2026-12-draft-1'");
    await sql('update legal_documents set enforced = true where id = $1', [tx.id]);
    expect((await canWorkerClaimGig(W.fresh, { type: 'shift', id: SHIFT.b })).reason).toBe('Accept the updated agreements first: Texas Addendum');
    // The worker's own status is unaffected: Texas only applies to gigs at Texas farms.
    expect((await evaluateWorkerTierStatus(W.fresh))!.tier2.met).toBe(true);
    await sql('update legal_documents set enforced = false where id = $1', [tx.id]);
    await sql("update farms set state_code = 'CA' where id = $1", [FARM]);
  });
});

describe('tier 3: Trusted Worker and equipment gigs', () => {
  beforeAll(async () => {
    await sql('update users set phone_verified_at = now(), date_of_birth = $2, state_code = $3, w9_status = $4 where id = $1', [W.vet, '1985-02-02', 'CA', 'submitted']);
    await sql(`insert into worker_profiles (user_id, vehicle_type, background_status, contractor_agreement_at, farm_labor_approved, labor_status, identity_status,
                 last_selfie_verified_at, emergency_contact_name, emergency_contact_phone, gps_permission_granted, completed_gigs)
               values ($1, 'pickup_truck', 'clear', now(), true, 'approved', 'approved', now(), 'Vic Vet', '+15555550166', true, 9)`, [W.vet]);
  });

  it('unlocks at 10 completed gigs and is required (with operator approval) for equipment shifts', async () => {
    expect((await evaluateWorkerTierStatus(W.vet))!.badges).toEqual(['Identity Verified', 'Approved Worker']);
    expect(await canWorkerClaimGig(W.vet, { type: 'shift', id: SHIFT.equip })).toEqual({ allowed: false, reason: 'Equipment gigs need equipment operator approval' });
    expect((await step('equipment-operator', T.vet, { experience: 'Six years on compact tractors and forklifts; OSHA forklift card.' })).status).toBe(200);
    expect((await adminPost('gear-review', { worker_id: W.vet, item: 'equipment', decision: 'approve' })).status).toBe(200);
    expect(await canWorkerClaimGig(W.vet, { type: 'shift', id: SHIFT.equip })).toEqual({ allowed: false, reason: 'Equipment gigs need the Trusted Worker (Tier 3) badge' });
    await sql('update worker_profiles set completed_gigs = 10 where user_id = $1', [W.vet]);
    const t = await evaluateWorkerTierStatus(W.vet);
    expect(t!.tier3).toMatchObject({ met: true, eligible_by: 'gigs' });
    expect((await sql("select 1 from notifications where user_id = $1 and title = 'Badge earned: Trusted Worker'", [W.vet]))).toHaveLength(1);
    expect((await claimShift(SHIFT.equip, T.vet)).status).toBe(200);
  });

  it('also unlocks at $1,000 earned, and loses the badge on 3 strikes', async () => {
    await sql('update worker_profiles set completed_gigs = 2 where user_id = $1', [W.vet]);
    expect((await evaluateWorkerTierStatus(W.vet))!.tier3.met).toBe(false);
    await sql(`insert into payout_ledger (user_id, kind, amount_cents, shift_id, status, provider) values ($1, 'farm_wage', 100000, $2, 'settled', 'ledger')`, [W.vet, SHIFT.c]);
    const t = await evaluateWorkerTierStatus(W.vet);
    expect(t!.tier3).toMatchObject({ met: true, eligible_by: 'earnings', earnings_cents: 100000 });
    expect((await sql('select lifetime_earnings_cents from worker_profiles where user_id = $1', [W.vet]))[0].lifetime_earnings_cents).toBe(100000);
    await sql('update worker_profiles set strike_count = 3 where user_id = $1', [W.vet]);
    expect((await evaluateWorkerTierStatus(W.vet))!.tier3.met).toBe(false);
    expect((await sql('select tier3_trusted_worker, tier3_verified_at from worker_profiles where user_id = $1', [W.vet]))[0]).toEqual({ tier3_trusted_worker: false, tier3_verified_at: null });
  });

  it('keeps tier flags out of reach of the worker', async () => {
    await expect(sql(`do $$ begin perform set_config('app.user_id', '${W.vet}', true); set local role harvestrun_api;
                       update worker_profiles set tier3_trusted_worker = true where user_id = '${W.vet}'; end $$`)).rejects.toThrow(/Only HarvestRun compliance/);
  });
});

describe('legacy grace period', () => {
  it('lets a worker approved under the old rules keep working until the deadline, then asks for Tier 2', async () => {
    // Approved before tiers: agreement signed, background clear, farm labor approved; no DOB, ID, selfie or GPS on file.
    await sql(`insert into worker_profiles (user_id, vehicle_type, contractor_agreement_at, background_status, farm_labor_approved, tier_grace_until)
               values ($1, 'sedan', now(), 'clear', true, current_date + 30)`, [W.legacy]);
    const me = await call(meRoute.GET, 'GET', '/api/me', { token: T.legacy });
    expect(me.json.onboarding.gig_worker.tiers.tier2.met).toBe(false);
    expect(me.json.onboarding.gig_worker.tiers.grace.active).toBe(true);
    expect(me.json.onboarding.gig_worker.complete).toBe(true);
    expect(await canWorkerClaimGig(W.legacy, { type: 'shift', id: SHIFT.legacy })).toEqual({ allowed: true, reason: null });

    await sql('update worker_profiles set tier_grace_until = current_date - 1 where user_id = $1', [W.legacy]);
    const after = await call(meRoute.GET, 'GET', '/api/me', { token: T.legacy });
    expect(after.json.onboarding.gig_worker.complete).toBe(false);
    const c = await claimShift(SHIFT.legacy, T.legacy);
    expect(c.status).toBe(422);
    expect(c.json.error.message).toMatch(/^Approved Worker \(Tier 2\) needed/);
  });

  it('keeps the old background rule during grace and protects the deadline from the API role', async () => {
    await sql("update worker_profiles set tier_grace_until = current_date + 30, background_status = 'pending' where user_id = $1", [W.legacy]);
    expect(await canWorkerClaimGig(W.legacy, { type: 'shift', id: SHIFT.legacy })).toEqual({ allowed: false, reason: 'Your background check is not clear yet' });
    await expect(sql(`do $$ begin perform set_config('app.user_id', '${W.legacy}', true); set local role harvestrun_api;
                       update worker_profiles set tier_grace_until = current_date + 365 where user_id = '${W.legacy}'; end $$`)).rejects.toThrow(/Only HarvestRun compliance/);
  });
});

describe('data retention and litigation holds', () => {
  it('never lets a record on hold be purged', async () => {
    await asService(async (c) => {
      await recordRetention(c, 'messages', W.vet, new Date('2020-01-01T00:00:00Z'));
      expect(await purgeable(c, 'messages', W.vet)).toBe(true);
      await expect(setLitigationHold(c, { entity: 'messages', entityId: W.vet, hold: true, reason: ' ', actorId: null })).rejects.toThrow(/reason/);
      await setLitigationHold(c, { entity: 'messages', entityId: W.vet, hold: true, reason: 'Insurance claim 42', actorId: null });
      expect(await purgeable(c, 'messages', W.vet)).toBe(false);
      // Idempotent: recording again keeps the original window and the hold.
      expect((await recordRetention(c, 'messages', W.vet))!.litigation_hold).toBe(true);
      await setLitigationHold(c, { entity: 'messages', entityId: W.vet, hold: false, reason: null, actorId: null });
      expect(await purgeable(c, 'messages', W.vet)).toBe(true);
      expect(await purgeable(c, 'incident', W.vet)).toBe(false); // no record → kept
    });
  });
});
