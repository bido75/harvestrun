// MASTER_SPEC slice 5: offline dead-zone queue for clock-ins/outs and delivery photos (geofence
// enforced on replay), the Gemma cooler pre-screen at onboarding, and an end-to-end order whose
// delivery arrives offline and still books the exact split.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as adminRoute from '@/app/api/admin/[view]+api';
import * as authRoute from '@/app/api/auth/[action]+api';
import * as farmShifts from '@/app/api/farms/[id]/shifts+api';
import * as onboardingRoute from '@/app/api/onboarding/[step]+api';
import * as ordersRoute from '@/app/api/orders+api';
import * as orderAction from '@/app/api/orders/[id]/[action]+api';
import * as shiftAction from '@/app/api/shifts/[id]/[action]+api';
import * as uploads from '@/app/api/uploads+api';
import * as deviceModels from '@/app/api/v1/ai/device-models+api';
import * as inspectEquipment from '@/app/api/v1/ai/inspect-equipment+api';
import * as syncRoute from '@/app/api/v1/sync+api';
import { eventHash } from '@/domain/ai/sha256';
import { orderSplit } from '@/domain/pricing';
import { pool } from '@/server/db';
import { call, IDS, MANUAL, SEAL, JPEG, LEA, PASSWORD, sql, enableTwoStep, resetTwoStep } from './helpers';

const T: Record<string, string> = {};
async function login(who: string) {
  const r = await call(authRoute.POST, 'POST', '/api/auth/login', { params: { action: 'login' }, body: { email: `${who}@demo.harvestrun.app`, password: PASSWORD } });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r.json.access_token as string;
}
async function upload(token: string, kind: string) {
  const r = await call(uploads.POST, 'POST', '/api/uploads', { token, query: { kind }, raw: JPEG, headers: { 'content-type': 'image/jpeg' } });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json.id as string;
}
const act = (action: string, id: string, token: string, body?: unknown) =>
  call(orderAction.POST, 'POST', `/api/orders/${id}/${action}`, { token, params: { id, action }, body: body ?? {} });
const ev = (type: string, payload: Record<string, unknown>, prev: string | null) => {
  const base = { client_event_id: crypto.randomUUID(), type, payload, occurred_at: new Date().toISOString() };
  return { ...base, prev_hash: prev, hash: eventHash(prev, base) };
};
const sync = async (token: string, device: string, events: unknown[]) => {
  const r = await call(syncRoute.POST, 'POST', '/api/v1/sync', { token, body: { device_id: device, events } });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r.json.results as { status: string; message: string; duplicate?: boolean }[];
};

afterAll(() => resetTwoStep());
beforeAll(async () => {
  for (const who of ['jordan', 'lea', 'marcus', 'admin']) T[who] = await login(who);
  await enableTwoStep(T.admin);
  const pm = await call(onboardingRoute.POST, 'POST', '/api/onboarding/payment-method', { token: T.jordan, params: { step: 'payment-method' }, body: { return_path: '/customer' } });
  expect(pm.status, JSON.stringify(pm.json)).toBe(200);
  await sql('update worker_profiles set next_selfie_required = false, is_online = true, strike_count = 0 where user_id = $1', [IDS.marcus]);
  await sql(`update orders set driver_id = null, claim_expires_at = null, claim_acknowledged_at = null
              where driver_id = $1 and status in ('pending', 'preparing', 'substitution_pending', 'ready_for_pickup', 'in_transit')`, [IDS.marcus]);
  await sql("update farm_shifts set status = 'cancelled' where worker_id = $1 and status in ('claimed', 'in_progress')", [IDS.marcus]);
});
afterAll(async () => { await pool().end(); });

describe('offline geofenced shift clock-in/out', () => {
  let shiftId: string;
  it('replays a dead-zone clock-in: 1 km away is a conflict, at the farm it applies once', async () => {
    const start = new Date(Date.now() + 10 * 60_000).toISOString(), end = new Date(Date.now() + 4 * 3600_000).toISOString();
    const s = await call(farmShifts.POST, 'POST', `/api/farms/${IDS.leaFarms}/shifts`, { token: T.lea, params: { id: IDS.leaFarms },
      body: { title: 'Offline pick', task_type: 'harvest', pay_type: 'per_crate', rate_cents: 300, estimated_hours: 3, start_time: start, end_time: end, wps_confirmed: true, water_shade_confirmed: true } });
    expect(s.status, JSON.stringify(s.json)).toBe(201);
    shiftId = s.json.id;
    expect((await call(shiftAction.POST, 'POST', `/api/shifts/${shiftId}/claim`, { token: T.marcus, params: { id: shiftId, action: 'claim' }, body: {} })).status).toBe(200);

    const far = ev('clock_in', { shift_id: shiftId, lat: LEA.lat + 0.009, lng: LEA.lng, accuracy_m: 10 }, null);
    const [r1] = await sync(T.marcus, 'field-phone-1', [far]);
    expect(r1.status).toBe('conflict');
    expect(r1.message).toMatch(/200 m/);

    const near = ev('clock_in', { shift_id: shiftId, lat: LEA.lat + 0.0005, lng: LEA.lng, accuracy_m: 8 }, far.hash);
    const [r2] = await sync(T.marcus, 'field-phone-1', [near]);
    expect(r2.status, r2.message).toBe('applied');
    const [again] = await sync(T.marcus, 'field-phone-1', [near]);
    expect(again).toMatchObject({ status: 'applied', duplicate: true });
    expect((await sql('select count(*)::int n from shift_timecards where shift_id = $1', [shiftId]))[0].n).toBe(1);
  });

  it('lets only a clocked-in, Farm Labor-approved worker log harvested crates', async () => {
    const [ok] = await sync(T.marcus, 'field-phone-9', [ev('log_harvest_crates', { crates: 5, shift_id: shiftId }, null)]);
    expect(ok.status, ok.message).toBe('applied');
    await sql('update worker_profiles set farm_labor_approved = false where user_id = $1', [IDS.marcus]);
    try {
      const [no] = await sync(T.marcus, 'field-phone-9', [ev('log_harvest_crates', { crates: 3, shift_id: shiftId }, null)]);
      expect(no.status).toBe('rejected');
      expect(no.message).toMatch(/Farm Labor approval/);
    } finally {
      await sql('update worker_profiles set farm_labor_approved = true where user_id = $1', [IDS.marcus]);
    }
    expect((await sql('select crates_logged from shift_timecards where shift_id = $1', [shiftId]))[0].crates_logged).toBe(5);
  });

  it('replays a clock-out with the crate count and leaves the timecard for the farmer', async () => {
    const [r] = await sync(T.marcus, 'field-phone-1', [ev('clock_out', { shift_id: shiftId, ...LEA, accuracy_m: 6, crates: 14 }, null)]);
    expect(r.status, r.message).toBe('applied');
    const [row] = await sql('select f.status, t.crates_logged from farm_shifts f join shift_timecards t on t.shift_id = f.id where f.id = $1', [shiftId]);
    expect(row).toEqual({ status: 'pending_approval', crates_logged: 14 });
  });

  it("refuses someone else's shift", async () => {
    const [r] = await sync(T.jordan, 'other-phone', [ev('clock_in', { shift_id: shiftId, ...LEA, accuracy_m: 5 }, null)]);
    expect(r.status).toBe('conflict');
  });
});

describe('end to end: order delivered offline still books the exact split', () => {
  it('checkout → weigh → claim → pickup → offline drop-off photo → ledger matches capture', async () => {
    const o = await call(ordersRoute.POST, 'POST', '/api/orders', {
      token: T.jordan, headers: { 'idempotency-key': `s5-${Date.now()}` },
      body: { farm_id: IDS.leaFarms, mode: 'express_delivery', lines: [{ item_id: IDS.apples, quantity: 2 }], address_id: IDS.jordanHome, tip_cents: 400 },
    });
    expect(o.status, JSON.stringify(o.json)).toBe(201);
    const id = o.json.id as string;
    expect((await act('claim', id, T.marcus)).status).toBe(200);
    expect((await act('start-prep', id, T.lea)).status).toBe(200);
    expect((await act('ready', id, T.lea, { ...SEAL, weights: [] })).status).toBe(200);
    const [{ pickup_qr_token }] = await sql('select pickup_qr_token from orders where id = $1', [id]);
    const p = await act('pickup', id, T.marcus, { qr_token: pickup_qr_token, cooler_photo_upload_id: await upload(T.marcus, 'cooler_pickup'), manual_checks: MANUAL });
    expect(p.status, JSON.stringify(p.json)).toBe(200);

    // The photo uploads when signal returns; the queued "deliver" action replays after it.
    const photo = await upload(T.marcus, 'delivery_proof');
    const e = ev('deliver', { order_id: id, photo_upload_id: photo }, null);
    const [r] = await sync(T.marcus, 'field-phone-2', [e]);
    expect(r.status, r.message).toBe('applied');
    expect((await sync(T.marcus, 'field-phone-2', [e]))[0]).toMatchObject({ duplicate: true });

    const [d] = await sql('select status, subtotal_cents, delivery_fee_cents, service_fee_cents, tip_cents, captured_amount_cents from orders where id = $1', [id]);
    expect(d.status).toBe('delivered');
    const rows = await sql('select kind, amount_cents from payout_ledger where order_id = $1', [id]);
    const by = (k: string) => rows.filter((x: any) => x.kind === k).reduce((a: number, x: any) => a + x.amount_cents, 0);
    const s = orderSplit({ subtotal_cents: d.subtotal_cents, delivery_fee_cents: d.delivery_fee_cents, service_fee_cents: d.service_fee_cents, tip_cents: d.tip_cents, commission_rate: 0.1 });
    expect(by('farmer_payout')).toBe(s.farmer_payout_cents);
    expect(by('delivery_fee') + by('tip')).toBe(s.worker_payout_cents);
    expect(by('tip')).toBe(400); // 100% of the tip goes to the driver
  });
});

describe('Gemma cooler pre-screen at onboarding', () => {
  it('logs an on-device result, shows it in the admin queue, and leaves approval to a person', async () => {
    const id = await upload(T.marcus, 'cooler_verification');
    const r = await call(inspectEquipment.POST, 'POST', '/api/v1/ai/inspect-equipment', { token: T.marcus,
      body: { upload_id: id, device_result: { approved: true, confidence: 0.92, detected_items: ['cooler', 'ice packs'], warnings: [] }, model: 'gemma-4-e2b', latency_ms: 850 } });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ verdict: 'approved', source: 'device' });
    expect((await call(onboardingRoute.POST, 'POST', '/api/onboarding/cooler', { token: T.marcus, params: { step: 'cooler' }, body: { upload_id: id } })).status).toBe(200);
    const q = (await call(adminRoute.GET, 'GET', '/api/admin/queues', { token: T.admin, params: { view: 'queues' } })).json;
    const row = q.coolers.find((w: any) => w.user_id === IDS.marcus);
    expect(row).toMatchObject({ ai_verdict: 'approved', ai_source: 'device' });
    const [wp] = await sql('select cooler_status from worker_profiles where user_id = $1', [IDS.marcus]);
    expect(wp.cooler_status).toBe('pending'); // the AI never approves gear on its own
  });

  it('treats malformed device output as needing review, and refuses another worker\'s photo', async () => {
    const id = await upload(T.marcus, 'cooler_verification');
    const bad = await call(inspectEquipment.POST, 'POST', '/api/v1/ai/inspect-equipment', { token: T.marcus, body: { upload_id: id, device_result: { approved: 'yes' } } });
    expect(bad.json).toMatchObject({ verdict: 'unavailable' });
    const [log] = await sql("select status from ai_decision_logs where feature = 'equipment_inspection' order by created_at desc limit 1");
    expect(log.status).toBe('invalid_output');
    expect((await call(inspectEquipment.POST, 'POST', '/api/v1/ai/inspect-equipment', { token: T.jordan, body: { upload_id: id } })).status).toBe(403);
  });
});

describe('on-device model catalog', () => {
  it('offers only https model files to farmers and workers', async () => {
    const r = await call(deviceModels.GET, 'GET', '/api/v1/ai/device-models', { token: T.marcus });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.models.find((m: any) => m.name === 'gemma-4-e2b')?.url).toMatch(/^https:\/\/.+\.litertlm$/);
    for (const m of r.json.models) expect(m.url.startsWith('https://')).toBe(true);
    expect((await call(deviceModels.GET, 'GET', '/api/v1/ai/device-models', { token: T.jordan })).status).toBe(403);
  });
});
