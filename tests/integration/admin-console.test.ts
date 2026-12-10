// Module 7: Admin & Compliance console. RBAC by sub-role, step-up, append-only audit chain, farm
// compliance queue + capabilities, compliance watchdog (reminders + capability-specific revocation),
// FCRA adverse action through Checkr, gear verification, dispatch overrides, payout holds, finance.
// Everything here runs on its own users/farms/shifts so the seeded demo data other files use is untouched.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as adminRoute from '@/app/api/admin/[view]+api';
import * as authRoute from '@/app/api/auth/[action]+api';
import * as complianceCron from '@/app/api/cron/compliance-watchdog+api';
import * as onboardingRoute from '@/app/api/onboarding/[step]+api';
import * as uploads from '@/app/api/uploads+api';
import { hashPassword } from '@/server/auth';
import { pool } from '@/server/db';
import { env } from '@/server/env';
import { processPendingTransfers } from '@/server/services/settlement';
import { call, IDS, JPEG, PASSWORD, sql, makeTierReady, enableTwoStep, resetTwoStep } from './helpers';

const T: Record<string, string> = {};
const U = {
  driver: 'd0000000-0000-4000-8000-0000000000a1',
  screened: 'd0000000-0000-4000-8000-0000000000a2',
  coolerHigh: 'd0000000-0000-4000-8000-0000000000a3',
  coolerLow: 'd0000000-0000-4000-8000-0000000000a4',
  newAdmin: 'd0000000-0000-4000-8000-0000000000a5',
  farmer: 'd0000000-0000-4000-8000-0000000000a6',
  customer: 'd0000000-0000-4000-8000-0000000000a7',
};
const FARM = 'e0000000-0000-4000-8000-0000000000b1';
const MEAT_DOC = 'e1000000-0000-4000-8000-0000000000b1';
const INS_DOC = 'e1000000-0000-4000-8000-0000000000b2';
const WPS_DOC = 'e1000000-0000-4000-8000-0000000000b3';
const MEAT_ITEM = 'e2000000-0000-4000-8000-0000000000b1';
const SHIFT = 'e3000000-0000-4000-8000-0000000000b1';

async function login(email: string) {
  const r = await call(authRoute.POST, 'POST', '/api/auth/login', { params: { action: 'login' }, body: { email, password: PASSWORD } });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r.json.access_token as string;
}
const get = (view: string, token: string, query?: Record<string, string | number>) => call(adminRoute.GET, 'GET', `/api/admin/${view}`, { token, params: { view }, query });
const post = (view: string, token: string, body: unknown, headers?: Record<string, string>) => call(adminRoute.POST, 'POST', `/api/admin/${view}`, { token, params: { view }, body, headers });
const stepUp = async (who: string) => expect((await post('step-up', T[who], { password: PASSWORD })).status).toBe(200);
const auditRows = (targetId: string) => sql<{ admin_id: string | null; action_type: string; reason_code: string | null; previous_state: any; new_state: any }>(
  'select admin_id, action_type, reason_code, previous_state, new_state from admin_audit_logs where target_id = $1 order by id', [targetId]);

afterAll(() => resetTwoStep());
beforeAll(async () => {
  const hash = await hashPassword(PASSWORD);
  const users: [string, string, string, string][] = [
    [U.driver, 'm7-driver@test.harvestrun.app', 'Riley Driver', 'gig_worker'],
    [U.screened, 'm7-screened@test.harvestrun.app', 'Quinn Screened', 'gig_worker'],
    [U.coolerHigh, 'm7-cooler-high@test.harvestrun.app', 'Hi Confidence', 'gig_worker'],
    [U.coolerLow, 'm7-cooler-low@test.harvestrun.app', 'Lo Confidence', 'gig_worker'],
    [U.newAdmin, 'm7-new-admin@test.harvestrun.app', 'New Admin', 'customer'],
    [U.farmer, 'm7-farmer@test.harvestrun.app', 'Pat Pasture', 'farmer'],
    [U.customer, 'm7-customer@test.harvestrun.app', 'Cam Customer', 'customer'],
  ];
  for (const [id, email, name, role] of users) {
    await sql('insert into users (id, email, full_name, password_hash, email_verified_at) values ($1, $2, $3, $4, now())', [id, email, name, hash]);
    await sql('insert into user_roles (user_id, role) values ($1, $2)', [id, role]);
  }
  for (const id of [U.driver, U.screened, U.coolerHigh, U.coolerLow]) {
    await sql(`insert into worker_profiles (user_id, vehicle_type, background_status, contractor_agreement_at, farm_labor_approved, labor_status)
               values ($1, 'suv', 'clear', now(), true, 'approved')`, [id]);
  }
  await makeTierReady([U.driver, U.screened, U.coolerHigh, U.coolerLow]);
  await sql(`insert into farms (id, owner_id, name, location, address, fsma_attested_at, wps_attested_at, usda_inspection_number, inspection_verified_at, onboarding_status)
             values ($1, $2, 'Pasture Test Farm', 'SRID=4326;POINT(-75.9 39.7)', '1 Test Rd', now(), now(), 'EST-777', now(), 'approved')`, [FARM, U.farmer]);
  await sql(`insert into farm_compliance_docs (id, farm_id, doc_type, inspection_number, status, reviewed_at, expires_at) values
               ($1, $4, 'usda_grant_of_inspection', 'EST-777', 'approved', now(), current_date + 100),
               ($2, $4, 'liability_insurance', null, 'approved', now(), current_date + 10),
               ($3, $4, 'wps_attestation', null, 'pending', null, null)`, [MEAT_DOC, INS_DOC, WPS_DOC, FARM]);
  await sql(`insert into inventory_items (id, farm_id, name, category, unit, unit_price_cents, stock_quantity, is_available)
             values ($1, $2, 'Test lamb chops', 'meat', 'lb', 1800, 5, true)`, [MEAT_ITEM, FARM]);
  await sql(`insert into farm_shifts (id, farm_id, worker_id, title, task_type, pay_type, rate_cents, estimated_hours, wps_confirmed, water_shade_confirmed, start_time, end_time, status)
             values ($1, $2, $3, 'Test harvest', 'harvest', 'hourly', 1800, 4, true, true, now() - interval '10 minutes', now() + interval '4 hours', 'claimed')`, [SHIFT, FARM, U.driver]);

  T.admin = await login('admin@demo.harvestrun.app');
  T.compliance = await login('compliance@demo.harvestrun.app');
  T.dispatch = await login('dispatch@demo.harvestrun.app');
  T.support = await login('support@demo.harvestrun.app');
  for (const t of [T.admin, T.compliance, T.dispatch, T.support]) await enableTwoStep(t);
  T.driver = await login('m7-driver@test.harvestrun.app');
  T.customer = await login('m7-customer@test.harvestrun.app');
});

afterAll(async () => {
  vi.unstubAllGlobals();
  env.checkr.apiKey = undefined;
  await pool().end().catch(() => {});
});

describe('RBAC and step-up', () => {
  it('gates every console view by admin sub-role', async () => {
    expect((await get('farms', T.customer)).status).toBe(403);
    const d = await get('farms', T.dispatch);
    expect(d.status).toBe(403);
    expect(d.json.error.code).toBe('admin_forbidden');
    expect((await get('farms', T.compliance)).status).toBe(200);
    expect((await get('dispatch', T.dispatch)).status).toBe(200);
    expect((await get('finance', T.dispatch)).status).toBe(403);
    expect((await get('finance', T.support)).status).toBe(200);
    expect((await get('dispatch', T.admin)).status).toBe(200);
    const me = await get('me', T.compliance);
    expect(me.json.sub_roles).toEqual(['compliance_officer']);
  });

  it('returns role lists as arrays (enum arrays need a text cast for node-pg)', async () => {
    const fin = await get('finance', T.admin);
    expect(fin.status).toBe(200);
    expect(fin.json.w9.length).toBeGreaterThan(0);
    for (const u of fin.json.w9) expect(Array.isArray(u.roles)).toBe(true);
    const users = await get('users', T.admin);
    expect(users.status).toBe(200);
    for (const u of users.json.users ?? users.json) expect(Array.isArray(u.roles)).toBe(true);
  });

  it('requires a fresh step-up for sensitive actions and logs failed attempts', async () => {
    const before = await post('team', T.admin, { email: 'm7-new-admin@test.harvestrun.app', sub_role: 'dispatch_ops', grant: true });
    expect(before.status).toBe(403);
    expect(before.json.error.code).toBe('step_up_required');
    expect((await post('step-up', T.admin, { password: 'wrong-password-123' })).status).toBe(401);
    await stepUp('admin');
    const ok = await post('team', T.admin, { email: 'm7-new-admin@test.harvestrun.app', sub_role: 'dispatch_ops', grant: true, note: 'night shift' });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.sub_roles).toEqual(['dispatch_ops']);
    expect((await sql("select 1 from user_roles where user_id = $1 and role = 'admin'", [U.newAdmin])).length).toBe(1);
    const log = await auditRows(U.newAdmin);
    expect(log.at(-1)).toMatchObject({ admin_id: IDS.admin, action_type: 'team.grant', previous_state: [], new_state: ['dispatch_ops'] });
    expect((await sql("select count(*)::int n from admin_audit_logs where action_type = 'admin.step_up_failed' and admin_id = $1", [IDS.admin]))[0].n).toBe(1);
    // A compliance officer cannot manage the team at all.
    expect((await post('team', T.compliance, { email: 'm7-new-admin@test.harvestrun.app', sub_role: 'super_admin', grant: true })).status).toBe(403);
  });
});

describe('append-only audit log', () => {
  it('refuses updates and deletes, and the hash chain verifies', async () => {
    await expect(sql('update admin_audit_logs set note = $1 where id = (select max(id) from admin_audit_logs)', ['tampered'])).rejects.toThrow(/append-only/);
    await expect(sql('delete from admin_audit_logs')).rejects.toThrow(/append-only/);
    const r = await get('audit', T.admin);
    expect(r.status).toBe(200);
    expect(r.json.chain.ok).toBe(true);
    expect(r.json.rows.length).toBeGreaterThan(0);
  });

  it('detects a row edited around the triggers', async () => {
    const [{ id, note }] = await sql('select id, note from admin_audit_logs order by id limit 1');
    await sql('alter table admin_audit_logs disable trigger admin_audit_logs_no_update');
    try {
      await sql('update admin_audit_logs set note = $2 where id = $1', [id, 'tampered']);
      const bad = await get('audit', T.admin);
      expect(bad.json.chain).toMatchObject({ ok: false, first_bad_id: Number(id) });
      await sql('update admin_audit_logs set note = $2 where id = $1', [id, note]);
    } finally {
      await sql('alter table admin_audit_logs enable trigger admin_audit_logs_no_update');
    }
    expect((await get('audit', T.admin)).json.chain.ok).toBe(true);
  });
});

describe('farm compliance queue', () => {
  it('filters queues and shows documents with expiry', async () => {
    const r = await get('farms', T.compliance, { filter: 'expiring' });
    expect(r.status).toBe(200);
    expect(r.json.farms.map((f: { id: string }) => f.id)).toContain(FARM);
    expect(r.json.counts.expiring).toBeGreaterThan(0);
    const d = await get('farm', T.compliance, { id: FARM });
    expect(d.json.docs.find((x: { id: string }) => x.id === INS_DOC).days_left).toBe(10);
  });

  it('needs a reason code to reject, and sends the templated note on resubmission', async () => {
    const noReason = await post('farm-doc-review', T.compliance, { doc_id: WPS_DOC, decision: 'reject' });
    expect(noReason.status).toBe(422);
    const r = await post('farm-doc-review', T.compliance, { doc_id: WPS_DOC, decision: 'resubmit', reason_code: 'missing_pages', note: 'Page 2 please' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const [doc] = await sql('select status, resubmission_requested, reason_code, review_notes from farm_compliance_docs where id = $1', [WPS_DOC]);
    expect(doc).toMatchObject({ status: 'rejected', resubmission_requested: true, reason_code: 'missing_pages' });
    expect(doc.review_notes).toMatch(/complete document.*Page 2 please/);
    const [n] = await sql("select body from notifications where user_id = $1 and title = 'Please resubmit a document' order by created_at desc limit 1", [U.farmer]);
    expect(n.body).toMatch(/signature page/);
  });

  it('toggles capabilities independently, unpublishes affected listings and blocks re-listing', async () => {
    const r = await post('farm-capabilities', T.compliance, { farm_id: FARM, can_sell_meat: false, reason_code: 'investigation', note: 'Label check' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ changed: ['can_sell_meat'], unpublished: 1 });
    const [f] = await sql('select can_sell_produce, can_sell_meat, can_post_labor_shifts from farms where id = $1', [FARM]);
    expect(f).toEqual({ can_sell_produce: true, can_sell_meat: false, can_post_labor_shifts: true });
    await expect(sql('update inventory_items set is_available = true where id = $1', [MEAT_ITEM])).rejects.toThrow(/Meat can only be listed/);
    expect((await post('farm-capabilities', T.dispatch, { farm_id: FARM, can_sell_meat: true, reason_code: 'investigation' })).status).toBe(403);
    expect((await post('farm-capabilities', T.compliance, { farm_id: FARM, can_sell_meat: true, reason_code: 'investigation' })).status).toBe(200);
    expect((await auditRows(FARM)).filter((a) => a.action_type === 'farm.capabilities').map((a) => a.new_state)).toEqual([{ can_sell_meat: false }, { can_sell_meat: true }]);
    // The farmer cannot flip a capability through the user-scoped API role either.
    const c = await pool().connect();
    try {
      await c.query('begin');
      await c.query("select set_config('app.user_id', $1, true)", [U.farmer]);
      await c.query('set local role harvestrun_api');
      await expect(c.query('update farms set can_sell_meat = false where id = $1', [FARM])).rejects.toThrow(/Only HarvestRun compliance/);
    } finally {
      await c.query('rollback');
      c.release();
    }
  });
});

describe('compliance watchdog', () => {
  it('sends one reminder per threshold, and the cron is idempotent', async () => {
    const run = () => call(complianceCron.POST, 'POST', '/api/cron/compliance-watchdog', {});
    const r = await run();
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const sent = await sql('select threshold_days from compliance_reminders where subject_id = $1 order by threshold_days', [INS_DOC]);
    // 10 days left: the 14-day reminder (and 30 is marked done, not sent separately).
    expect(sent.map((s) => s.threshold_days)).toEqual([14, 30]);
    expect((await sql("select count(*)::int n from notifications where user_id = $1 and kind = 'compliance_expiring'", [U.farmer]))[0].n).toBe(1);
    await run();
    expect((await sql("select count(*)::int n from notifications where user_id = $1 and kind = 'compliance_expiring'", [U.farmer]))[0].n).toBe(1);
  });

  it('revokes only can_sell_meat when the meat certificate expires, and restores it when a renewal is approved', async () => {
    await sql("update inventory_items set is_available = true where id = $1", [MEAT_ITEM]);
    await sql('update farm_compliance_docs set expires_at = current_date - 1 where id = $1', [MEAT_DOC]);
    const r = await call(complianceCron.POST, 'POST', '/api/cron/compliance-watchdog', {});
    expect(r.json.farms.capabilities_revoked).toBeGreaterThanOrEqual(1);
    const [f] = await sql('select can_sell_produce, can_sell_meat, can_post_labor_shifts from farms where id = $1', [FARM]);
    expect(f).toEqual({ can_sell_produce: true, can_sell_meat: false, can_post_labor_shifts: true });
    expect((await sql('select is_available from inventory_items where id = $1', [MEAT_ITEM]))[0].is_available).toBe(false);
    const auto = (await auditRows(FARM)).find((a) => a.action_type === 'compliance.auto_revoke');
    expect(auto).toMatchObject({ admin_id: null, reason_code: 'document_expired', new_state: { can_sell_meat: false } });

    const [renewal] = await sql(`insert into farm_compliance_docs (farm_id, doc_type, inspection_number, status) values ($1, 'usda_grant_of_inspection', 'EST-777', 'pending') returning id`, [FARM]);
    const ok = await post('farm-doc-review', T.compliance, { doc_id: renewal.id, decision: 'approve', expires_at: '2099-01-01' });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect((await sql('select can_sell_meat from farms where id = $1', [FARM]))[0].can_sell_meat).toBe(true);
  });

  it('locks driving (not farm shifts) when auto insurance expires, and unlocks after verified renewal', async () => {
    await sql("update worker_profiles set insurance_expires_at = current_date - 1, insurance_status = 'approved', license_expires_at = current_date + 400, license_status = 'approved' where user_id = $1", [U.driver]);
    await call(complianceCron.POST, 'POST', '/api/cron/compliance-watchdog', {});
    const [w] = await sql("select driving_suspended_at is not null as locked, farm_labor_approved, app.worker_block_reason(user_id, false, 1, 'express_delivery') as block from worker_profiles where user_id = $1", [U.driver]);
    expect(w.locked).toBe(true);
    expect(w.farm_labor_approved).toBe(true);
    expect(w.block).toMatch(/Driving gigs are paused: auto insurance expired/);
    expect((await auditRows(U.driver)).at(-1)).toMatchObject({ admin_id: null, action_type: 'compliance.auto_revoke', new_state: { driving: false, farm_shifts: true } });

    const up = async () => (await call(uploads.POST, 'POST', '/api/uploads', { token: T.driver, query: { kind: 'other' }, raw: JPEG, headers: { 'content-type': 'image/jpeg' } })).json.id as string;
    const docs = await call(onboardingRoute.POST, 'POST', '/api/onboarding/driver-docs', { token: T.driver, params: { step: 'driver-docs' },
      body: { insurance_policy_number: 'POL-123', insurance_expires_at: '2099-06-30', insurance_upload_id: await up(), license_expires_at: '2099-01-01', license_upload_id: await up() } });
    expect(docs.status, JSON.stringify(docs.json)).toBe(200);
    const q = await get('gear', T.compliance);
    expect(q.json.find((g: { user_id: string }) => g.user_id === U.driver)).toMatchObject({ insurance_status: 'pending', insurance_policy_number: 'POL-123' });
    const rej = await post('gear-review', T.compliance, { worker_id: U.driver, item: 'license', decision: 'reject' });
    expect(rej.status).toBe(422); // reason code required
    expect((await post('gear-review', T.compliance, { worker_id: U.driver, item: 'insurance', decision: 'approve' })).status).toBe(200);
    expect((await sql('select driving_suspended_at from worker_profiles where user_id = $1', [U.driver]))[0].driving_suspended_at).not.toBeNull();
    expect((await post('gear-review', T.compliance, { worker_id: U.driver, item: 'license', decision: 'approve' })).status).toBe(200);
    expect((await sql('select driving_suspended_at from worker_profiles where user_id = $1', [U.driver]))[0].driving_suspended_at).toBeNull();
  });
});

describe('gear queue bulk approval', () => {
  it('bulk-approves only coolers Gemma approved with confidence >= 0.90', async () => {
    for (const [id, conf] of [[U.coolerHigh, 0.95], [U.coolerLow, 0.6]] as const) {
      const [u] = await sql(`insert into uploads (owner_id, kind, storage, object_key, mime_type, bytes, sha256) values ($1, 'cooler_verification', 'local', $2, 'image/jpeg', 10, 'x') returning id`, [id, `test/${id}.jpg`]);
      await sql("update worker_profiles set cooler_status = 'pending', cooler_upload_id = $2 where user_id = $1", [id, u.id]);
      await sql(`insert into ai_decision_logs (feature, model, source, status, actor_id, subject_type, subject_id, input_summary, output)
                 values ('equipment_inspection', 'gemma-4-e2b', 'device', 'ok', $1, 'worker', $1, $2, $3)`,
        [id, JSON.stringify({ upload_id: u.id }), JSON.stringify({ verdict: conf > 0.9 ? 'approved' : 'needs_review', result: { approved: true, confidence: conf, detected_items: ['insulated cooler', 'ice packs'], warnings: [] } })]);
    }
    const q = await get('gear', T.compliance);
    expect(q.json.find((g: { user_id: string }) => g.user_id === U.coolerHigh)).toMatchObject({ ai_confidence: 0.95, ai_tags: ['insulated cooler', 'ice packs'] });
    const r = await post('gear-bulk-approve', T.compliance, {});
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.worker_ids).toContain(U.coolerHigh);
    expect(r.json.worker_ids).not.toContain(U.coolerLow);
    expect((await sql('select has_insulated_cooler from worker_profiles where user_id = $1', [U.coolerLow]))[0].has_insulated_cooler).toBe(false);
    expect((await post('gear-bulk-approve', T.compliance, { min_confidence: 0.5 })).status).toBe(400);
  });
});

describe('FCRA adverse action (Checkr staging API)', () => {
  const calls: { method: string; url: string; body: any }[] = [];
  beforeAll(async () => {
    await sql("update worker_profiles set background_status = 'consider', checkr_report_id = 'rpt_m7', checkr_result = 'consider' where user_id = $1", [U.screened]);
    env.checkr.apiKey = 'test_key';
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ method: init.method ?? 'GET', url, body: init.body ? JSON.parse(String(init.body)) : null });
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
      if (url.endsWith('/reports/rpt_m7/adverse_items')) return json({ data: [{ id: 'ai_1', text: 'Reckless driving (2025)' }] });
      if (url.endsWith('/reports/rpt_m7/adverse_actions')) return json({ id: 'aa_1', status: 'pending', report_id: 'rpt_m7', post_notice_scheduled_at: JSON.parse(String(init.body)).post_notice_scheduled_at });
      if (url.endsWith('/adverse_actions/aa_1')) return json({ id: 'aa_1', status: 'complete', report_id: 'rpt_m7', post_notice_scheduled_at: null });
      return new Response('{"error":"not found"}', { status: 404 });
    });
  });

  it('walks assessment -> pre-adverse -> waiting period -> final adverse, fully audited', async () => {
    const pre = { worker_id: U.screened, action: 'pre_adverse', reason_code: 'driving_record' };
    expect((await post('fcra', T.compliance, pre)).json.error.code).toBe('step_up_required');
    await stepUp('compliance');
    expect((await post('fcra', T.compliance, pre)).status).toBe(409); // assessment first
    const a = await post('fcra', T.compliance, { worker_id: U.screened, action: 'assess', reason_code: 'driving_record',
      assessment: { nature_gravity: 'Reckless driving, misdemeanor', time_elapsed: '14 months', job_relevance: 'Directly related to delivery driving' } });
    expect(a.status, JSON.stringify(a.json)).toBe(200);
    const p = await post('fcra', T.compliance, pre);
    expect(p.status, JSON.stringify(p.json)).toBe(200);
    const created = calls.find((c) => c.method === 'POST' && c.url.endsWith('/reports/rpt_m7/adverse_actions'))!;
    expect(created.url.startsWith('https://api.checkr-staging.com/v1')).toBe(true);
    expect(created.body.adverse_item_ids).toEqual(['ai_1']);
    expect((await sql('select fcra_stage, fcra_adverse_action_id, checkr_adjudication, is_online from worker_profiles where user_id = $1', [U.screened]))[0])
      .toEqual({ fcra_stage: 'pre_adverse_sent', fcra_adverse_action_id: 'aa_1', checkr_adjudication: 'pre_adverse_action', is_online: false });
    const early = await post('fcra', T.compliance, { worker_id: U.screened, action: 'final_adverse', reason_code: 'driving_record' });
    expect(early.status).toBe(409);
    expect(early.json.error.message).toMatch(/7 days/);
    await sql("update worker_profiles set fcra_pre_adverse_at = now() - interval '8 days' where user_id = $1", [U.screened]);
    const fin = await post('fcra', T.compliance, { worker_id: U.screened, action: 'final_adverse', reason_code: 'driving_record' });
    expect(fin.status, JSON.stringify(fin.json)).toBe(200);
    expect((await auditRows(U.screened)).map((r) => r.action_type)).toEqual(['worker.fcra.assess', 'worker.fcra.pre_adverse', 'worker.fcra.final_adverse']);
    // Dispatch ops has no FCRA permission.
    expect((await post('fcra', T.dispatch, { worker_id: U.screened, action: 'clear', reason_code: 'candidate_dispute' })).status).toBe(403);
  });
});

describe('dispatch command center', () => {
  it('shows live work with SLA flags and overrides a drifting geofence with an audit reason', async () => {
    const b = await get('dispatch', T.dispatch);
    expect(b.status).toBe(200);
    expect(b.json.summary).toHaveProperty('warnings');
    expect(b.json.shifts.find((s: { id: string }) => s.id === SHIFT)).toBeTruthy();
    // The worker is 30 km away (rural GPS drift): the normal geofence refuses, the override records it.
    await sql("update worker_profiles set current_location = 'SRID=4326;POINT(-75.6 39.8)' where user_id = $1", [U.driver]);
    const noNote = await post('geofence-override', T.dispatch, { shift_id: SHIFT, event: 'clock_in', reason_code: 'rural_gps_drift', note: '' });
    expect(noNote.status).toBe(400);
    const r = await post('geofence-override', T.dispatch, { shift_id: SHIFT, event: 'clock_in', reason_code: 'rural_gps_drift', note: 'Called farm, worker is in the barn' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.distance_m).toBeGreaterThan(200);
    const [t] = await sql('select geofence_override_by, geofence_override_reason from shift_timecards where shift_id = $1', [SHIFT]);
    expect(t.geofence_override_by).toBe('a0000000-0000-4000-8000-00000000000b');
    expect(t.geofence_override_reason).toMatch(/rural_gps_drift/);
    expect((await auditRows(SHIFT)).at(-1)).toMatchObject({ action_type: 'dispatch.geofence_override.clock_in', reason_code: 'rural_gps_drift' });
    // Support agents can watch but not override.
    expect((await post('order-requeue', T.support, { order_id: SHIFT, reason_code: 'driver_unresponsive' })).status).toBe(403);
  });
});

describe('disputes, payouts and finance', () => {
  it('holds and releases Connect payouts with step-up, and held rows are never transferred', async () => {
    const [row] = await sql(`insert into payout_ledger (user_id, kind, amount_cents, shift_id, provider) values ($1, 'farm_wage', 7200, $2, 'ledger') returning id`, [U.driver, SHIFT]);
    const hold = { shift_id: SHIFT, hold: true, reason_code: 'fraud_review', note: 'Hours look high' };
    expect((await post('payout-hold', T.support, hold)).json.error.code).toBe('step_up_required');
    await stepUp('support');
    expect((await post('payout-hold', T.support, hold)).status).toBe(200);
    await processPendingTransfers({ shiftId: SHIFT });
    expect((await sql('select status from payout_ledger where id = $1', [row.id]))[0].status).toBe('held');
    const f = await get('finance', T.support);
    expect(Number(f.json.totals.payouts_held_cents)).toBeGreaterThanOrEqual(7200);
    expect(f.json.w9_threshold_cents).toBe(200_000);
    expect((await post('payout-hold', T.support, { ...hold, hold: false, reason_code: 'resolved' })).status).toBe(200);
    await processPendingTransfers({ shiftId: SHIFT });
    expect((await sql('select status from payout_ledger where id = $1', [row.id]))[0].status).toBe('settled');
  });

  it('lets only super admins override a farm commission, with a reason', async () => {
    expect((await post('commission', T.support, { farm_id: FARM, rate: 0.08, reason_code: 'volume_tier' })).status).toBe(403);
    const r = await post('commission', T.admin, { farm_id: FARM, rate: 0.08, reason_code: 'volume_tier' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect((await auditRows(FARM)).at(-1)).toMatchObject({ action_type: 'finance.commission_override', previous_state: { commission_rate: 0.1 }, new_state: { commission_rate: 0.08 } });
  });

  it('records worker strikes with a reason code', async () => {
    const r = await post('strike', T.dispatch, { worker_id: U.driver, delta: 1, reason_code: 'late_pickup' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.strike_count).toBe(1);
  });
});
