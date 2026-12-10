// Gemma AI layer end-to-end against the real test database, with a fake OpenAI-compatible
// model server so every path (valid answer, bad answer, timeout) is exercised deterministically.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as authRoute from '@/app/api/auth/[action]+api';
import * as onboarding from '@/app/api/onboarding/[step]+api';
import * as orders from '@/app/api/orders+api';
import * as orderAction from '@/app/api/orders/[id]/[action]+api';
import * as uploads from '@/app/api/uploads+api';
import * as decisions from '@/app/api/v1/ai/decisions+api';
import * as farmInsights from '@/app/api/v1/ai/farm-insights+api';
import * as inspect from '@/app/api/v1/ai/inspect-pickup+api';
import * as scanQr from '@/app/api/v1/orders/scan-qr+api';
import * as optimize from '@/app/api/v1/ai/optimize-dispatch+api';
import * as reviewEvidence from '@/app/api/v1/ai/review-evidence+api';
import * as status from '@/app/api/v1/ai/status+api';
import * as voice from '@/app/api/v1/ai/voice-command+api';
import * as syncRoute from '@/app/api/v1/sync+api';
import { eventHash } from '@/domain/ai/sha256';
import { pool } from '@/server/db';
import { call, IDS, MANUAL, SEAL, JPEG, PASSWORD, sql, enableTwoStep, resetTwoStep } from './helpers';

const POOL_KEY = '__harvestrun_pg_pool__';
const T: Record<string, string> = {};
let server: Server;
type Reply = { delay?: number; status?: number; content?: string; tool?: { name: string; arguments: string } };
let reply: (body: any) => Reply = () => ({ status: 500 });

async function login(who: string) {
  const r = await call(authRoute.POST, 'POST', '/api/auth/login', { params: { action: 'login' }, body: { email: `${who}@demo.harvestrun.app`, password: PASSWORD } });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r.json.access_token as string;
}
let n = 0;
async function goatOrder() {
  const r = await call(orders.POST, 'POST', '/api/orders', {
    token: T.jordan, headers: { 'idempotency-key': `ai-${Date.now()}-${n++}` },
    body: { farm_id: IDS.shepherd, mode: 'express_delivery', lines: [{ item_id: IDS.goat, quantity: 1 }], address_id: IDS.jordanHome, tip_cents: 300 },
  });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json as { id: string; order_number: number; items: { id: string }[] };
}
const act = (action: string, id: string, token: string, body: unknown = {}) => call(orderAction.POST, 'POST', `/api/orders/${id}/${action}`, { token, params: { id, action }, body });
const ev = (type: string, payload: Record<string, unknown>, prev: string | null, id = crypto.randomUUID(), occurred_at = new Date().toISOString()) => {
  const base = { client_event_id: id, type, payload, occurred_at };
  return { ...base, prev_hash: prev, hash: eventHash(prev, base) };
};

afterAll(() => resetTwoStep());
beforeAll(async () => {
  const g = globalThis as Record<string, any>;
  if (g[POOL_KEY]?.ended) delete g[POOL_KEY];
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d)).on('end', () => {
      if (req.url?.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'gemma4:e2b' }] })); return; }
      const r = reply(JSON.parse(raw || '{}'));
      const message = r.tool ? { content: null, tool_calls: [{ function: r.tool }] } : { content: r.content ?? '' };
      setTimeout(() => {
        res.writeHead(r.status ?? 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ model: 'gemma4:e2b', choices: [{ message }] }));
      }, r.delay ?? 0);
    });
  });
  await new Promise<void>((ok) => server.listen(0, ok));
  process.env.AI_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  process.env.AI_TIMEOUT_MS = '400';
  for (const who of ['jordan', 'sam', 'marcus', 'admin']) T[who] = await login(who);
  await enableTwoStep(T.admin);
  const pm = await call(onboarding.POST, 'POST', '/api/onboarding/payment-method', { token: T.jordan, params: { step: 'payment-method' }, body: { return_path: '/customer' } });
  expect(pm.status, JSON.stringify(pm.json)).toBe(200);
});
afterAll(async () => {
  server.closeAllConnections(); server.close();
  delete process.env.AI_BASE_URL; delete process.env.AI_TIMEOUT_MS;
  await pool().end();
  delete (globalThis as Record<string, any>)[POOL_KEY];
});

describe('AI status', () => {
  it('reports the endpoint and which models it has', async () => {
    const r = await call(status.GET, 'GET', '/api/v1/ai/status', { token: T.sam });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ enabled: true, reachable: true });
    expect(r.json.available).toContain('gemma4:e2b');
  });
});

describe('offline sync', () => {
  let order: Awaited<ReturnType<typeof goatOrder>>;
  it('applies a voice-recorded weight once, replays idempotently, and rejects tampering', async () => {
    order = await goatOrder();
    expect(order.order_number).toBeGreaterThanOrEqual(101);
    const noCount = ev('finalize_order_weight', { order_number: order.order_number, weight_lbs: 5.4, generate_pickup_code: true, farm_id: IDS.shepherd }, null, crypto.randomUUID());
    const nc = await call(syncRoute.POST, 'POST', '/api/v1/sync', { token: T.sam, body: { device_id: 'test-device-0', events: [noCount] } });
    expect(nc.json.results[0]).toMatchObject({ status: 'conflict' });
    expect(nc.json.results[0].message).toMatch(/sealed packages/);
    const e1 = ev('finalize_order_weight', { order_number: order.order_number, weight_lbs: 5.4, package_count: 2, holding_temp_f: 36, generate_pickup_code: true, farm_id: IDS.shepherd }, null);
    const r = await call(syncRoute.POST, 'POST', '/api/v1/sync', { token: T.sam, body: { device_id: 'test-device-1', events: [e1] } });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.results[0]).toMatchObject({ status: 'applied' });
    const [row] = await sql('select status, pickup_qr_token, package_count, farmer_verified_temp_f::float8 as t from orders where id = $1', [order.id]);
    expect(row.status).toBe('ready_for_pickup');
    expect(row).toMatchObject({ package_count: 2, t: 36 });
    expect(row.pickup_qr_token).toBeTruthy();

    const again = await call(syncRoute.POST, 'POST', '/api/v1/sync', { token: T.sam, body: { device_id: 'test-device-1', events: [e1] } });
    expect(again.json.results[0]).toMatchObject({ status: 'applied', duplicate: true });

    const forged = { ...ev('finalize_order_weight', { order_number: order.order_number, weight_lbs: 1 }, e1.hash), payload: { order_number: order.order_number, weight_lbs: 0.5 } };
    const bad = await call(syncRoute.POST, 'POST', '/api/v1/sync', { token: T.sam, body: { device_id: 'test-device-1', events: [forged] } });
    expect(bad.json.results[0]).toMatchObject({ status: 'rejected' });
    expect(bad.json.results[0].message).toMatch(/signature/);
  });
  it('turns stale or foreign actions into conflicts, never silent writes', async () => {
    const late = ev('finalize_order_weight', { order_number: order.order_number, weight_lbs: 5.0 }, null);
    const r = await call(syncRoute.POST, 'POST', '/api/v1/sync', { token: T.sam, body: { device_id: 'test-device-2', events: [late] } });
    expect(r.json.results[0]).toMatchObject({ status: 'conflict' });
    expect(r.json.results[0].message).toMatch(/already ready for pickup/);
    const notYours = ev('finalize_order_weight', { order_number: order.order_number, weight_lbs: 5.0 }, null);
    const r2 = await call(syncRoute.POST, 'POST', '/api/v1/sync', { token: T.marcus, body: { device_id: 'test-device-3', events: [notYours] } });
    expect(r2.json.results[0].status).toBe('conflict');
    const old = ev('verify_cold_chain_temp', { temperature_f: 38 }, null, crypto.randomUUID(), new Date(Date.now() - 8 * 86400_000).toISOString());
    const r3 = await call(syncRoute.POST, 'POST', '/api/v1/sync', { token: T.marcus, body: { device_id: 'test-device-3', events: [old] } });
    expect(r3.json.results[0]).toMatchObject({ status: 'rejected' });
  });
  it('refuses an urgent shift without the WPS and water/shade confirmations', async () => {
    const e = ev('post_urgent_shift', { task_type: 'harvest', workers: 1, hours: 3, pay_type: 'hourly', start_in_minutes: 60, farm_id: IDS.leaFarms }, null);
    const r = await call(syncRoute.POST, 'POST', '/api/v1/sync', { token: T.sam, body: { device_id: 'test-device-4', events: [e] } });
    expect(r.json.results[0].status).not.toBe('applied');
  });
});

describe('voice command', () => {
  it('uses a valid model tool call, and falls back to the grammar when the model misbehaves', async () => {
    reply = () => ({ tool: { name: 'finalize_order_weight', arguments: '{"order_number":104,"weight_lbs":5.6}' } });
    const ok = await call(voice.POST, 'POST', '/api/v1/ai/voice-command', { token: T.sam, body: { transcript: 'Mark Shepherd order 104 at 5.6 pounds', role: 'farmer' } });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json).toMatchObject({ source: 'server', call: { tool: 'finalize_order_weight', args: { order_number: 104, weight_lbs: 5.6 } } });

    reply = () => ({ tool: { name: 'log_harvest_crates', arguments: '{"crates":3}' } }); // not a farmer tool
    const fb = await call(voice.POST, 'POST', '/api/v1/ai/voice-command', { token: T.sam, body: { transcript: 'Mark order 104 at 5.6 pounds', role: 'farmer' } });
    expect(fb.json).toMatchObject({ source: 'fallback', call: { tool: 'finalize_order_weight' } });
    const [log] = await sql("select status, human_override from ai_decision_logs where id = $1", [fb.json.decision_id]);
    expect(log.status).toBe('invalid_output');
  });
});

describe('pickup cross-check (Gemma vs. the sealed manifest)', () => {
  const photoOf = async () => (await call(uploads.POST, 'POST', '/api/uploads', { token: T.marcus, query: { kind: 'cooler_pickup' }, raw: JPEG, headers: { 'content-type': 'image/jpeg' } })).json.id as string;
  // Marcus has a 3-delivery limit: finish or hand back his earlier gigs so each test can claim a fresh one.
  const freeMarcus = async () => {
    for (const r of await sql("select id, status from orders where driver_id = $1 and status in ('pending', 'preparing', 'ready_for_pickup', 'in_transit')", [IDS.marcus])) {
      if (r.status === 'in_transit') {
        const proof = (await call(uploads.POST, 'POST', '/api/uploads', { token: T.marcus, query: { kind: 'delivery_proof' }, raw: JPEG, headers: { 'content-type': 'image/jpeg' } })).json.id;
        expect((await act('deliver', r.id, T.marcus, { photo_upload_id: proof })).status).toBe(200);
      } else expect((await act('release', r.id, T.marcus, { reason: 'test cleanup' })).status).toBe(200);
    }
  };
  const ready = async (count = 2) => {
    await freeMarcus();
    const o = await goatOrder();
    expect((await act('ready', o.id, T.sam, { ...SEAL, package_count: count, weights: [{ order_item_id: o.items[0].id, final_weight_lbs: 5.6 }] })).status).toBe(200);
    expect((await act('claim', o.id, T.marcus)).status).toBe(200);
    const [{ pickup_qr_token: qr, order_number }] = await sql('select pickup_qr_token, order_number from orders where id = $1', [o.id]);
    return { o, qr: qr as string, label: `ORD-${order_number}` };
  };

  it('scanning the QR returns the sealed manifest read-only, and only to the assigned courier', async () => {
    const { o, qr, label } = await ready();
    T.ana ??= await login('ana');
    expect((await call(scanQr.POST, 'POST', '/api/v1/orders/scan-qr', { token: T.ana, body: { qr_token: qr } })).status).toBe(422);
    const tampered = qr.replace(/\.[^.]+$/, '.' + 'A'.repeat(43));
    expect((await call(scanQr.POST, 'POST', '/api/v1/orders/scan-qr', { token: T.marcus, body: { qr_token: tampered } })).status).toBe(422);
    const s = await call(scanQr.POST, 'POST', '/api/v1/orders/scan-qr', { token: T.marcus, body: { qr_token: qr } });
    expect(s.status, JSON.stringify(s.json)).toBe(200);
    expect(s.json.order_id).toBe(o.id);
    expect(s.json.manifest).toMatchObject({ order_label: label, farm_name: 'Shepherd Farms', final_weight_lbs: 5.6, package_count: 2, farmer_verified_temp_f: 36, requires_cold_chain: true, max_temp_f: 40 });
    expect(s.json.checks.map((c: any) => c.key)).toEqual(['label', 'count', 'seal', 'cooler']);
  });

  it('a full Gemma match at >= 0.90 unlocks transit with nothing typed', async () => {
    const { o, qr, label } = await ready();
    const photo = await photoOf();
    reply = (body) => {
      const prompt = body.messages[1].content[0].text as string;
      expect(prompt).toContain(label);
      expect(prompt).toContain('2 sealed package(s)');
      return { content: JSON.stringify({ manifest_match: true, ocr_tag_matched: true, detected_package_count: 2, cooler_and_ice_verified: true, seal_intact: true, confidence: 0.96, discrepancies: [], label_text: `${label} SHEPHERD FARMS` }) };
    };
    const i = await call(inspect.POST, 'POST', '/api/v1/ai/inspect-pickup', { token: T.marcus, body: { order_id: o.id, upload_id: photo } });
    expect(i.status, JSON.stringify(i.json)).toBe(200);
    expect(i.json).toMatchObject({ verdict: 'match', source: 'server' });
    expect(i.json.checks.every((c: any) => c.ok)).toBe(true);
    const ok = await act('pickup', o.id, T.marcus, { qr_token: qr, cooler_photo_upload_id: photo });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json).toMatchObject({ status: 'in_transit', pickup_crosscheck: 'ai', pickup_temperature_f: 36 });
  });

  it('flags the exact discrepancy and blocks until the photo is fixed or overridden', async () => {
    const { o, qr } = await ready();
    const photo = await photoOf();
    // The model claims a match but counted 1 of 2 packages and read another order's label: the app does not trust it.
    reply = () => ({ content: JSON.stringify({ manifest_match: true, ocr_tag_matched: true, detected_package_count: 1, cooler_and_ice_verified: true, seal_intact: true, confidence: 0.93, discrepancies: [], label_text: 'ORD-9999' }) });
    const i = await call(inspect.POST, 'POST', '/api/v1/ai/inspect-pickup', { token: T.marcus, body: { order_id: o.id, upload_id: photo } });
    expect(i.json.verdict).toBe('mismatch');
    expect(i.json.discrepancies.join(' ')).toMatch(/QR says 2 sealed packages but 1 is in the photo/);
    expect(i.json.discrepancies.join(' ')).toMatch(/Label reads "ORD-9999"/);
    const blocked = await act('pickup', o.id, T.marcus, { qr_token: qr, cooler_photo_upload_id: photo, manual_checks: MANUAL });
    expect(blocked.status).toBe(422);
    expect(blocked.json.error.message).toMatch(/Manifest mismatch: .*QR says 2/);

    expect((await call(decisions.POST, 'POST', '/api/v1/ai/decisions', { token: T.marcus, body: { decision_id: i.json.decision_id, action: 'overridden' } })).status).toBe(422);
    expect((await call(decisions.POST, 'POST', '/api/v1/ai/decisions', { token: T.marcus, body: { decision_id: i.json.decision_id, action: 'overridden', reason: 'Second package was under the ice pack, farmer confirmed' } })).status).toBe(200);
    expect((await act('pickup', o.id, T.marcus, { qr_token: qr, cooler_photo_upload_id: photo })).status).toBe(422); // override still needs the checklist
    const ok = await act('pickup', o.id, T.marcus, { qr_token: qr, cooler_photo_upload_id: photo, manual_checks: MANUAL });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.pickup_crosscheck).toBe('manual');
  });

  it('logs an on-device result and re-judges it against the stored manifest', async () => {
    const { o } = await ready(3);
    const photo = await photoOf();
    const d = await call(inspect.POST, 'POST', '/api/v1/ai/inspect-pickup', { token: T.marcus, body: { order_id: o.id, upload_id: photo, model: 'gemma-4-e2b', latency_ms: 2100,
      device_result: { manifest_match: true, ocr_tag_matched: true, detected_package_count: 3, cooler_and_ice_verified: false, seal_intact: true, confidence: 0.95, discrepancies: [] } } });
    expect(d.status, JSON.stringify(d.json)).toBe(200);
    expect(d.json).toMatchObject({ verdict: 'mismatch', source: 'device' });
    expect(d.json.discrepancies[0]).toMatch(/cooler/);
  });
  it('degrades to the manual checklist when the model times out, and the farm 40°F rule is never bypassed', async () => {
    await freeMarcus();
    const o = await goatOrder();
    expect((await act('ready', o.id, T.sam, { ...SEAL, farmer_verified_temp_f: 45, weights: [{ order_item_id: o.items[0].id, final_weight_lbs: 5.1 }] })).status).toBe(422);
    expect((await act('ready', o.id, T.sam, { ...SEAL, farmer_verified_temp_f: 39, weights: [{ order_item_id: o.items[0].id, final_weight_lbs: 5.1 }] })).status).toBe(200);
    expect((await act('claim', o.id, T.marcus)).status).toBe(200);
    const photo = await photoOf();
    reply = () => ({ delay: 1000, content: '{}' });
    const i = await call(inspect.POST, 'POST', '/api/v1/ai/inspect-pickup', { token: T.marcus, body: { order_id: o.id, upload_id: photo } });
    expect(i.json).toMatchObject({ verdict: 'unavailable', source: 'fallback', fallback_reason: 'timeout' });
    const [{ pickup_qr_token: qr }] = await sql('select pickup_qr_token from orders where id = $1', [o.id]);
    const partial = await act('pickup', o.id, T.marcus, { qr_token: qr, cooler_photo_upload_id: photo, manual_checks: { ...MANUAL, cooler: false } });
    expect(partial.status).toBe(422);
    expect(partial.json.error.message).toMatch(/Insulated cooler/);
    const ok = await act('pickup', o.id, T.marcus, { qr_token: qr, cooler_photo_upload_id: photo, manual_checks: MANUAL });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.pickup_temperature_f).toBe(39);
  });

});

describe('dispatch, insights and evidence', () => {
  it('validates model batching proposals deterministically', async () => {
    const a = await goatOrder(), b = await goatOrder();
    for (const o of [a, b]) expect((await act('ready', o.id, T.sam, { ...SEAL, weights: [{ order_item_id: o.items[0].id, final_weight_lbs: 5 }] })).status).toBe(200);
    reply = () => ({ content: '{"batches":[{"orders":[0,1,0,99],"hybrid_shift":null,"rationale":"same farm, same street"}]}' });
    const r = await call(optimize.POST, 'POST', '/api/v1/ai/optimize-dispatch', { token: T.admin });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.source).toBe('model');
    const ids = r.json.batches.flatMap((x: any) => x.order_ids);
    expect(new Set(ids).size).toBe(ids.length); // no order planned twice
    expect(ids).toEqual(expect.arrayContaining([a.id, b.id]));
    expect((await call(optimize.POST, 'POST', '/api/v1/ai/optimize-dispatch', { token: T.sam })).status).toBe(403);
  });
  it('falls back to deterministic farm insights on timeout', async () => {
    reply = () => ({ delay: 1000, content: '{}' });
    const r = await call(farmInsights.GET, 'GET', '/api/v1/ai/farm-insights', { token: T.sam, query: { farm_id: IDS.shepherd } });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ source: 'deterministic', fallback_reason: 'timeout' });
    expect(r.json.recommendation.headcount).toBeGreaterThanOrEqual(1);
    expect((await call(farmInsights.GET, 'GET', '/api/v1/ai/farm-insights', { token: T.sam, query: { farm_id: IDS.leaFarms } })).status).toBe(403);
  });
  it('clamps model insight numbers to the safe range', async () => {
    reply = () => ({ content: '{"headcount": 99, "rate_cents": 1, "prep_lead_minutes": 9999, "tips": ["Weigh goats before 9am"]}' });
    const r = await call(farmInsights.GET, 'GET', '/api/v1/ai/farm-insights', { token: T.sam, query: { farm_id: IDS.shepherd } });
    expect(r.json.source).toBe('model');
    expect(r.json.recommendation.headcount).toBeLessThanOrEqual(r.json.baseline.shift.headcount + 2);
    expect(r.json.recommendation.rate_cents).toBeGreaterThanOrEqual(1500);
    expect(r.json.recommendation.tips).toContain('Weigh goats before 9am');
  });
  it('reviews dispute evidence with verified facts (admin only, advisory)', async () => {
    const [d] = await sql(`insert into disputes (order_id, reporter_id, category, description) select id, customer_id, 'warm_item', 'Meat arrived warm'
                             from orders where status = 'in_transit' and cooler_photo_upload_id is not null limit 1 returning id`);
    reply = () => ({ content: '{"suggested_action":"needs_more_info","confidence":0.5,"findings":["Cooler visible at pickup"]}' });
    const r = await call(reviewEvidence.POST, 'POST', '/api/v1/ai/review-evidence', { token: T.admin, body: { dispute_id: d.id } });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.facts).toMatchObject({ category: 'warm_item', pickup_temp_ok: true });
    expect(r.json.recommendation.suggested_action).toBe('needs_more_info');
    expect((await call(reviewEvidence.POST, 'POST', '/api/v1/ai/review-evidence', { token: T.sam, body: { dispute_id: d.id } })).status).toBe(403);
  });
  it('keeps an audit row for every AI decision', async () => {
    const rows = await sql('select feature, count(*)::int as n from ai_decision_logs group by feature');
    const by = Object.fromEntries(rows.map((r: any) => [r.feature, r.n]));
    for (const f of ['pickup_inspection', 'voice_command', 'optimize_dispatch', 'farm_insights', 'review_evidence']) expect(by[f]).toBeGreaterThan(0);
    const list = await call(decisions.GET, 'GET', '/api/v1/ai/decisions', { token: T.admin });
    expect(list.json.length).toBeGreaterThan(0);
  });
});
