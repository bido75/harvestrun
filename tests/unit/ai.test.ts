import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { evaluateLoop, MAX_COLD_CHAIN_TRANSIT_MIN, planBatches, validateProposal, type PlanOrder } from '@/domain/ai/dispatch-plan';
import { baselineInsights, clampAdjustments, MIN_HOURLY_CENTS } from '@/domain/ai/farm-insights';
import { verdictFor } from '@/domain/ai/inspection';
import { eventHash, sha256Hex, stableJson } from '@/domain/ai/sha256';
import { parseCommand, toolDefinitions, validateToolCall } from '@/domain/ai/voice-tools';
import { chatJson, chatToolCall, extractJson, probe, toGeminiSchema } from '@/server/ai/gemma-engine';

describe('sha256 + event chain', () => {
  it('matches node:crypto, including unicode', () => {
    for (const s of ['', 'abc', 'Cooler 38°F ❄️ — 104', 'x'.repeat(1000)]) {
      expect(sha256Hex(s)).toBe(createHash('sha256').update(s, 'utf8').digest('hex'));
    }
  });
  it('hashes payloads canonically and chains on the previous hash', () => {
    expect(stableJson({ b: 1, a: { d: [1, 2], c: null } })).toBe('{"a":{"c":null,"d":[1,2]},"b":1}');
    const e = { client_event_id: '00000000-0000-4000-8000-000000000001', type: 't', payload: { y: 2, x: 1 }, occurred_at: '2026-12-06T10:00:00.000Z' };
    expect(eventHash(null, e)).toBe(eventHash(null, { ...e, payload: { x: 1, y: 2 } }));
    expect(eventHash('a'.repeat(64), e)).not.toBe(eventHash(null, e));
  });
});

describe('voice tools', () => {
  it('parses the spec example offline', () => {
    expect(parseCommand('Mark Shepherd order 104 at 5.6 pounds and generate pickup code')).toEqual({
      tool: 'finalize_order_weight', args: { order_number: 104, weight_lbs: 5.6, generate_pickup_code: true, item_hint: undefined },
    });
  });
  it('parses crates, temperatures and urgent shifts', () => {
    expect(parseCommand('log twelve crates')).toEqual({ tool: 'log_harvest_crates', args: { crates: 12 } });
    expect(parseCommand('cooler temp is 38 degrees')?.args).toMatchObject({ temperature_f: 38 });
    const s = parseCommand('need 2 pickers for 3 hours right now at $20');
    expect(s).toMatchObject({ tool: 'post_urgent_shift', args: { task_type: 'harvest', workers: 2, hours: 3, rate_dollars: 20, start_in_minutes: 15, pay_type: 'hourly' } });
    expect(parseCommand('post a butchering shift in 2 hours')?.args).toMatchObject({ task_type: 'livestock_prep', start_in_minutes: 120 });
    expect(parseCommand('what is the weather')).toBeNull();
  });
  it('respects the role allow-list and validates model output strictly', () => {
    expect(parseCommand('log 5 crates', ['finalize_order_weight', 'post_urgent_shift'])).toBeNull();
    expect(validateToolCall('finalize_order_weight', '{"order_number":104,"weight_lbs":5.6}')?.args).toMatchObject({ generate_pickup_code: true });
    expect(validateToolCall('finalize_order_weight', { order_number: 104, weight_lbs: -1 })).toBeNull();
    expect(validateToolCall('delete_everything', {})).toBeNull();
    expect(validateToolCall('finalize_order_weight', 'not json')).toBeNull();
  });
  it('generates OpenAI tool definitions from the zod schemas', () => {
    const [t] = toolDefinitions(['log_harvest_crates']);
    expect(t.function.name).toBe('log_harvest_crates');
    expect((t.function.parameters as any).properties.crates.type).toBe('integer');
  });
});

const at = (lat: number, lng: number) => ({ lat, lng });
const ord = (id: string, p: Partial<PlanOrder> = {}): PlanOrder => ({
  id, farm_id: 'f1', farm: at(39.81, -75.83), delivery: at(39.75, -75.55), weight_lbs: 5, requires_cold_chain: true, mode: 'express_delivery', status: 'ready_for_pickup', ...p,
});

describe('dispatch batching', () => {
  it('groups nearby orders and respects capacity', () => {
    const orders = [ord('a'), ord('b', { delivery: at(39.76, -75.56) }), ord('c', { delivery: at(39.74, -75.54) }), ord('far', { farm_id: 'f9', farm: at(41.5, -77), delivery: at(41.6, -77.1) })];
    const plan = planBatches(orders);
    const big = plan.find((b) => b.order_ids.includes('a'))!;
    expect(big.order_ids.sort()).toEqual(['a', 'b', 'c']);
    expect(big.max_cold_chain_transit_min!).toBeLessThanOrEqual(MAX_COLD_CHAIN_TRANSIT_MIN);
    expect(big.vehicle_required).toBe('sedan');
    expect(plan.find((b) => b.order_ids.includes('far'))!.order_ids).toEqual(['far']);
    expect(evaluateLoop([ord('h', { weight_lbs: 120 }), ord('i', { weight_lbs: 100 })]).batch.vehicle_required).toBe('pickup_truck');
  });
  it('rejects model loops that break the cold-chain limit, and plans the leftovers', () => {
    const orders = [ord('a'), ord('b', { delivery: at(40.6, -74.0) })]; // ~70 mi apart
    const { batches, rejected } = validateProposal([{ order_ids: ['a', 'b', 'ghost', 'a'] }], orders);
    expect(rejected[0].reason).toMatch(/Cold-chain transit/);
    expect(batches.flatMap((b) => b.order_ids).sort()).toEqual(['a', 'b']);
    expect(batches.every((b) => b.order_ids.length === 1)).toBe(true);
  });
  it('never plans the same order twice, even if the model repeats it', () => {
    const { batches } = validateProposal([{ order_ids: ['a', 'b', 'a'] }, { order_ids: ['b'] }], [ord('a'), ord('b', { delivery: at(39.76, -75.56) })]);
    expect(batches.flatMap((b) => b.order_ids).sort()).toEqual(['a', 'b']);
  });
  it('only pairs hybrid orders with shifts at the same farm', () => {
    const start = new Date(Date.now() + 3600_000).toISOString();
    const orders = [ord('h', { mode: 'hybrid_pick_deliver' })];
    const shifts = [{ id: 's-other', farm_id: 'f2', task_type: 'harvest', start_time: start, estimated_hours: 3 }, { id: 's-here', farm_id: 'f1', task_type: 'harvest', start_time: start, estimated_hours: 3 }];
    const { batches, rejected } = validateProposal([{ order_ids: ['h'], hybrid_shift_id: 's-other' }], orders, shifts);
    expect(rejected[0].reason).toMatch(/not at this farm/);
    expect(batches[0].hybrid_shift_id).toBe('s-here');
  });
});

describe('farm insights', () => {
  const input = {
    daily_orders: [...Array(21).fill(2), 4, 5, 6, 4, 5, 6, 8],
    weighed: [{ item: 'Goat', estimated_lbs: 5, final_lbs: 5.6 }, { item: 'Goat', estimated_lbs: 5, final_lbs: 5.8 }, { item: 'Goat', estimated_lbs: 5, final_lbs: 5.7 }],
    prep_minutes: [20, 30, 40, 50, 120], past_shifts: [{ pay_type: 'hourly' as const, rate_cents: 1800, hours: 4, crates: 24 }], upcoming_open_shifts: 0,
  };
  it('computes a deterministic baseline', () => {
    const b = baselineInsights(input);
    expect(b.velocity.trend_pct).toBeGreaterThan(100);
    expect(b.yield_variance[0]).toMatchObject({ item: 'Goat', samples: 3 });
    expect(b.yield_variance[0].avg_variance_pct).toBeCloseTo(14, 0);
    expect(b.prep_lead_minutes).toBe(50);
    expect(b.shift).toMatchObject({ headcount: 1, rate_cents: 1800, crates_per_hour: 6 });
    expect(b.notes.join(' ')).toMatch(/Goat weighs more/);
  });
  it('keeps model adjustments inside safe bounds', () => {
    const b = baselineInsights(input);
    const a = clampAdjustments(b, { headcount: 40, rate_cents: 100, prep_lead_minutes: 1000, tips: ['x'.repeat(500), '', 'ok'] });
    expect(a.headcount).toBe(3);
    expect(a.rate_cents).toBe(Math.max(MIN_HOURLY_CENTS, Math.round(1800 * 0.85)));
    expect(a.prep_lead_minutes).toBe(75);
    expect(a.tips).toHaveLength(2);
    expect(a.tips[0].length).toBe(240);
  });
});

describe('inspection verdicts', () => {
  it('blocks only on confident rejections', () => {
    expect(verdictFor(null)).toBe('unavailable');
    expect(verdictFor({ approved: false, confidence: 0.9, detected_items: [], warnings: ['no cooler'] })).toBe('blocked');
    expect(verdictFor({ approved: false, confidence: 0.4, detected_items: [], warnings: [] })).toBe('needs_review');
    expect(verdictFor({ approved: true, confidence: 0.8, detected_items: ['cooler'], warnings: [] })).toBe('approved');
    expect(verdictFor({ approved: true, confidence: 0.8, detected_items: [], warnings: ['label blurry'] })).toBe('needs_review');
  });
});

describe('gemma engine (OpenAI-compatible client)', () => {
  let server: Server;
  let reply: (body: any) => { delay?: number; status?: number; json: unknown } = () => ({ json: {} });
  let lastBody: any = null;
  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d)).on('end', () => {
        lastBody = JSON.parse(raw || '{}');
        const r = reply(lastBody);
        setTimeout(() => { res.writeHead(r.status ?? 200, { 'content-type': 'application/json' }); res.end(JSON.stringify(r.json)); }, r.delay ?? 0);
      });
    });
    await new Promise<void>((ok) => server.listen(0, ok));
    process.env.AI_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    process.env.AI_TIMEOUT_MS = '300';
  });
  afterAll(() => { server.closeAllConnections(); server.close(); delete process.env.AI_BASE_URL; delete process.env.AI_TIMEOUT_MS; });
  const schema = z.object({ ok: z.boolean() });
  const msg = (content: string) => ({ json: { model: 'gemma4:e2b', choices: [{ message: { content } }] } });

  it('validates structured output, including fenced JSON', async () => {
    reply = () => msg('Sure!\n```json\n{"ok": true}\n```');
    const r = await chatJson({ role: 'fast', schema, system: 's', user: 'u' });
    expect(r).toMatchObject({ ok: true, data: { ok: true }, model: 'gemma4:e2b' });
    expect(lastBody.response_format).toEqual({ type: 'json_object' });
  });
  it('reports invalid output, HTTP errors and timeouts instead of throwing', async () => {
    reply = () => msg('{"ok": "yes"}');
    expect((await chatJson({ role: 'fast', schema, system: 's', user: 'u' })).status).toBe('invalid_output');
    reply = () => ({ status: 404, json: { error: 'model not found' } });
    expect((await chatJson({ role: 'fast', schema, system: 's', user: 'u' })).status).toBe('error');
    reply = () => ({ ...msg('{"ok":true}'), delay: 800 });
    const t = await chatJson({ role: 'fast', schema, system: 's', user: 'u' });
    expect(t.status).toBe('timeout');
    expect(t.latency_ms).toBeLessThan(700);
  });
  it('is disabled without AI_BASE_URL', async () => {
    const saved = process.env.AI_BASE_URL;
    delete process.env.AI_BASE_URL;
    expect((await chatJson({ role: 'fast', schema, system: 's', user: 'u' })).status).toBe('disabled');
    process.env.AI_BASE_URL = saved;
  });
  it('extracts JSON from chatty replies', () => {
    expect(extractJson('here you go {"a":{"b":1}} thanks')).toEqual({ a: { b: 1 } });
    expect(() => extractJson('nothing')).toThrow();
  });
});

describe('gemma engine (hosted Gemma on the Gemini API)', () => {
  let server: Server;
  let reply: (path: string, body: any) => { delay?: number; status?: number; json: unknown } = () => ({ json: {} });
  let last: { path: string; key: string | undefined; body: any } | null = null;
  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d)).on('end', () => {
        const body = JSON.parse(raw || '{}');
        last = { path: req.url ?? '', key: req.headers['x-goog-api-key'] as string | undefined, body };
        const r = reply(req.url ?? '', body);
        setTimeout(() => { res.writeHead(r.status ?? 200, { 'content-type': 'application/json' }); res.end(JSON.stringify(r.json)); }, r.delay ?? 0);
      });
    });
    await new Promise<void>((ok) => server.listen(0, ok));
    process.env.GEMINI_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1beta`;
    process.env.GEMINI_API_KEY = 'test-key';
    process.env.GEMINI_TIMEOUT_MS = '300';
    process.env.GEMINI_RETRY_DELAY_MS = '10';
    process.env.GEMINI_MODEL_DEEP = 'gemma-4-31b-it';
    delete process.env.AI_BASE_URL;
  });
  afterAll(() => { server.closeAllConnections(); server.close(); for (const k of ['GEMINI_BASE_URL', 'GEMINI_API_KEY', 'GEMINI_TIMEOUT_MS', 'GEMINI_RETRY_DELAY_MS', 'GEMINI_MODEL_DEEP', 'AI_BASE_URL', 'AI_TIMEOUT_MS']) delete process.env[k]; });
  const schema = z.object({ ok: z.boolean() });
  const text = (t: string) => ({ json: { modelVersion: 'gemma-4-31b-it', candidates: [{ content: { parts: [{ text: 'thinking...', thought: true }, { text: t }] } }] } });

  it('sends system prompt, text and inline images to generateContent and validates the JSON', async () => {
    reply = () => text('```json\n{"ok": true}\n```');
    const r = await chatJson({ role: 'deep', schema, system: 'sys', user: 'read this', images: [{ mime: 'application/pdf', data: Buffer.from('%PDF') }] });
    expect(r).toMatchObject({ ok: true, data: { ok: true }, provider: 'gemini' });
    expect(last!.path).toBe('/v1beta/models/gemma-4-31b-it:generateContent');
    expect(last!.key).toBe('test-key');
    expect(last!.body.systemInstruction.parts[0].text).toBe('sys');
    expect(last!.body.contents[0].parts[1].inlineData).toEqual({ mimeType: 'application/pdf', data: Buffer.from('%PDF').toString('base64') });
  });

  it('maps tool calls both ways and rejects calls that fail validation', async () => {
    reply = () => ({ json: { candidates: [{ content: { parts: [{ functionCall: { name: 'log_harvest_crates', args: { crates: 12 } } }] } }] } });
    const tools = toolDefinitions(['log_harvest_crates', 'verify_cold_chain_temp']);
    const r = await chatToolCall({ role: 'tools', system: 's', user: 'log 12 crates', tools, validate: (n, a) => !!validateToolCall(n, a) });
    expect(r).toMatchObject({ ok: true, data: { name: 'log_harvest_crates', arguments: { crates: 12 } } });
    const decl = last!.body.tools[0].functionDeclarations;
    expect(decl.map((d: any) => d.name)).toEqual(['log_harvest_crates', 'verify_cold_chain_temp']);
    expect(JSON.stringify(decl)).not.toContain('additionalProperties');
    expect(last!.body.toolConfig.functionCallingConfig.mode).toBe('ANY');
    reply = () => ({ json: { candidates: [{ content: { parts: [{ functionCall: { name: 'log_harvest_crates', args: { crates: -3 } } }] } }] } });
    expect((await chatToolCall({ role: 'tools', system: 's', user: 'x', tools, validate: (n, a) => !!validateToolCall(n, a) })).status).toBe('invalid_output');
  });

  it('falls back from a failing local server to hosted Gemma', async () => {
    process.env.AI_BASE_URL = 'http://127.0.0.1:9/v1'; // nothing listens on port 9
    reply = () => text('{"ok": true}');
    const r = await chatJson({ role: 'fast', schema, system: 's', user: 'u' });
    expect(r).toMatchObject({ ok: true, provider: 'gemini' });
    delete process.env.AI_BASE_URL;
  });

  it('retries a busy model, then switches to the backup model', async () => {
    const seen: string[] = [];
    reply = (path) => {
      seen.push(path);
      return path.includes('gemma-4-31b-it') ? { status: 503, json: { error: { message: 'high demand' } } } : text('{"ok": true}');
    };
    const r = await chatJson({ role: 'deep', schema, system: 's', user: 'u' });
    expect(r).toMatchObject({ ok: true, provider: 'gemini' });
    expect(seen.map((p) => p.split('/').pop())).toEqual(['gemma-4-31b-it:generateContent', 'gemma-4-31b-it:generateContent', 'gemma-4-26b-a4b-it:generateContent']);
  });

  it('keeps time for the backup model when the main model hangs', async () => {
    reply = (path) => (path.includes('gemma-4-31b-it') ? { ...text('{"ok": true}'), delay: 1000 } : text('{"ok": true}'));
    const r = await chatJson({ role: 'deep', schema, system: 's', user: 'u' });
    expect(r).toMatchObject({ ok: true, provider: 'gemini' });
    expect(r.latency_ms).toBeLessThan(300);
  });

  it('reports a rejected key and timeouts without throwing', async () => {
    reply = () => ({ status: 403, json: { error: { message: 'API key not valid' } } });
    const e = await chatJson({ role: 'fast', schema, system: 's', user: 'u' });
    expect(e.status).toBe('error');
    expect(!e.ok && e.error).toContain('403');
    reply = () => ({ ...text('{"ok":true}'), delay: 800 });
    expect((await chatJson({ role: 'fast', schema, system: 's', user: 'u' })).status).toBe('timeout');
  });

  it('probe lists which hosted Gemma models the key can use', async () => {
    reply = () => ({ json: { models: [{ name: 'models/gemma-4-26b-a4b-it' }, { name: 'models/gemma-4-31b-it' }] } });
    const p = await probe(500);
    expect(p).toMatchObject({ enabled: true, reachable: true });
    expect(p.providers[0]).toMatchObject({ provider: 'gemini', missing: [] });
  });

  it('strips JSON-schema keys the Gemini API does not accept', () => {
    expect(toGeminiSchema({ type: 'object', additionalProperties: false, properties: { a: { type: 'number', exclusiveMinimum: 0, default: 1 } }, required: ['a'] }))
      .toEqual({ type: 'object', properties: { a: { type: 'number', minimum: 0 } }, required: ['a'] });
  });
});
