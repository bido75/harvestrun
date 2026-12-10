// MASTER_SPEC slice 4: telemetry, perishability-aware batching, re-dispatch watchdog, masked chat,
// selfie gate, SOS, two-way ratings and the admin console queues.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as adminRoute from '@/app/api/admin/[view]+api';
import * as authRoute from '@/app/api/auth/[action]+api';
import * as onboardingRoute from '@/app/api/onboarding/[step]+api';
import * as ordersRoute from '@/app/api/orders+api';
import * as orderAction from '@/app/api/orders/[id]/[action]+api';
import * as uploads from '@/app/api/uploads+api';
import * as uploadById from '@/app/api/uploads/[id]+api';
import * as batchesRoute from '@/app/api/v1/batches+api';
import * as batchClaim from '@/app/api/v1/batches/[id]/claim+api';
import * as cronRoute from '@/app/api/v1/cron/watchdog+api';
import * as sosRoute from '@/app/api/v1/safety/sos+api';
import * as selfieRoute from '@/app/api/v1/selfie+api';
import * as telemetryRoute from '@/app/api/v1/telemetry+api';
import * as threadsRoute from '@/app/api/v1/threads+api';
import * as threadAction from '@/app/api/v1/threads/[id]/[action]+api';
import { pool } from '@/server/db';
import { env } from '@/server/env';
import { closeThreads, escalateShifts, prepDelayAlerts, releaseStaleDrivers } from '@/server/services/watchdog';
import { call, IDS, MANUAL, SEAL, JPEG, LEA, PASSWORD, sql, enableTwoStep, resetTwoStep } from './helpers';

const T: Record<string, string> = {};
const HOME = { lat: 39.6068, lng: -75.8333 }; // Jordan's seeded drop-off

async function login(who: string) {
  const r = await call(authRoute.POST, 'POST', '/api/auth/login', { params: { action: 'login' }, body: { email: `${who}@demo.harvestrun.app`, password: PASSWORD } });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r.json.access_token as string;
}
let seq = 0;
async function placeOrder(lines: { item_id: string; quantity: number }[], mode: 'express_delivery' | 'scheduled_batch' = 'express_delivery') {
  const r = await call(ordersRoute.POST, 'POST', '/api/orders', {
    token: T.jordan, headers: { 'idempotency-key': `s4-${Date.now()}-${seq++}` },
    body: { farm_id: IDS.leaFarms, mode, lines, address_id: IDS.jordanHome, tip_cents: 200 },
  });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json as { id: string; order_number: number; items: { id: string }[] };
}
const act = (action: string, id: string, token: string, body?: unknown) =>
  call(orderAction.POST, 'POST', `/api/orders/${id}/${action}`, { token, params: { id, action }, body: body ?? {} });
const ping = (token: string, body: unknown) => call(telemetryRoute.POST, 'POST', '/api/v1/telemetry', { token, body });
const adminAct = (view: string, body: unknown) => call(adminRoute.POST, 'POST', `/api/admin/${view}`, { token: T.admin, params: { view }, body });
const queues = async () => (await call(adminRoute.GET, 'GET', '/api/admin/queues', { token: T.admin, params: { view: 'queues' } })).json;
async function upload(token: string, kind: string) {
  const r = await call(uploads.POST, 'POST', '/api/uploads', { token, query: { kind }, raw: JPEG, headers: { 'content-type': 'image/jpeg' } });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json.id as string;
}
const notes = async (userId: string, kind: string, key: string, value: string) =>
  (await sql('select count(*)::int n from notifications where user_id = $1 and kind = $2 and data->>$3 = $4', [userId, kind, key, value]))[0].n as number;
const makeReady = async (id: string) => {
  expect((await act('start-prep', id, T.lea)).status).toBe(200);
  const r = await act('ready', id, T.lea, { ...SEAL, weights: [] });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
};
const pickUp = async (id: string) => {
  const [{ pickup_qr_token }] = await sql('select pickup_qr_token from orders where id = $1', [id]);
  const r = await act('pickup', id, T.marcus, { qr_token: pickup_qr_token, cooler_photo_upload_id: await upload(T.marcus, 'cooler_pickup'), manual_checks: MANUAL });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
};
const deliverIt = async (id: string) => {
  const r = await act('deliver', id, T.marcus, { photo_upload_id: await upload(T.marcus, 'delivery_proof') });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
};
/** Free Marcus from earlier tests' gigs so the 3-gig limit does not interfere. */
const freeMarcus = () => sql(`update orders set driver_id = null, claim_expires_at = null, claim_acknowledged_at = null
                               where driver_id = $1 and status in ('pending', 'preparing', 'substitution_pending', 'ready_for_pickup', 'in_transit')`, [IDS.marcus]);

afterAll(() => resetTwoStep());
beforeAll(async () => {
  for (const who of ['jordan', 'lea', 'marcus', 'ana', 'admin']) T[who] = await login(who);
  await enableTwoStep(T.admin);
  const pm = await call(onboardingRoute.POST, 'POST', '/api/onboarding/payment-method', { token: T.jordan, params: { step: 'payment-method' }, body: { return_path: '/customer' } });
  expect(pm.status, JSON.stringify(pm.json)).toBe(200);
  await sql('update worker_profiles set next_selfie_required = false, is_online = true, strike_count = 0 where user_id in ($1, $2)', [IDS.marcus, IDS.ana]);
  await freeMarcus();
});
afterAll(async () => { await pool().end(); });

describe('live telemetry', () => {
  it('acknowledges the claim once moving, throttles the road ETA and sends one "3 minutes away" push', async () => {
    const o = await placeOrder([{ item_id: IDS.apples, quantity: 1 }]);
    expect((await act('claim', o.id, T.marcus)).status).toBe(200);
    expect((await ping(T.ana, { ...LEA, order_id: o.id })).status).toBe(403); // not her gig

    const slow = await ping(T.marcus, { lat: 39.62, lng: -75.85, speed_mph: 2, heading: 270, order_id: o.id });
    expect(slow.status, JSON.stringify(slow.json)).toBe(200);
    expect(slow.json).toMatchObject({ acknowledged: false, eta_refreshed: true });
    expect(slow.json.eta_minutes).toBeGreaterThan(5);
    const moving = await ping(T.marcus, { lat: 39.619, lng: -75.86, speed_mph: 34, heading: 265, order_id: o.id });
    expect(moving.json).toMatchObject({ acknowledged: true, eta_refreshed: false }); // within 60 s: no new directions lookup
    const [row] = await sql('select claim_acknowledged_at, claim_expires_at from orders where id = $1', [o.id]);
    expect(row.claim_acknowledged_at).toBeTruthy();
    expect(row.claim_expires_at).toBeNull();
    const pings = await sql('select speed_mph, heading from app.driver_telemetry where order_id = $1 order by recorded_at', [o.id]);
    expect(pings).toEqual([{ speed_mph: 2, heading: 270 }, { speed_mph: 34, heading: 265 }]);

    // On the road to the customer and almost there: one push, even if pings keep coming.
    await makeReady(o.id);
    await pickUp(o.id);
    await sql('update orders set route_eta_at = null where id = $1', [o.id]);
    const near = await ping(T.marcus, { lat: HOME.lat + 0.01, lng: HOME.lng, speed_mph: 30, order_id: o.id });
    expect(near.json.eta_minutes).toBeLessThanOrEqual(3);
    await sql('update orders set route_eta_at = null where id = $1', [o.id]);
    await ping(T.marcus, { lat: HOME.lat + 0.005, lng: HOME.lng, speed_mph: 20, order_id: o.id });
    const almost = await sql("select count(*)::int n from notifications where user_id = $1 and kind = 'driver_eta' and title = 'Your driver is almost there' and data->>'order_id' = $2", [IDS.jordan, o.id]);
    expect(almost[0].n).toBe(1);
    await deliverIt(o.id);
  });
});

describe('re-dispatch watchdog', () => {
  beforeAll(freeMarcus);

  it('releases a claim that never started moving, adds a strike, boosts priority and tells the farm', async () => {
    const o = await placeOrder([{ item_id: IDS.apples, quantity: 1 }]);
    expect((await act('claim', o.id, T.marcus)).status).toBe(200);
    await sql("update orders set claim_expires_at = now() - interval '1 second' where id = $1", [o.id]);
    const r = await releaseStaleDrivers();
    expect(r.not_moving).toBeGreaterThanOrEqual(1);
    const [row] = await sql('select driver_id, dispatch_priority, redispatch_count from orders where id = $1', [o.id]);
    expect(row).toEqual({ driver_id: null, dispatch_priority: 1, redispatch_count: 1 });
    expect((await sql('select strike_count from worker_profiles where user_id = $1', [IDS.marcus]))[0].strike_count).toBe(1);
    expect(await notes(IDS.lea, 'redispatch', 'order_id', o.id)).toBe(1);
    expect((await sql("select count(*)::int n from order_events where order_id = $1 and type = 'claim_expired_redispatched'", [o.id]))[0].n).toBe(1);
  });

  it('releases a driver who has not scanned the pickup QR 15 minutes past the ETA', async () => {
    const o = await placeOrder([{ item_id: IDS.apples, quantity: 1 }]);
    await act('claim', o.id, T.marcus);
    await act('start-trip', o.id, T.marcus);
    await makeReady(o.id);
    await sql(`update orders set ready_at = now() - interval '40 minutes',
                 route_eta_at = now() - interval '30 minutes', eta_minutes = 10 where id = $1`, [o.id]);
    const r = await releaseStaleDrivers();
    expect(r.late_pickup).toBeGreaterThanOrEqual(1);
    expect((await sql('select driver_id from orders where id = $1', [o.id]))[0].driver_id).toBeNull();
    expect((await sql("select count(*)::int n from order_events where order_id = $1 and type = 'pickup_late_redispatched'", [o.id]))[0].n).toBe(1);
  });

  it('alerts the farm once when prep runs 20 minutes past its lead time', async () => {
    const o = await placeOrder([{ item_id: IDS.apples, quantity: 1 }]);
    await sql("update orders set created_at = now() - interval '36 minutes' where id = $1", [o.id]); // Lea prep lead 15 + 20 grace
    expect((await prepDelayAlerts()).prep_alerts).toBeGreaterThanOrEqual(1);
    await prepDelayAlerts();
    expect(await notes(IDS.lea, 'prep_delay', 'order_id', o.id)).toBe(1);
    expect((await sql('select prep_alerted_at from orders where id = $1', [o.id]))[0].prep_alerted_at).toBeTruthy();
  });

  it('pushes nearby approved farm-labor workers when a shift is still open 2 hours out', async () => {
    await sql(`update farm_shifts set status = 'open', worker_id = null, escalated_at = null, claim_expires_at = null,
                 start_time = now() + interval '90 minutes', end_time = now() + interval '5 hours' where id = $1`, [IDS.strawberryShift]);
    const r = await escalateShifts();
    expect(r.shifts_escalated).toBeGreaterThanOrEqual(1);
    expect(await notes(IDS.marcus, 'shift_urgent', 'shift_id', IDS.strawberryShift)).toBe(1);
    expect(await notes(IDS.ana, 'shift_urgent', 'shift_id', IDS.strawberryShift)).toBe(0); // not farm-labor approved
    await escalateShifts();
    expect(await notes(IDS.marcus, 'shift_urgent', 'shift_id', IDS.strawberryShift)).toBe(1);
  });

  it('runs from the cron endpoint only with the secret', async () => {
    env.cronSecret = 'test-cron-secret-123';
    try {
      expect((await call(cronRoute.POST, 'POST', '/api/v1/cron/watchdog', { body: {} })).status).toBe(401);
      const ok = await call(cronRoute.POST, 'POST', '/api/v1/cron/watchdog', { body: {}, headers: { authorization: 'Bearer test-cron-secret-123' } });
      expect(ok.status, JSON.stringify(ok.json)).toBe(200);
      expect(Object.keys(ok.json)).toEqual(expect.arrayContaining(['drivers', 'prep', 'shifts', 'substitutions', 'threads', 'compliance', 'batches', 'transfers']));
    } finally {
      env.cronSecret = undefined;
    }
    await sql('update worker_profiles set strike_count = 0 where user_id = $1', [IDS.marcus]);
  });
});

describe('perishability-aware batch routes', () => {
  beforeAll(freeMarcus);

  it('delivers chilled orders before hardy produce, and one driver takes the whole route', async () => {
    const hardy = await placeOrder([{ item_id: IDS.apples, quantity: 1 }], 'scheduled_batch');
    const chilled = await placeOrder([{ item_id: IDS.strawberries, quantity: 1 }], 'scheduled_batch');
    // The hardy drop is closer to the farm, so distance alone would deliver it first.
    await sql('update orders set delivery_location = st_makepoint($2, $3)::geography where id = $1', [hardy.id, LEA.lng + 0.05, LEA.lat]);
    await sql('update orders set requires_cold_chain = true where id = $1', [chilled.id]);
    const opt = await adminAct('optimize-batches', { replan: true });
    expect(opt.status, JSON.stringify(opt.json)).toBe(200);
    const [b] = await sql<{ id: string; optimized_stops: { kind: string; order_id: string }[]; needs_cooler: boolean; status: string }>(
      "select id, optimized_stops, needs_cooler, status from batch_routes where $1 = any(order_ids) and status = 'forming'", [hardy.id]);
    expect(b).toBeTruthy();
    const drops = b.optimized_stops.filter((s) => s.kind === 'dropoff').map((s) => s.order_id);
    expect(drops.indexOf(chilled.id)).toBeLessThan(drops.indexOf(hardy.id));
    expect(b.needs_cooler).toBe(true);

    // Route guarantee: never below $18/hr of route time, split across the stops, plus 100% of tips.
    const [g] = await sql(`select total_minutes, total_payout_cents, driver_base_guarantee_cents, driver_tip_cents from batch_routes where id = $1`, [b.id]);
    expect(g.driver_base_guarantee_cents).toBeGreaterThanOrEqual(Math.round((g.total_minutes / 60) * 1800));
    expect(g.total_payout_cents).toBeGreaterThanOrEqual(g.driver_base_guarantee_cents + g.driver_tip_cents);
    const shares = await sql('select batch_guarantee_share_cents as s from orders where id = any($1::uuid[])', [[hardy.id, chilled.id]]);
    expect(shares.reduce((t, r) => t + r.s, 0)).toBe(g.driver_base_guarantee_cents);

    // Orders in a route leave the single-gig board.
    expect((await act('claim', hardy.id, T.marcus)).status).toBe(409);
    const list = await call(batchesRoute.GET, 'GET', '/api/v1/batches', { token: T.ana });
    const forAna = list.json.open.find((x: { id: string }) => x.id === b.id);
    expect(forAna.blocked_reason).toMatch(/cooler/i); // Ana has no verified cooler
    expect((await call(batchClaim.POST, 'POST', `/api/v1/batches/${b.id}/claim`, { token: T.ana, params: { id: b.id } })).status).toBe(403);
    const claim = await call(batchClaim.POST, 'POST', `/api/v1/batches/${b.id}/claim`, { token: T.marcus, params: { id: b.id } });
    expect(claim.status, JSON.stringify(claim.json)).toBe(200);
    expect(claim.json.mine.map((x: { id: string }) => x.id)).toContain(b.id);
    const drivers = await sql('select driver_id from orders where id = any($1::uuid[])', [[hardy.id, chilled.id]]);
    expect(drivers.every((d) => d.driver_id === IDS.marcus)).toBe(true);

    // A route nobody starts within 10 minutes goes back to the board.
    await sql("update batch_routes set assigned_at = now() - interval '11 minutes' where id = $1", [b.id]);
    expect((await releaseStaleDrivers()).routes_released).toBe(1);
    expect((await sql('select status, driver_id from batch_routes where id = $1', [b.id]))[0]).toEqual({ status: 'forming', driver_id: null });
    await sql('update worker_profiles set strike_count = 0 where user_id = $1', [IDS.marcus]);
  });
});

describe('masked chat', () => {
  let orderId = '';
  let threadId = '';
  beforeAll(async () => {
    await freeMarcus();
    const o = await placeOrder([{ item_id: IDS.apples, quantity: 1 }]);
    orderId = o.id;
    expect((await act('claim', o.id, T.marcus)).status).toBe(200);
  });

  it('lets the customer, farm and driver talk and share photos without seeing phone numbers', async () => {
    const open = await call(threadsRoute.GET, 'GET', '/api/v1/threads', { token: T.jordan, query: { order_id: orderId } });
    expect(open.status, JSON.stringify(open.json)).toBe(200);
    threadId = open.json.id;
    expect(open.json).toMatchObject({ status: 'open', my_role: 'customer', can_call: [] }); // no Twilio voice configured
    expect((await call(threadsRoute.GET, 'GET', '/api/v1/threads', { token: T.ana, query: { order_id: orderId } })).status).toBe(403);

    const photo = await upload(T.jordan, 'chat_image');
    const sent = await call(threadAction.POST, 'POST', `/api/v1/threads/${threadId}/messages`, {
      token: T.jordan, params: { id: threadId, action: 'messages' }, body: { body: 'Gate code is on the left post', upload_id: photo },
    });
    expect(sent.status, JSON.stringify(sent.json)).toBe(200);
    const seen = await call(threadAction.GET, 'GET', `/api/v1/threads/${threadId}/messages`, { token: T.marcus, params: { id: threadId, action: 'messages' } });
    expect(seen.json.messages).toEqual([expect.objectContaining({ body: 'Gate code is on the left post', sender_role: 'customer', first_name: 'Jordan', mine: false, upload_id: photo })]);
    expect(JSON.stringify(seen.json)).not.toMatch(/\+1555|@demo\.harvestrun/);
    expect((await call(uploadById.GET, 'GET', `/api/uploads/${photo}`, { token: T.marcus, params: { id: photo } })).status).toBe(200);
    expect((await call(uploadById.GET, 'GET', `/api/uploads/${photo}`, { token: T.ana, params: { id: photo } })).status).toBe(403);
    expect(await notes(IDS.lea, 'chat_message', 'thread_id', threadId)).toBe(1);

    const callRes = await call(threadAction.POST, 'POST', `/api/v1/threads/${threadId}/call`, { token: T.jordan, params: { id: threadId, action: 'call' }, body: { to: 'driver' } });
    expect(callRes.status).toBe(503);
    expect(callRes.json.error.code).toBe('calls_unavailable');
  });

  it('closes 2 hours after delivery and becomes read-only', async () => {
    await makeReady(orderId);
    await pickUp(orderId);
    await deliverIt(orderId);
    await sql("update orders set delivered_at = now() - interval '2 hours 5 minutes' where id = $1", [orderId]);
    expect((await closeThreads()).threads_closed).toBeGreaterThanOrEqual(1);
    const late = await call(threadAction.POST, 'POST', `/api/v1/threads/${threadId}/messages`, { token: T.marcus, params: { id: threadId, action: 'messages' }, body: { body: 'hello?' } });
    expect(late.status).toBe(409);
    const read = await call(threadAction.GET, 'GET', `/api/v1/threads/${threadId}/messages`, { token: T.marcus, params: { id: threadId, action: 'messages' } });
    expect(read.json.status).toBe('closed');
  });

  it('collects two-way ratings with tags, including the customer', async () => {
    const r = await act('review', orderId, T.marcus, { target_type: 'customer', rating: 5, tags: ['easy_dropoff', 'not_a_real_tag'] });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ as: 'driver', tags: ['easy_dropoff'] });
    expect((await sql('select customer_rating, customer_rating_count from users where id = $1', [IDS.jordan]))[0]).toEqual({ customer_rating: 5, customer_rating_count: 1 });
    expect((await act('review', orderId, T.marcus, { target_type: 'worker', rating: 5 })).status).toBe(422); // cannot rate yourself
    expect((await act('review', orderId, T.jordan, { target_type: 'customer', rating: 1 })).status).toBe(422);
    expect((await act('review', orderId, T.lea, { target_type: 'worker', rating: 4, tags: ['on_time'] })).status).toBe(200);
    expect((await act('review', orderId, T.jordan, { target_type: 'farm', rating: 5, tags: ['fresh', 'well_packed'] })).status).toBe(200);
  });
});

describe('selfie gate, SOS and the admin console', () => {
  it('blocks going online until an admin approves a fresh selfie', async () => {
    await sql('update worker_profiles set next_selfie_required = true, is_online = false where user_id = $1', [IDS.ana]);
    const blocked = await call(onboardingRoute.POST, 'POST', '/api/onboarding/online', { token: T.ana, params: { step: 'online' }, body: { online: true } });
    expect(blocked.status).toBe(403);
    expect(blocked.json.error.code).toBe('selfie_required');
    const wrongKind = await upload(T.ana, 'chat_image');
    expect((await call(selfieRoute.POST, 'POST', '/api/v1/selfie', { token: T.ana, body: { upload_id: wrongKind } })).status).toBe(422);
    const up = await upload(T.ana, 'selfie');
    const s = await call(selfieRoute.POST, 'POST', '/api/v1/selfie', { token: T.ana, body: { upload_id: up } });
    expect(s.status, JSON.stringify(s.json)).toBe(200);
    expect(s.json).toMatchObject({ status: 'pending', reason: 'gig_count' });
    const q = await queues();
    const item = q.selfies.find((x: { worker_id: string }) => x.worker_id === IDS.ana);
    expect(item).toBeTruthy();
    expect((await adminAct('selfie-review', { check_id: item.id, approve: true })).status).toBe(200);
    const online = await call(onboardingRoute.POST, 'POST', '/api/onboarding/online', { token: T.ana, params: { step: 'online' }, body: { online: true } });
    expect(online.status, JSON.stringify(online.json)).toBe(200);
  });

  it('SOS shares GPS and the farm address with safety ops and the emergency contact', async () => {
    const o = await placeOrder([{ item_id: IDS.apples, quantity: 1 }]);
    await freeMarcus();
    await act('claim', o.id, T.marcus);
    expect((await call(sosRoute.POST, 'POST', '/api/v1/safety/sos', { token: T.ana, body: { lat: 39.6, lng: -76, order_id: o.id } })).status).toBe(403);
    const r = await call(sosRoute.POST, 'POST', '/api/v1/safety/sos', { token: T.marcus, body: { lat: 39.61, lng: -76.001, accuracy_m: 12, order_id: o.id, notes: 'Dog bite at the gate' } });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ emergency_number: '911', emergency_contact_notified: 'skipped', safety_ops_notified: 'in_app' }); // no Twilio in tests
    expect(r.json.shared.farm_address).toMatch(/Lea|MD/);
    expect(await notes(IDS.admin, 'safety_sos', 'incident_id', r.json.incident_id)).toBe(1);
    const q = await queues();
    const inc = q.incidents.find((i: { id: string }) => i.id === r.json.incident_id);
    expect(inc).toMatchObject({ status: 'open', kind: 'sos', reporter_name: 'Marcus Bell' });
    expect(inc.location.lat).toBeCloseTo(39.61, 4);
    expect((await adminAct('incident', { incident_id: inc.id, action: 'acknowledge' })).status).toBe(200);
    expect((await adminAct('incident', { incident_id: inc.id, action: 'resolve', note: 'Worker treated, safe' })).status).toBe(200);
    expect((await sql('select status, resolution_note from safety_incidents where id = $1', [inc.id]))[0]).toEqual({ status: 'resolved', resolution_note: 'Worker treated, safe' });
  });

  it('lists strikes and routes for moderators, and lets them reset strikes', async () => {
    await sql('update worker_profiles set strike_count = 2 where user_id = $1', [IDS.ana]);
    const q = await queues();
    expect(q.strikes.find((s: { user_id: string }) => s.user_id === IDS.ana)).toMatchObject({ strike_count: 2 });
    expect(Array.isArray(q.batches)).toBe(true);
    expect((await adminAct('strikes', { worker_id: IDS.ana, strike_count: 0, note: 'Appeal accepted' })).status).toBe(200);
    expect((await sql('select strike_count from worker_profiles where user_id = $1', [IDS.ana]))[0].strike_count).toBe(0);
    expect((await call(adminRoute.POST, 'POST', '/api/admin/strikes', { token: T.marcus, params: { view: 'strikes' }, body: { worker_id: IDS.ana, strike_count: 0 } })).status).toBe(403);
  });
});
