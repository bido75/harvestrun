// MASTER_SPEC slices 1-5: the features added on top of the first build.
import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as adminRoute from '@/app/api/admin/[view]+api';
import * as authRoute from '@/app/api/auth/[action]+api';
import * as meRoute from '@/app/api/me+api';
import * as onboardingRoute from '@/app/api/onboarding/[step]+api';
import * as ordersRoute from '@/app/api/orders+api';
import * as orderAction from '@/app/api/orders/[id]/[action]+api';
import * as quoteRoute from '@/app/api/quote+api';
import * as uploads from '@/app/api/uploads+api';
import * as walletRoute from '@/app/api/wallet+api';
import * as checkrHook from '@/app/api/webhooks/checkr+api';
import { pool } from '@/server/db';
import { env } from '@/server/env';
import { expireSubstitutions } from '@/server/services/substitutions';
import { cancellationFee } from '@/domain/cancellation';
import { call, IDS, SEAL, JPEG, PASSWORD, sql, enableTwoStep, resetTwoStep } from './helpers';

const step = (s: string, token: string, body?: unknown) => call(onboardingRoute.POST, 'POST', `/api/onboarding/${s}`, { token, params: { step: s }, body });
const adminAct = (view: string, body: unknown) => call(adminRoute.POST, 'POST', `/api/admin/${view}`, { token: T.admin, params: { view }, body });
async function signUp(roles: string[]) {
  const email = `spec-${roles[0]}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
  const r = await call(authRoute.POST, 'POST', '/api/auth/signup', { params: { action: 'signup' }, body: { email, password: 'long-enough-password-1', full_name: 'Pat Tester', roles } });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  const me = await call(meRoute.GET, 'GET', '/api/me', { token: r.json.access_token });
  return { token: r.json.access_token as string, id: me.json.user.id as string };
}

/** Intercepts Checkr staging and NHTSA vPIC calls; everything else goes to the real fetch. */
const realFetch = globalThis.fetch;
const mock = { vinBody: 'Sport Utility Vehicle (SUV)/Multi-Purpose Vehicle (MPV)', calls: [] as string[] };
function installFetchMock() {
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('vpic.nhtsa.dot.gov')) {
      mock.calls.push(url);
      return Response.json({ Results: [{ Make: 'HONDA', Model: 'Pilot', ModelYear: '2019', BodyClass: mock.vinBody, ErrorCode: '0' }] });
    }
    if (url.startsWith(env.checkr.baseUrl)) {
      mock.calls.push(`${init?.method ?? 'GET'} ${url}`);
      expect(String((init?.headers as Record<string, string>).Authorization)).toMatch(/^Basic /);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.endsWith('/candidates')) return Response.json({ id: `cand_${body.custom_id}`, email: body.email }, { status: 201 });
      if (url.endsWith('/invitations')) {
        expect(body.package).toBe('driver_pro');
        expect(body.work_locations[0]).toMatchObject({ country: 'US' });
        return Response.json({ id: 'inv_1', status: 'pending', candidate_id: body.candidate_id, invitation_url: 'https://apply.checkr-staging.com/invite/test' }, { status: 201 });
      }
      return Response.json({ error: 'not mocked' }, { status: 404 });
    }
    return realFetch(input as RequestInfo, init);
  });
}
const sign = (raw: string) => createHmac('sha256', env.checkr.webhookSecret!).update(raw).digest('hex');
const hook = (raw: string, sig: string | null) => call(checkrHook.POST, 'POST', '/api/webhooks/checkr', { raw, headers: { 'content-type': 'application/json', ...(sig ? { 'x-checkr-signature': sig } : {}) } });

export const T: Record<string, string> = {};
async function login(who: string, deviceId?: string) {
  const r = await call(authRoute.POST, 'POST', '/api/auth/login', {
    params: { action: 'login' }, body: { email: `${who}@demo.harvestrun.app`, password: PASSWORD }, headers: deviceId ? { 'x-device-id': deviceId } : {},
  });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r.json.access_token as string;
}

afterAll(() => resetTwoStep());
beforeAll(async () => {
  for (const who of ['jordan', 'sam', 'lea', 'marcus', 'ana', 'admin']) T[who] = await login(who);
  await enableTwoStep(T.admin);
});
afterAll(async () => { await pool().end(); });

describe('slice 1: schema, seed and auth', () => {
  it('has the spec tables and seeded demo data across all four roles', async () => {
    const tables = await sql<{ table_name: string }>(`select table_name from information_schema.tables where table_schema = 'public'
      and table_name in ('batch_routes','masked_threads','masked_messages','safety_incidents','selfie_checks','payout_ledger','webhook_events','ai_decision_logs','disputes','reviews')`);
    expect(tables.length).toBe(10);
    const roles = await sql<{ roles: string[] }>('select roles::text[] as roles from app.user_role_arrays where user_id = $1', [IDS.lea]);
    expect(roles[0].roles.sort()).toEqual(['customer', 'farmer']);
    const farms = await sql('select name, onboarding_status, fsma_compliant from farms where id = any($1::uuid[]) order by name', [[IDS.shepherd, IDS.leaFarms]]);
    expect(farms.map((f) => f.onboarding_status)).toEqual(['approved', 'approved']);
    const goat = await sql('select is_variable_weight, category from inventory_items where id = $1', [IDS.goat]);
    expect(goat[0]).toMatchObject({ is_variable_weight: true, category: 'meat' });
  });

  it('verifies a phone number with an SMS one-time code', async () => {
    const r = await call(authRoute.POST, 'POST', '/api/auth/request-phone-code', { token: T.jordan, params: { action: 'request-phone-code' }, body: { phone: '+15555550199' } });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.dev_code).toMatch(/^\d{6}$/);
    const bad = await call(authRoute.POST, 'POST', '/api/auth/verify-phone', { token: T.jordan, params: { action: 'verify-phone' }, body: { code: r.json.dev_code === '000000' ? '111111' : '000000' } });
    expect(bad.status).toBe(401);
    const ok = await call(authRoute.POST, 'POST', '/api/auth/verify-phone', { token: T.jordan, params: { action: 'verify-phone' }, body: { code: r.json.dev_code } });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.user.phone_verified_at).toBeTruthy();
    expect(ok.json.user.phone).toBe('+15555550199');
  });

  it('switches the active role only to roles the user holds', async () => {
    const ok = await call(meRoute.POST, 'POST', '/api/me', { token: T.lea, body: { active_role: 'farmer' } });
    expect(ok.status).toBe(200);
    expect(ok.json.user.active_role).toBe('farmer');
    const no = await call(meRoute.POST, 'POST', '/api/me', { token: T.lea, body: { active_role: 'admin' } });
    expect(no.status).toBe(403);
  });

  it('requires a selfie re-check when a worker signs in on a new device', async () => {
    await login('ana', 'device-ana-phone-1');
    let w = await sql('select next_selfie_required from worker_profiles where user_id = $1', [IDS.ana]);
    expect(w[0].next_selfie_required).toBe(false); // first device = enrolment
    await login('ana', 'device-ana-phone-1');
    w = await sql('select next_selfie_required from worker_profiles where user_id = $1', [IDS.ana]);
    expect(w[0].next_selfie_required).toBe(false);
    await login('ana', 'device-ana-new-tablet');
    w = await sql('select next_selfie_required, is_online from worker_profiles where user_id = $1', [IDS.ana]);
    expect(w[0]).toMatchObject({ next_selfie_required: true, is_online: false });
    await sql('update worker_profiles set next_selfie_required = false, is_online = true where user_id = $1', [IDS.ana]);
  });

  it('keeps new trust & safety tables private through RLS', async () => {
    const c = await pool().connect();
    try {
      await c.query('begin');
      await c.query("select set_config('app.user_id', $1, true)", [IDS.jordan]);
      await c.query('set local role harvestrun_api');
      const r = await c.query('select count(*)::int n from safety_incidents');
      expect(r.rows[0].n).toBe(0);
      await expect(c.query("insert into safety_incidents (reporter_id, kind) values ($1, 'sos')", [IDS.jordan])).rejects.toThrow();
    } finally {
      await c.query('rollback');
      c.release();
    }
  });
});

describe('slice 2: onboarding (Checkr, NHTSA VIN, compliance gating, W-9)', () => {
  let w: { token: string; id: string };
  beforeAll(async () => { w = await signUp(['gig_worker']); installFetchMock(); });
  afterAll(() => { vi.unstubAllGlobals(); env.checkr.apiKey = undefined; env.checkr.webhookSecret = undefined; });

  it('verifies the VIN with NHTSA and matches the body class to the declared vehicle', async () => {
    expect((await step('worker-profile', w.token, { vehicle_type: 'suv' })).status).toBe(200);
    const typo = await step('vin', w.token, { vin: '1HGCM82633A004353' });
    expect(typo.status).toBe(422); // fails the check digit, never reaches NHTSA
    mock.vinBody = 'Sedan/Saloon';
    const wrong = await step('vin', w.token, { vin: '1HGCM82633A004352' });
    expect(wrong.status, JSON.stringify(wrong.json)).toBe(200);
    expect(wrong.json.verified).toBe(false);
    mock.vinBody = 'Sport Utility Vehicle (SUV)/Multi-Purpose Vehicle (MPV)';
    const ok = await step('vin', w.token, { vin: '1HGCM82633A004352' });
    expect(ok.json).toMatchObject({ verified: true });
    expect(ok.json.me.onboarding.gig_worker.steps.vin_verified).toBe(true);
    expect(ok.json.me.onboarding.gig_worker.profile.vin).toBe('***004352');
  });

  it('runs background checks only through Checkr (no key = unavailable, never a manual clear)', async () => {
    expect((await step('background-check', w.token)).status).toBe(422); // contractor agreement first
    await step('contractor-agreement', w.token);
    const off = await step('background-check', w.token);
    expect(off.status).toBe(503);
    expect(off.json.error.code).toBe('checkr_unconfigured');
    env.checkr.apiKey = 'test_checkr_key';
    env.checkr.webhookSecret = 'test_checkr_key';
    const r = await step('background-check', w.token);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ status: 'invitation_sent', invitation_url: 'https://apply.checkr-staging.com/invite/test' });
    const row = (await sql('select checkr_candidate_id, background_status from worker_profiles where user_id = $1', [w.id]))[0];
    expect(row).toMatchObject({ checkr_candidate_id: `cand_${w.id}`, background_status: 'invitation_sent' });
    // Admins cannot clear a worker who has no Checkr "consider" report.
    expect((await adminAct('worker-review', { worker_id: w.id, field: 'background', decision: 'clear' })).status).toBe(409);
  });

  it('applies signed Checkr webhooks exactly once', async () => {
    const evt = (id: string, type: string, object: Record<string, unknown>) => JSON.stringify({ id, object: 'event', type, data: { object: { candidate_id: `cand_${w.id}`, ...object } } });
    const done = evt(`evt_${w.id}_1`, 'report.completed', { id: 'rep_1', object: 'report', status: 'complete', result: 'clear', adjudication: null });
    expect((await hook(done, null)).status).toBe(400);
    expect((await hook(done, 'deadbeef')).status).toBe(400);
    const first = await hook(done, `sha256=${sign(done)}`);
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    expect(first.json).toMatchObject({ received: true, applied: 'clear' });
    const again = await hook(done, sign(done));
    expect(again.json).toEqual({ duplicate: true });
    expect((await sql("select count(*)::int n from webhook_events where id = $1 and provider = 'checkr'", [`checkr:evt_${w.id}_1`]))[0].n).toBe(1);
    expect((await sql('select background_status, checkr_report_id from worker_profiles where user_id = $1', [w.id]))[0]).toMatchObject({ background_status: 'clear', checkr_report_id: 'rep_1' });

    // A late "invitation.completed" never downgrades a clear result.
    const late = evt(`evt_${w.id}_2`, 'invitation.completed', { id: 'inv_1', object: 'invitation', status: 'completed', report_id: 'rep_1' });
    await hook(late, sign(late));
    expect((await sql('select background_status from worker_profiles where user_id = $1', [w.id]))[0].background_status).toBe('clear');

    // A "consider" report goes to an admin, who can engage after individualized assessment.
    const consider = evt(`evt_${w.id}_3`, 'report.completed', { id: 'rep_1', object: 'report', status: 'complete', result: 'consider' });
    expect((await hook(consider, sign(consider))).json.applied).toBe('consider');
    const q = await call(adminRoute.GET, 'GET', '/api/admin/queues', { token: T.admin, params: { view: 'queues' } });
    expect(q.json.background.some((b: { user_id: string }) => b.user_id === w.id)).toBe(true);
    expect((await adminAct('worker-review', { worker_id: w.id, field: 'background', decision: 'clear' })).status).toBe(200);
    expect((await sql('select background_status, checkr_adjudication from worker_profiles where user_id = $1', [w.id]))[0])
      .toMatchObject({ background_status: 'clear', checkr_adjudication: 'engaged' });
  });

  it('collects a W-9 (last 4 only) and an emergency contact', async () => {
    const bad = await step('w9', w.token, { legal_name: 'Pat Tester', tax_classification: 'individual', tin_last4: '1234', signature_name: 'Someone Else', certify: true });
    expect(bad.status).toBe(422);
    const ok = await step('w9', w.token, { legal_name: 'Pat Tester', tax_classification: 'individual', tin_last4: '1234', signature_name: 'pat tester', certify: true });
    expect(ok.json.user.w9_status).toBe('submitted');
    const ec = await step('emergency-contact', w.token, { name: 'Sam Tester', phone: '+15555550142' });
    expect(ec.json.onboarding.gig_worker.steps).toMatchObject({ w9: true, emergency_contact: true, vin_verified: true, background: true });
  });

  it('keeps a farm hidden until food safety, WPS and current insurance are approved', async () => {
    const f = await signUp(['farmer']);
    const farm = await step('farm', f.token, { name: 'Spec Test Farm', address: '1 Test Lane, Elkton, MD', location: { lat: 39.61, lng: -75.83 } });
    expect(farm.status, JSON.stringify(farm.json)).toBe(200);
    const farmId = farm.json.id as string;
    const att = await step('attest', f.token, { farm_id: farmId, fsma: true, wps: true });
    expect(att.json.onboarding_status).toBe('pending_docs'); // no insurance yet

    const up = await call(uploads.POST, 'POST', '/api/uploads', { token: f.token, query: { kind: 'compliance_doc' }, raw: JPEG, headers: { 'content-type': 'image/jpeg' } });
    const doc = (extra: Record<string, unknown>) => step('compliance-doc', f.token, { farm_id: farmId, doc_type: 'liability_insurance', upload_id: up.json.id, ...extra });
    expect((await doc({})).status).toBe(422);
    expect((await doc({ expires_at: '2020-01-01' })).status).toBe(422);
    const d = await doc({ expires_at: '2099-12-31' });
    expect(d.status, JSON.stringify(d.json)).toBe(200);
    expect((await sql('select onboarding_status from farms where id = $1', [farmId]))[0].onboarding_status).toBe('under_review');

    const rev = await adminAct('compliance-review', { doc_id: d.json.id, approve: true });
    expect(rev.json).toMatchObject({ ok: true, onboarding_status: 'approved' });
    const me = await call(meRoute.GET, 'GET', '/api/me', { token: f.token });
    expect(me.json.onboarding.farmer.steps).toMatchObject({ liability_insurance: true, farm_approved: true });

    expect((await adminAct('farm-review', { farm_id: farmId, decision: 'reject', note: 'Outside service area' })).json.onboarding_status).toBe('rejected');
  });

  it('refuses checkout from a farm that is not approved', async () => {
    const body = { farm_id: IDS.leaFarms, mode: 'express_delivery', address_id: IDS.jordanHome, lines: [{ item_id: IDS.apples, quantity: 1 }] };
    expect((await call(quoteRoute.POST, 'POST', '/api/quote', { token: T.jordan, body })).status).toBe(200);
    await sql("update farms set onboarding_status = 'under_review' where id = $1", [IDS.leaFarms]);
    try {
      const r = await call(quoteRoute.POST, 'POST', '/api/quote', { token: T.jordan, body });
      expect(r.status).toBe(422);
      expect(r.json.error.message).toMatch(/not taking orders/);
    } finally {
      await sql("update farms set onboarding_status = 'approved' where id = $1", [IDS.leaFarms]);
    }
  });

  it('shows a 1099 summary in the wallet', async () => {
    const r = await call(walletRoute.GET, 'GET', '/api/wallet', { token: T.marcus });
    expect(r.status).toBe(200);
    for (const t of r.json.tax) expect(t).toMatchObject({ form: '1099-NEC', threshold_cents: 200_000 });
  });
});

let seq = 0;
async function placeOrder(farmId: string, lines: { item_id: string; quantity: number }[]) {
  const r = await call(ordersRoute.POST, 'POST', '/api/orders', {
    token: T.jordan, headers: { 'idempotency-key': `spec-${Date.now()}-${seq++}` },
    body: { farm_id: farmId, mode: 'express_delivery', lines, address_id: IDS.jordanHome, tip_cents: 300 },
  });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json;
}
const act = (action: string, id: string, token: string, body?: unknown) =>
  call(orderAction.POST, 'POST', `/api/orders/${id}/${action}`, { token, params: { id, action }, body: body ?? {} });
const stock = async (itemId: string) => (await sql('select stock_quantity from inventory_items where id = $1', [itemId]))[0].stock_quantity as number;

describe('slice 3: checkout tax, substitutions and cancellation fees', () => {
  beforeAll(async () => {
    const pm = await step('payment-method', T.jordan, { return_path: '/customer' });
    expect(pm.status, JSON.stringify(pm.json)).toBe(200);
  });

  it('quotes tax as zero (tax_source none) until Stripe Tax is enabled', async () => {
    const r = await call(quoteRoute.POST, 'POST', '/api/quote', { token: T.jordan, body: { farm_id: IDS.leaFarms, mode: 'express_delivery', address_id: IDS.jordanHome, lines: [{ item_id: IDS.apples, quantity: 1 }] } });
    expect(r.json).toMatchObject({ tax_cents: 0, tax_source: 'none' });
    expect(r.json.total_cents).toBe(r.json.subtotal_cents + r.json.delivery_fee_cents + r.json.pick_fee_cents + r.json.service_fee_cents + r.json.tip_cents);
  });

  it('swaps an out-of-stock item after the customer approves, and captures the new total', async () => {
    const o = await placeOrder(IDS.leaFarms, [{ item_id: IDS.strawberries, quantity: 2 }]);
    const line = o.items[0];
    expect((await act('start-prep', o.id, T.lea)).status).toBe(200);
    // Only the farm (or the Pick & Deliver worker on a hybrid order) may propose.
    expect((await act('propose-substitution', o.id, T.marcus, { order_item_id: line.id, kind: 'remove' })).status).toBe(403);
    // A swap that costs more than the card hold is refused.
    const tooMuch = await act('propose-substitution', o.id, T.lea, { order_item_id: line.id, kind: 'swap', substitute_item_id: IDS.apples, quantity: 2 });
    expect(tooMuch.status).toBe(422);

    const applesBefore = await stock(IDS.apples);
    const p = await act('propose-substitution', o.id, T.lea, { order_item_id: line.id, kind: 'swap', substitute_item_id: IDS.apples, quantity: 1, note: 'Berries got rained on' });
    expect(p.status, JSON.stringify(p.json)).toBe(200);
    expect(p.json.lines[0]).toMatchObject({ substitution_status: 'proposed', substitute_name: 'Honeycrisp Apples (5-lb Bag)', proposed_line_total_cents: 1200 });
    expect((await sql('select status from orders where id = $1', [o.id]))[0].status).toBe('substitution_pending');
    expect((await act('ready', o.id, T.lea, { ...SEAL, weights: [] })).status).toBe(409); // cannot pack while the customer decides
    expect((await sql("select count(*)::int n from notifications where user_id = $1 and kind = 'substitution' and data->>'order_id' = $2", [IDS.jordan, o.id]))[0].n).toBe(1);

    const d = await act('substitution', o.id, T.jordan, { order_item_id: line.id, approve: true });
    expect(d.status, JSON.stringify(d.json)).toBe(200);
    expect(d.json).toMatchObject({ outcome: 'approved', order_status: 'preparing' });
    expect(await stock(IDS.apples)).toBe(applesBefore - 1);

    const ready = await act('ready', o.id, T.lea, { ...SEAL, weights: [] });
    expect(ready.status, JSON.stringify(ready.json)).toBe(200);
    const subtotal = 1200, service = Math.round(subtotal * 0.06);
    expect(ready.json.captured_cents).toBe(subtotal + o.delivery_fee_cents + o.pick_fee_cents + service + o.tip_cents);
  });

  it('refunds the line automatically when the customer does not answer within 10 minutes', async () => {
    const o = await placeOrder(IDS.leaFarms, [{ item_id: IDS.strawberries, quantity: 1 }, { item_id: IDS.apples, quantity: 1 }]);
    const berries = o.items.find((i: { item_id: string }) => i.item_id === IDS.strawberries);
    await act('start-prep', o.id, T.lea);
    expect((await act('propose-substitution', o.id, T.lea, { order_item_id: berries.id, kind: 'remove' })).status).toBe(200);
    await sql("update order_items set substitution_expires_at = now() - interval '1 second' where id = $1", [berries.id]);
    expect(await expireSubstitutions()).toBeGreaterThanOrEqual(1);
    const [line] = await sql('select substitution_status, final_line_total_cents from order_items where id = $1', [berries.id]);
    expect(line).toEqual({ substitution_status: 'rejected_refunded', final_line_total_cents: 0 });
    const [row] = await sql('select status, subtotal_cents from orders where id = $1', [o.id]);
    expect(row).toEqual({ status: 'preparing', subtotal_cents: 1200 });
    expect((await act('substitution', o.id, T.jordan, { order_item_id: berries.id, approve: true })).status).toBe(409);
  });

  it('closes the order and releases the hold when every line is refused', async () => {
    const o = await placeOrder(IDS.leaFarms, [{ item_id: IDS.strawberries, quantity: 1 }]);
    await act('propose-substitution', o.id, T.lea, { order_item_id: o.items[0].id, kind: 'remove' });
    const d = await act('substitution', o.id, T.jordan, { order_item_id: o.items[0].id, approve: false });
    expect(d.json).toMatchObject({ outcome: 'rejected_refunded', order_status: 'cancelled' });
    expect((await sql('select status from payments where order_id = $1', [o.id]))[0].status).toBe('canceled');
  });

  it('charges a stage-based cancellation fee only after the customer confirms it', async () => {
    const o = await placeOrder(IDS.shepherd, [{ item_id: IDS.goat, quantity: 1 }]);
    await act('start-prep', o.id, T.sam);
    const ask = await act('cancel', o.id, T.jordan, { reason: 'plans changed' });
    expect(ask.status).toBe(409);
    expect(ask.json.error.code).toBe('cancellation_fee');
    const expected = cancellationFee({ status: 'preparing', by: 'customer', subtotal_cents: o.subtotal_cents, delivery_fee_cents: o.delivery_fee_cents, driver_assigned: false });
    expect(ask.json.error.details.fee_cents).toBe(expected.fee_cents);
    const ok = await act('cancel', o.id, T.jordan, { reason: 'plans changed', accept_fee_cents: expected.fee_cents });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json).toMatchObject({ status: 'cancelled', cancellation_fee_cents: expected.fee_cents, captured_amount_cents: expected.fee_cents });
    const ledger = await sql("select user_id, amount_cents from payout_ledger where order_id = $1 and kind = 'farmer_payout'", [o.id]);
    expect(ledger).toEqual([{ user_id: IDS.sam, amount_cents: expected.fee_cents }]);
  });

  it('counts completed gigs and asks for a selfie every 15th', async () => {
    await sql('update worker_profiles set completed_gigs = 13, next_selfie_required = false, is_online = true where user_id = $1', [IDS.ana]);
    await sql('select app.count_completed_gig($1)', [IDS.ana]);
    expect((await sql('select next_selfie_required from worker_profiles where user_id = $1', [IDS.ana]))[0].next_selfie_required).toBe(false);
    await sql('select app.count_completed_gig($1)', [IDS.ana]);
    expect((await sql('select completed_gigs, next_selfie_required, is_online from worker_profiles where user_id = $1', [IDS.ana]))[0])
      .toEqual({ completed_gigs: 15, next_selfie_required: true, is_online: false });
    await sql('update worker_profiles set next_selfie_required = false, is_online = true where user_id = $1', [IDS.ana]);
  });
});
