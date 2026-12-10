import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as health from '@/app/api/health+api';
import * as authRoute from '@/app/api/auth/[action]+api';
import * as meRoute from '@/app/api/me+api';
import * as onboarding from '@/app/api/onboarding/[step]+api';
import * as farms from '@/app/api/farms+api';
import * as orders from '@/app/api/orders+api';
import * as order from '@/app/api/orders/[id]+api';
import * as orderAction from '@/app/api/orders/[id]/[action]+api';
import * as farmOrders from '@/app/api/farm/orders+api';
import * as feed from '@/app/api/worker/feed+api';
import * as uploads from '@/app/api/uploads+api';
import * as wallet from '@/app/api/wallet+api';
import * as adminRoute from '@/app/api/admin/[view]+api';
import * as farmShifts from '@/app/api/farms/[id]/shifts+api';
import * as shiftAction from '@/app/api/shifts/[id]/[action]+api';
import * as webhook from '@/app/api/webhooks/stripe+api';
import { orderSplit } from '@/domain/pricing';
import { pool } from '@/server/db';
import { call, IDS, MANUAL, SEAL, JPEG, LEA, PASSWORD, SHEPHERD, sleep, sql, enableTwoStep, resetTwoStep } from './helpers';

const T: Record<string, string> = {};
async function login(who: string) {
  const r = await call(authRoute.POST, 'POST', '/api/auth/login', { params: { action: 'login' }, body: { email: `${who}@demo.harvestrun.app`, password: PASSWORD } });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r.json as { access_token: string; refresh_token: string };
}
async function upload(token: string, kind: string) {
  const r = await call(uploads.POST, 'POST', '/api/uploads', { token, query: { kind }, raw: JPEG, headers: { 'content-type': 'image/jpeg' } });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json.id as string;
}
let n = 0;
async function placeGoatOrder(token = T.jordan, qty = 1) {
  const r = await call(orders.POST, 'POST', '/api/orders', {
    token, headers: { 'idempotency-key': `test-${Date.now()}-${n++}` },
    body: { farm_id: IDS.shepherd, mode: 'express_delivery', lines: [{ item_id: IDS.goat, quantity: qty }], address_id: IDS.jordanHome, tip_cents: 500 },
  });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json;
}
const act = (action: string, id: string, token: string, body?: unknown, headers?: Record<string, string>) =>
  call(orderAction.POST, 'POST', `/api/orders/${id}/${action}`, { token, params: { id, action }, body: body ?? {}, headers });

afterAll(() => resetTwoStep());
beforeAll(async () => {
  for (const who of ['jordan', 'sam', 'lea', 'marcus', 'ana', 'admin']) T[who] = (await login(who)).access_token;
  await enableTwoStep(T.admin);
  // Customer payment method (ledger mode marks the account as having one).
  const pm = await call(onboarding.POST, 'POST', '/api/onboarding/payment-method', { token: T.jordan, params: { step: 'payment-method' }, body: { return_path: '/customer' } });
  expect(pm.status, JSON.stringify(pm.json)).toBe(200);
});
afterAll(async () => { await pool().end(); });

describe('health', () => {
  it('reports db + provider modes', async () => {
    const r = await call(health.GET, 'GET', '/api/health');
    expect(r.status).toBe(200);
    expect(r.json.db.ok).toBe(true);
    expect(r.json.providers.payments).toBe('ledger');
  });
});

describe('auth', () => {
  it('rejects a wrong password with a structured error', async () => {
    const r = await call(authRoute.POST, 'POST', '/api/auth/login', { params: { action: 'login' }, body: { email: 'jordan@demo.harvestrun.app', password: 'nope-nope-1' } });
    expect(r.status).toBe(401);
    expect(r.json.error.code).toBe('unauthorized');
    expect(r.json.error.request_id).toBeTruthy();
  });

  it('signs up, verifies email with a code, rotates refresh tokens and revokes on reuse', async () => {
    const email = `new${Date.now()}@example.com`;
    const asAdmin = await call(authRoute.POST, 'POST', '/api/auth/signup', { params: { action: 'signup' }, body: { email, password: 'longpassword123', full_name: 'New Person', roles: ['customer', 'admin'] } });
    expect(asAdmin.status).toBe(400); // admin is never self-serve
    const weak = await call(authRoute.POST, 'POST', '/api/auth/signup', { params: { action: 'signup' }, body: { email, password: 'short', full_name: 'New Person', roles: ['customer'] } });
    expect(weak.status).toBe(422);
    const s = await call(authRoute.POST, 'POST', '/api/auth/signup', { params: { action: 'signup' }, body: { email, password: 'longpassword123', full_name: 'New Person', roles: ['customer'] } });
    expect(s.status, JSON.stringify(s.json)).toBe(201);
    const me = await call(meRoute.GET, 'GET', '/api/me', { token: s.json.access_token });
    expect(me.json.roles).toEqual(['customer']);
    const v = await call(authRoute.POST, 'POST', '/api/auth/verify-code', { params: { action: 'verify-code' }, body: { email, code: s.json.dev_code, purpose: 'verify_email' } });
    expect(v.status).toBe(200);

    const r1 = await call(authRoute.POST, 'POST', '/api/auth/refresh', { params: { action: 'refresh' }, body: { refresh_token: s.json.refresh_token } });
    expect(r1.status).toBe(200);
    const reuse = await call(authRoute.POST, 'POST', '/api/auth/refresh', { params: { action: 'refresh' }, body: { refresh_token: s.json.refresh_token } });
    expect(reuse.status).toBe(401);
    // Reuse revoked the whole session, so the rotated token is dead too.
    const after = await call(authRoute.POST, 'POST', '/api/auth/refresh', { params: { action: 'refresh' }, body: { refresh_token: r1.json.refresh_token } });
    expect(after.status).toBe(401);
  });

  it('password reset via emailed code revokes old sessions', async () => {
    const tokens = await login('lea');
    const rc = await call(authRoute.POST, 'POST', '/api/auth/request-code', { params: { action: 'request-code' }, body: { email: 'lea@demo.harvestrun.app', purpose: 'reset_password' } });
    const rs = await call(authRoute.POST, 'POST', '/api/auth/reset-password', { params: { action: 'reset-password' }, body: { email: 'lea@demo.harvestrun.app', code: rc.json.dev_code, password: PASSWORD } });
    expect(rs.status).toBe(200);
    const me = await call(meRoute.GET, 'GET', '/api/me', { token: tokens.access_token });
    expect(me.status).toBe(401);
    T.lea = (await login('lea')).access_token;
  });

  it('locks a code after 5 wrong guesses', async () => {
    const rc = await call(authRoute.POST, 'POST', '/api/auth/request-code', { params: { action: 'request-code' }, body: { email: 'ana@demo.harvestrun.app', purpose: 'login' } });
    const wrong = rc.json.dev_code === '000000' ? '000001' : '000000';
    for (let i = 0; i < 5; i++) {
      expect((await call(authRoute.POST, 'POST', '/api/auth/verify-code', { params: { action: 'verify-code' }, body: { email: 'ana@demo.harvestrun.app', code: wrong, purpose: 'login' } })).status).toBe(401);
    }
    const right = await call(authRoute.POST, 'POST', '/api/auth/verify-code', { params: { action: 'verify-code' }, body: { email: 'ana@demo.harvestrun.app', code: rc.json.dev_code, purpose: 'login' } });
    expect(right.status).toBe(401);
  });

  it('does not reveal whether an email exists', async () => {
    const r = await call(authRoute.POST, 'POST', '/api/auth/request-code', { params: { action: 'request-code' }, body: { email: 'nobody@example.com', purpose: 'login' } });
    expect(r.status).toBe(200);
    expect(r.json.sent).toBe(true);
  });

  it('rate-limits repeated sign-in attempts from one IP', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      statuses.push((await call(authRoute.POST, 'POST', '/api/auth/login', { params: { action: 'login' }, headers: { 'x-forwarded-for': '203.0.113.7' }, body: { email: 'jordan@demo.harvestrun.app', password: 'wrong-pass-1' } })).status);
    }
    expect(statuses).toContain(429);
  });

  it('blocks cross-origin mutations', async () => {
    const r = await call(authRoute.POST, 'POST', '/api/auth/login', { params: { action: 'login' }, headers: { origin: 'https://evil.example' }, body: { email: 'jordan@demo.harvestrun.app', password: PASSWORD } });
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe('bad_origin');
  });
});

describe('RBAC and RLS', () => {
  it('requires sign-in', async () => {
    expect((await call(farms.GET, 'GET', '/api/farms', { query: { lat: 39.6, lng: -75.8 } })).status).toBe(401);
  });
  it('enforces roles per route', async () => {
    expect((await call(farmOrders.GET, 'GET', '/api/farm/orders', { token: T.jordan })).status).toBe(403);
    expect((await call(adminRoute.GET, 'GET', '/api/admin/queues', { token: T.marcus, params: { view: 'queues' } })).status).toBe(403);
    expect((await call(adminRoute.GET, 'GET', '/api/admin/queues', { token: T.admin, params: { view: 'queues' } })).status).toBe(200);
  });
  it('hides other people\'s orders at the database layer', async () => {
    const seeded = 'd0000000-0000-4000-8000-000000000001';
    expect((await call(order.GET, 'GET', `/api/orders/${seeded}`, { token: T.ana, params: { id: seeded } })).status).toBe(404);
    const mine = await call(order.GET, 'GET', `/api/orders/${seeded}`, { token: T.jordan, params: { id: seeded } });
    expect(mine.status).toBe(200);
    expect(mine.json.pickup_qr_token).toBeUndefined(); // only the farm sees the pickup secret
  });
});

describe('discovery (PostGIS)', () => {
  it('finds farms within radius, filtered by category', async () => {
    const all = await call(farms.GET, 'GET', '/api/farms', { token: T.jordan, query: { lat: 39.6068, lng: -75.8333, radius_miles: 25 } });
    expect(all.json.map((f: any) => f.name)).toEqual(['Lea Farms', 'Shepherd Farms']);
    const meat = await call(farms.GET, 'GET', '/api/farms', { token: T.jordan, query: { lat: 39.6068, lng: -75.8333, radius_miles: 25, category: 'meat' } });
    expect(meat.json.map((f: any) => f.name)).toEqual(['Shepherd Farms']);
    const near = await call(farms.GET, 'GET', '/api/farms', { token: T.jordan, query: { lat: 39.6068, lng: -75.8333, radius_miles: 5 } });
    expect(near.json).toEqual([]);
  });
});

describe('checkout → weigh → dispatch → pickup → delivery → payouts', () => {
  let o: any;

  it('requires an Idempotency-Key and replays the same order for the same key', async () => {
    const body = { farm_id: IDS.shepherd, mode: 'express_delivery', lines: [{ item_id: IDS.goat, quantity: 1 }], address_id: IDS.jordanHome, tip_cents: 500 };
    expect((await call(orders.POST, 'POST', '/api/orders', { token: T.jordan, body })).status).toBe(400);
    const a = await call(orders.POST, 'POST', '/api/orders', { token: T.jordan, body, headers: { 'idempotency-key': 'same-key-1' } });
    const b = await call(orders.POST, 'POST', '/api/orders', { token: T.jordan, body, headers: { 'idempotency-key': 'same-key-1' } });
    expect(a.status).toBe(201);
    expect(b.json.id).toBe(a.json.id);
    o = a.json;
    // 5 lb est × $17 = $85; hold = total + 15% of the variable lines (+ its service fee)
    expect(o.subtotal_cents).toBe(8500);
    expect(o.authorized_amount_cents).toBe(o.subtotal_cents + o.delivery_fee_cents + o.service_fee_cents + o.tip_cents + 1275 + 77);
    expect(o.payment.status).toBe('requires_capture');
  });

  it('decrements stock in the same transaction', async () => {
    const [row] = await sql('select stock_quantity from inventory_items where id = $1', [IDS.goat]);
    expect(row.stock_quantity).toBeLessThan(12);
  });

  it('gates claims on capability (cold chain needs a verified cooler)', async () => {
    const f = await call(feed.GET, 'GET', '/api/worker/feed', { token: T.ana, query: SHEPHERD });
    const gig = f.json.available.find((g: any) => g.id === o.id);
    expect(gig.blocked_reason).toMatch(/cooler/);
    const c = await act('claim', o.id, T.ana);
    expect(c.status).toBe(422);
  });

  it('refuses a final weight that exceeds the hold, then captures the real weight and issues a QR', async () => {
    expect((await act('start-prep', o.id, T.sam)).status).toBe(200);
    const line = o.items[0];
    const tooHeavy = await act('ready', o.id, T.sam, { ...SEAL, weights: [{ order_item_id: line.id, final_weight_lbs: 6.5 }] });
    expect(tooHeavy.status).toBe(422);
    // The farm seals and logs: package count is required, and a cold-chain order can't go out above 40°F.
    expect((await act('ready', o.id, T.sam, { weights: [{ order_item_id: line.id, final_weight_lbs: 5.4 }] })).status).toBe(422);
    const warm = await act('ready', o.id, T.sam, { ...SEAL, farmer_verified_temp_f: 44, weights: [{ order_item_id: line.id, final_weight_lbs: 5.4 }] });
    expect(warm.status).toBe(422);
    expect(warm.json.error.message).toMatch(/40°F/);
    const ok = await act('ready', o.id, T.sam, { ...SEAL, weights: [{ order_item_id: line.id, final_weight_lbs: 5.4 }] });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    const sub = Math.round(1700 * 5.4);
    expect(ok.json.order.subtotal_cents).toBe(sub);
    expect(ok.json.captured_cents).toBe(sub + o.delivery_fee_cents + Math.round(sub * 0.06) + 500);
    expect(ok.json.captured_cents).toBeLessThanOrEqual(o.authorized_amount_cents);
    expect(ok.json.order.pickup_qr_token).toMatch(/^hr1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    expect(ok.json.order.package_count).toBe(1);
    expect(ok.json.order.farmer_verified_temp_f).toBe(36);
    o = ok.json.order;
  });

  it('lets exactly one of two racing workers claim', async () => {
    // Give Ana a verified cooler and an SUV so both are eligible.
    await sql("update worker_profiles set has_insulated_cooler = true, cooler_status = 'approved', vehicle_type = 'suv' where user_id = $1", [IDS.ana]);
    const [a, b] = await Promise.all([act('claim', o.id, T.marcus), act('claim', o.id, T.ana)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const winner = a.status === 200 ? 'marcus' : 'ana';
    if (winner === 'ana') {
      expect((await act('release', o.id, T.ana, { reason: 'test: hand to Marcus' })).status).toBe(200);
      expect((await act('claim', o.id, T.marcus)).status).toBe(200);
    }
    await sql("update worker_profiles set has_insulated_cooler = false, cooler_status = 'none', vehicle_type = 'sedan' where user_id = $1", [IDS.ana]);
  });

  it('re-dispatches a claim whose lease expired', async () => {
    await sql("update orders set claim_expires_at = now() - interval '1 minute' where id = $1", [o.id]);
    await call(feed.GET, 'GET', '/api/worker/feed', { token: T.marcus });
    const [row] = await sql('select driver_id from orders where id = $1', [o.id]);
    expect(row.driver_id).toBeNull();
    expect((await act('claim', o.id, T.marcus)).status).toBe(200);
    expect((await act('start-trip', o.id, T.marcus)).status).toBe(200);
  });

  it('zero-touch pickup: signed QR, one photo, and a cross-check before transit', async () => {
    const [{ pickup_qr_token: qr }] = await sql('select pickup_qr_token from orders where id = $1', [o.id]);
    expect(qr).toMatch(/^hr1\./);
    expect((await act('pickup', o.id, T.marcus, { qr_token: 'x'.repeat(32) })).status).toBe(422);
    expect((await act('pickup', o.id, T.marcus, { qr_token: qr })).status).toBe(422); // no photo
    const photo = await upload(T.marcus, 'cooler_pickup');
    const unchecked = await act('pickup', o.id, T.marcus, { qr_token: qr, cooler_photo_upload_id: photo });
    expect(unchecked.status).toBe(422); // no AI match and no manual cross-check
    expect(unchecked.json.error.message).toMatch(/cross-check/);
    const ok = await act('pickup', o.id, T.marcus, { qr_token: qr, cooler_photo_upload_id: photo, manual_checks: MANUAL });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.status).toBe('in_transit');
    expect(ok.json.pickup_temperature_f).toBe(36); // the farm's sealed reading, not a courier entry
    expect(ok.json.pickup_crosscheck).toBe('manual');
  });

  it('requires a drop-off photo, then books the exact split and settles payouts', async () => {
    expect((await act('deliver', o.id, T.marcus, {})).status).toBe(400);
    const photo = await upload(T.marcus, 'delivery_proof');
    const d = await act('deliver', o.id, T.marcus, { photo_upload_id: photo });
    expect(d.status, JSON.stringify(d.json)).toBe(200);
    expect(d.json.status).toBe('delivered');

    const rows = await sql('select user_id, kind, amount_cents, status from payout_ledger where order_id = $1', [o.id]);
    const by = (k: string) => rows.find((r: any) => r.kind === k)?.amount_cents ?? 0;
    const s = orderSplit({ subtotal_cents: d.json.subtotal_cents, delivery_fee_cents: d.json.delivery_fee_cents, service_fee_cents: d.json.service_fee_cents, tip_cents: 500, commission_rate: 0.1 });
    expect(by('farmer_payout')).toBe(s.farmer_payout_cents);
    expect(by('delivery_fee') + by('tip')).toBe(s.worker_payout_cents);
    expect(by('platform_commission') + by('platform_service_fee')).toBe(s.platform_revenue_cents);
    expect(by('farmer_payout') + by('delivery_fee') + by('tip') + by('platform_commission') + by('platform_service_fee')).toBe(d.json.captured_amount_cents);
    expect(by('stripe_fee')).toBe(-(Math.round(d.json.captured_amount_cents * 0.029) + 30));

    await sleep(300); // transfers run after the response
    const w = await call(wallet.GET, 'GET', '/api/wallet', { token: T.marcus });
    expect(w.json.settled).toBeGreaterThanOrEqual(s.worker_payout_cents);
  });

  it('lets the customer rate and dispute, and an admin refund part of it', async () => {
    expect((await act('review', o.id, T.jordan, { target_type: 'worker', rating: 5 })).status).toBe(200);
    const dp = await act('dispute', o.id, T.jordan, { category: 'weight_discrepancy', description: 'Lighter than the label', requested_refund_cents: 500 });
    expect(dp.status, JSON.stringify(dp.json)).toBe(200);
    const res = await call(adminRoute.POST, 'POST', '/api/admin/dispute-resolve', { token: T.admin, params: { view: 'dispute-resolve' },
      body: { dispute_id: dp.json.id, outcome: 'resolved_refund', refund_cents: 500, note: 'Partial refund for weight' } });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const [row] = await sql('select status, refunded_amount_cents from orders where id = $1', [o.id]);
    expect(row).toEqual({ status: 'delivered', refunded_amount_cents: 500 });
  });
});

describe('cancellation', () => {
  it('customer cancel before prep voids the hold and restocks', async () => {
    const [{ stock_quantity: before }] = await sql('select stock_quantity from inventory_items where id = $1', [IDS.goat]);
    const o = await placeGoatOrder(T.jordan, 2);
    const c = await act('cancel', o.id, T.jordan, { reason: 'changed my mind' });
    expect(c.status, JSON.stringify(c.json)).toBe(200);
    expect(c.json.status).toBe('cancelled');
    expect(c.json.payment.status).toBe('canceled');
    const [{ stock_quantity: after }] = await sql('select stock_quantity from inventory_items where id = $1', [IDS.goat]);
    expect(after).toBe(before);
  });
  it('customer cannot cancel once the farm is preparing', async () => {
    const o = await placeGoatOrder();
    await act('start-prep', o.id, T.sam);
    expect((await act('cancel', o.id, T.jordan, { reason: 'too late?' })).status).toBe(409);
    expect((await act('cancel', o.id, T.sam, { reason: 'out of stock' })).status).toBe(200);
  });
});

describe('farm shifts: 200 m geofence and timecard approval', () => {
  const sid = IDS.strawberryShift;
  const shift = (action: string, token: string, body?: unknown) => call(shiftAction.POST, 'POST', `/api/shifts/${sid}/${action}`, { token, params: { id: sid, action }, body: body ?? {} });

  it('posting requires WPS + water/shade confirmation', async () => {
    const start = new Date(Date.now() + 3600_000).toISOString(), end = new Date(Date.now() + 4 * 3600_000).toISOString();
    const base = { title: 'Packing', task_type: 'packing', pay_type: 'hourly', rate_cents: 1600, estimated_hours: 3, start_time: start, end_time: end };
    const bad = await call(farmShifts.POST, 'POST', `/api/farms/${IDS.leaFarms}/shifts`, { token: T.lea, params: { id: IDS.leaFarms }, body: { ...base, wps_confirmed: true, water_shade_confirmed: false } });
    expect(bad.status).toBe(422);
    const ok = await call(farmShifts.POST, 'POST', `/api/farms/${IDS.leaFarms}/shifts`, { token: T.lea, params: { id: IDS.leaFarms }, body: { ...base, wps_confirmed: true, water_shade_confirmed: true } });
    expect(ok.status, JSON.stringify(ok.json)).toBe(201);
    // Not the owner:
    expect((await call(farmShifts.POST, 'POST', `/api/farms/${IDS.leaFarms}/shifts`, { token: T.sam, params: { id: IDS.leaFarms }, body: { ...base, wps_confirmed: true, water_shade_confirmed: true } })).status).toBe(403);
  });

  it('only Farm Labor approved workers can claim', async () => {
    expect((await shift('claim', T.ana)).status).toBe(422);
    expect((await shift('claim', T.marcus)).status).toBe(200);
  });

  it('rejects clock-in 1 km away and poor GPS, accepts at the farm', async () => {
    await sql("update farm_shifts set start_time = now() + interval '5 minutes' where id = $1", [sid]);
    const far = await shift('clock-in', T.marcus, { lat: LEA.lat + 0.009, lng: LEA.lng, accuracy_m: 10 });
    expect(far.status).toBe(422);
    expect(far.json.error.message).toMatch(/200 m/);
    expect((await shift('clock-in', T.marcus, { ...LEA, accuracy_m: 300 })).status).toBe(422);
    const ok = await shift('clock-in', T.marcus, { lat: LEA.lat + 0.0005, lng: LEA.lng, accuracy_m: 8 });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.clock_in_distance_m).toBeLessThan(200);
  });

  it('rejects clock-out outside the fence, then approves with a required adjustment note', async () => {
    expect((await shift('clock-out', T.marcus, { lat: LEA.lat, lng: LEA.lng + 0.01, accuracy_m: 5 })).status).toBe(422);
    expect((await shift('clock-out', T.marcus, { ...LEA, accuracy_m: 5 })).status).toBe(200);
    expect((await shift('approve', T.lea, { hours: 4 })).status).toBe(422); // adjusted without a note
    const ok = await shift('approve', T.lea, { hours: 4, note: 'Worked through break; confirmed on site' });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json).toEqual({ worker_payout_cents: 7200, platform_fee_cents: 1080, total_billed_to_farm_cents: 8280 });
    const rows = await sql("select kind, amount_cents from payout_ledger where shift_id = $1 and user_id is not null", [sid]);
    expect(rows).toEqual([{ kind: 'farm_wage', amount_cents: 7200 }]);
  });
});

describe('stripe webhook', () => {
  it('refuses unsigned events', async () => {
    const r = await call(webhook.POST, 'POST', '/api/webhooks/stripe', { raw: '{}' });
    expect([400, 503]).toContain(r.status);
  });
});
