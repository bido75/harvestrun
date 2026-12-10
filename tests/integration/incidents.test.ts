// Compliance pass 3: the performance watchdog (90-day metrics, review flags), reports about another person
// with P1-P4 severity, immediate suspension for severe kinds, evidence snapshots and litigation holds.
// Runs on its own users, farm and orders.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as adminRoute from '@/app/api/admin/[view]+api';
import * as authRoute from '@/app/api/auth/[action]+api';
import * as reportRoute from '@/app/api/v1/safety/report+api';
import * as sosRoute from '@/app/api/v1/safety/sos+api';
import { hashPassword } from '@/server/auth';
import { asService, pool } from '@/server/db';
import { evaluateWorkerPerformance } from '@/server/services/incidents';
import { deactivationBlockers } from '@/server/services/profile';
import { userHasLitigationHold } from '@/server/services/retention';
import { evaluateWorkerTierStatus } from '@/server/services/worker-gates';
import { call, PASSWORD, sql, enableTwoStep, resetTwoStep } from './helpers';

const U = {
  customer: 'd1000000-0000-4000-8000-0000000000a1', driver: 'd1000000-0000-4000-8000-0000000000a2', farmer: 'd1000000-0000-4000-8000-0000000000a3',
  flaky: 'd1000000-0000-4000-8000-0000000000a4', other: 'd1000000-0000-4000-8000-0000000000a5', rated: 'd1000000-0000-4000-8000-0000000000a6',
};
const FARM = 'e1000000-0000-4000-8000-0000000000a1';
const ORDER = (n: number) => `e2000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
const T: Record<string, string> = {};

async function login(email: string) {
  const r = await call(authRoute.POST, 'POST', '/api/auth/login', { params: { action: 'login' }, body: { email, password: PASSWORD } });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r.json.access_token as string;
}
const report = (token: string, body: unknown) => call(reportRoute.POST, 'POST', '/api/v1/safety/report', { token, body });
const adminPost = (view: string, body: unknown) => call(adminRoute.POST, 'POST', `/api/admin/${view}`, { token: T.admin, params: { view }, body });
const adminGet = (view: string, query: Record<string, string>) => call(adminRoute.GET, 'GET', `/api/admin/${view}`, { token: T.admin, params: { view }, query });

/** A delivered order between the test customer, farm and a driver (triggers off: this is history, not a claim). */
async function deliveredOrder(n: number, driver: string) {
  await sql(`do $$ begin set local session_replication_role = replica;
    insert into orders (id, customer_id, farm_id, driver_id, status, mode, delivery_address, delivery_location, subtotal_cents, delivery_fee_cents, service_fee_cents,
                        authorized_amount_cents, distance_miles, distance_source, delivered_at)
    values ('${ORDER(n)}', '${U.customer}', '${FARM}', '${driver}', 'delivered', 'express_delivery', '9 Test Ln, Elkton, MD 21921', 'SRID=4326;POINT(-75.8 39.6)',
            2000, 500, 200, 2700, 4.2, 'estimate', now() - interval '1 day');
  end $$`);
}

afterAll(() => resetTwoStep());
beforeAll(async () => {
  const hash = await hashPassword(PASSWORD);
  const people = [[U.customer, 'inc-customer', 'Cara Customer', 'customer'], [U.driver, 'inc-driver', 'Dev Driver', 'gig_worker'], [U.farmer, 'inc-farmer', 'Fay Farmer', 'farmer'],
    [U.flaky, 'inc-flaky', 'Finn Flaky', 'gig_worker'], [U.other, 'inc-other', 'Oli Other', 'gig_worker'], [U.rated, 'inc-rated', 'Rae Rated', 'gig_worker']] as const;
  for (const [id, handle, name, role] of people) {
    await sql('insert into users (id, email, full_name, password_hash, email_verified_at) values ($1, $2, $3, $4, now())', [id, `${handle}@test.harvestrun.app`, name, hash]);
    await sql('insert into user_roles (user_id, role) values ($1, $2)', [id, role]);
    if (role === 'gig_worker') await sql("insert into worker_profiles (user_id, vehicle_type, background_status) values ($1, 'suv', 'clear')", [id]);
  }
  await sql(`insert into farms (id, owner_id, name, location, address, fsma_attested_at, wps_attested_at, onboarding_status, state_code)
             values ($1, $2, 'Incident Test Farm', 'SRID=4326;POINT(-75.9 39.7)', '1 Farm Rd, Elkton, MD 21921', now(), now(), 'approved', 'MD')`, [FARM, U.farmer]);
  for (let n = 1; n <= 6; n++) await deliveredOrder(n, n === 1 ? U.driver : U.rated);
  T.admin = await login('admin@demo.harvestrun.app');
  await enableTwoStep(T.admin);
  T.customer = await login('inc-customer@test.harvestrun.app');
  T.driver = await login('inc-driver@test.harvestrun.app');
  T.farmer = await login('inc-farmer@test.harvestrun.app');
  T.other = await login('inc-other@test.harvestrun.app');
  expect((await adminPost('step-up', { password: PASSWORD })).status).toBe(200);
});

afterAll(async () => {
  await sql('update compliance_settings set auto_suspend_severe_reports = true');
  await pool().end().catch(() => {});
});

describe('performance watchdog', () => {
  it('records 90-day metrics and flags an average below 4.0 once there are 5 ratings', async () => {
    for (let n = 2; n <= 6; n++) {
      await sql("insert into reviews (order_id, author_id, target_type, target_id, rating) values ($1, $2, 'worker', $3, $4)", [ORDER(n), U.customer, U.rated, n === 6 ? 4 : 3]);
    }
    const m = await evaluateWorkerPerformance(U.rated);
    expect(m).toMatchObject({ completion_rate: 1, customer_rating_avg: 3.2, rating_count: 5, flag: 'raised', flag_reason: 'Average rating 3.20 is below 4.0' });
    const [w] = await sql('select review_flag_source, review_flag_reason, customer_rating_avg, completion_rate from worker_profiles where user_id = $1', [U.rated]);
    expect(w).toMatchObject({ review_flag_source: 'performance', customer_rating_avg: 3.2, completion_rate: 1 });
    const [note] = await sql("select title from notifications where user_id = $1 and title = 'Your profile is under review'", [U.rated]);
    expect(note).toBeTruthy();
  });

  it('flags more than 2 no-shows in 90 days, logged when a shift claim lapses', async () => {
    await sql(`insert into farm_shifts (farm_id, title, task_type, pay_type, rate_cents, estimated_hours, wps_confirmed, water_shade_confirmed, start_time, end_time, worker_id, status, claim_expires_at)
               values ($1, 'Lapsed claim', 'harvest', 'hourly', 1800, 4, true, true, now() - interval '1 hour', now() + interval '3 hours', $2, 'claimed', now() - interval '5 minutes')`, [FARM, U.flaky]);
    await sql('select app.release_stale_claims()');
    const [ev] = await sql("select kind, note from worker_reliability_events where worker_id = $1", [U.flaky]);
    expect(ev).toMatchObject({ kind: 'no_show', note: 'shift claim lapsed without a clock-in' });
    expect((await evaluateWorkerPerformance(U.flaky))?.flag).toBeNull();
    await sql("insert into worker_reliability_events (worker_id, kind) values ($1, 'no_show'), ($1, 'no_show')", [U.flaky]);
    const m = await evaluateWorkerPerformance(U.flaky);
    expect(m).toMatchObject({ no_show_count_90d: 3, flag: 'raised', flag_reason: '3 no-shows in the last 90 days' });
  });

  it('a flag costs Trusted Worker standing; an admin clears it with a reason', async () => {
    await sql('update worker_profiles set review_flagged_at = now() where user_id = $1', [U.rated]);
    const t = await evaluateWorkerTierStatus(U.rated);
    expect(t?.tier3.missing).toContain('Clean standing (no open review, suspension or 3+ strikes)');
    expect((await adminPost('review-flag-clear', { worker_id: U.rated })).status).toBe(400);
    const ok = await adminPost('review-flag-clear', { worker_id: U.rated, reason_code: 'reviewed_ok', note: 'Ratings came from one disputed week' });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect((await sql('select review_flagged_at from worker_profiles where user_id = $1', [U.rated]))[0].review_flagged_at).toBeNull();
    expect((await adminPost('review-flag-clear', { worker_id: U.rated, reason_code: 'reviewed_ok' })).status).toBe(409);
  });

  it('keeps review flags out of reach of the worker', async () => {
    await expect(sql(`do $$ begin perform set_config('app.user_id', '${U.flaky}', true); set local role harvestrun_api;
                       update worker_profiles set review_flagged_at = null where user_id = '${U.flaky}'; end $$`)).rejects.toThrow(/Only HarvestRun compliance/);
  });
});

describe('reports, severity and immediate suspension', () => {
  let theftId = '';

  it('only people on the order can report, and only about someone else on it', async () => {
    expect((await report(T.other, { kind: 'theft', subject: 'driver', order_id: ORDER(1), notes: 'I was not on this order at all' })).status).toBe(403);
    expect((await report(T.customer, { kind: 'theft', subject: 'customer', order_id: ORDER(1), notes: 'Reporting myself by mistake' })).status).toBe(422);
    expect((await report(T.customer, { kind: 'sos', subject: 'driver', order_id: ORDER(1), notes: 'Emergencies use the SOS button' })).status).toBe(400);
  });

  it('a theft report is P2 (1 hour), pauses the driver at once, flags them and snapshots the evidence on hold', async () => {
    const r = await report(T.customer, { kind: 'theft', subject: 'driver', order_id: ORDER(1), notes: 'Two boxes were missing and the seal was cut' });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    theftId = r.json.incident_id;
    expect(r.json.severity).toBe('P2');
    const [i] = await sql('select subject_user_id, subject_suspended, litigation_hold, response_due_at - created_at as window from safety_incidents where id = $1', [theftId]);
    expect(i).toMatchObject({ subject_user_id: U.driver, subject_suspended: true, litigation_hold: true });
    expect(i.window.hours).toBe(1);

    const [u] = await sql('select is_suspended, suspension_reason from users where id = $1', [U.driver]);
    expect(u).toMatchObject({ is_suspended: true, suspension_reason: 'Pending review of a theft report' });
    expect((await sql('select count(*)::int as n from sessions where user_id = $1 and revoked_at is null', [U.driver]))[0].n).toBe(0);
    expect((await sql('select review_flag_source from worker_profiles where user_id = $1', [U.driver]))[0].review_flag_source).toBe('incident');

    const parts = await sql(`select part, payload, sha256, sha256 = encode(sha256(convert_to(payload::text, 'UTF8')), 'hex') as hash_ok
                               from incident_evidence_snapshots where incident_id = $1 order by part`, [theftId]);
    expect(parts.every((p) => p.hash_ok)).toBe(true);
    expect(parts.map((p) => p.part)).toEqual(['gps', 'messages', 'order', 'photos', 'shift', 'verification']);
    const order = parts.find((p) => p.part === 'order');
    expect(order.payload.order.id).toBe(ORDER(1));
    expect(parts.find((p) => p.part === 'verification').payload.accounts.map((a: { id: string }) => a.id).sort()).toEqual([U.customer, U.driver].sort());

    const [ret] = await sql("select retention_class, litigation_hold from data_retention_records where entity_type = 'incident' and entity_id = $1", [theftId]);
    expect(ret).toMatchObject({ retention_class: '10_years_plus', litigation_hold: true });
  });

  it('evidence is append-only', async () => {
    await expect(sql('update incident_evidence_snapshots set payload = $2 where incident_id = $1', [theftId, '{}'])).rejects.toThrow(/append-only/);
    await expect(sql('delete from incident_evidence_snapshots where incident_id = $1', [theftId])).rejects.toThrow(/append-only/);
  });

  it('a hold blocks account deletion for both people until compliance releases it', async () => {
    expect(await asService((c) => userHasLitigationHold(c, U.driver))).toBe(true);
    expect((await asService((c) => deactivationBlockers(c, U.customer))).join(' ')).toMatch(/safety or legal review/);
    expect((await adminPost('incident-hold', { incident_id: theftId, hold: false })).status).toBe(400);
    const off = await adminPost('incident-hold', { incident_id: theftId, hold: false, reason_code: 'no_claim_expected', note: 'Refunded; customer confirmed no claim' });
    expect(off.status, JSON.stringify(off.json)).toBe(200);
    expect(await asService((c) => userHasLitigationHold(c, U.driver))).toBe(false);
    const [ret] = await sql("select litigation_hold from data_retention_records where entity_type = 'incident' and entity_id = $1", [theftId]);
    expect(ret.litigation_hold).toBe(false);
  });

  it('admins re-grade severity (deadline moves) and reinstate the account', async () => {
    const r = await adminPost('incident-severity', { incident_id: theftId, severity: 'P1', reason_code: 'escalated' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const [i] = await sql('select severity, response_due_at = created_at as immediate from safety_incidents where id = $1', [theftId]);
    expect(i).toMatchObject({ severity: 'P1', immediate: true });
    const d = await adminGet('incident-detail', { id: theftId });
    expect(d.json.incident).toMatchObject({ severity: 'P1', subject_name: 'Dev Driver', subject_is_suspended: true });
    expect(d.json.evidence).toHaveLength(6);
    expect((await adminPost('incident-snapshot', { incident_id: theftId })).status).toBe(200);
    expect((await sql('select count(*)::int as n from incident_evidence_snapshots where incident_id = $1', [theftId]))[0].n).toBe(12);
    expect((await adminPost('suspend', { user_id: U.driver, suspended: false })).status).toBe(200);
    expect((await sql('select is_suspended, suspended_at from users where id = $1', [U.driver]))[0]).toMatchObject({ is_suspended: false, suspended_at: null });
  });

  it('property damage is P3 and flags without suspending; the policy switch turns auto-suspension off', async () => {
    const dmg = await report(T.farmer, { kind: 'property_damage', subject: 'driver', order_id: ORDER(1), notes: 'Backed into the farm gate while loading' });
    expect(dmg.status).toBe(201);
    expect(dmg.json.severity).toBe('P3');
    expect((await sql('select is_suspended from users where id = $1', [U.driver]))[0].is_suspended).toBe(false);

    expect((await adminPost('auto-suspend-policy', { on: false, reason_code: 'policy_change' })).status).toBe(200);
    expect((await adminGet('legal', {})).json.auto_suspend_severe_reports).toBe(false);
    const threat = await report(T.customer, { kind: 'threat_violence', subject: 'driver', order_id: ORDER(1), notes: 'Driver shouted threats at the door' });
    expect(threat.status).toBe(201);
    expect(threat.json.severity).toBe('P1');
    expect((await sql('select is_suspended from users where id = $1', [U.driver]))[0].is_suspended).toBe(false);
    expect((await adminPost('auto-suspend-policy', { on: true, reason_code: 'policy_change' })).status).toBe(200);
  });

  it('the dispatch board lists open incidents by severity with the subject and hold', async () => {
    const b = await call(adminRoute.GET, 'GET', '/api/admin/dispatch', { token: T.admin, params: { view: 'dispatch' } });
    const mine = b.json.incidents.filter((i: { subject_name: string | null }) => i.subject_name === 'Dev Driver');
    expect(mine.map((i: { severity: string }) => i.severity)).toEqual(['P1', 'P1', 'P3']);
    expect(mine[0]).toHaveProperty('litigation_hold');
  });

  it('an SOS is P1, snapshotted and held like any other incident', async () => {
    const r = await call(sosRoute.POST, 'POST', '/api/v1/safety/sos', { token: T.farmer, body: { lat: 39.7, lng: -75.9, order_id: ORDER(1), notes: 'Loader tipped' } });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const [i] = await sql('select severity, litigation_hold, (select count(*)::int from incident_evidence_snapshots e where e.incident_id = s.id) as parts from safety_incidents s where id = $1', [r.json.incident_id]);
    expect(i).toMatchObject({ severity: 'P1', litigation_hold: true, parts: 6 });
  });
});
