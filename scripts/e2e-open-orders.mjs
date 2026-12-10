#!/usr/bin/env node
// Drives every open order through the real API, as the farmer, the courier and the customer would:
// farm finalize (dressed weight, sealed count, holding temp) -> ready for pickup -> courier claim ->
// start trip -> telemetry at the farm -> scan pickup QR -> cooler photo -> zero-touch pickup
// (manual cross-check when no AI match) -> telemetry at the customer -> proof photo -> delivered.
//
// DEV ONLY. It completes real orders in the database the server points at, and captures their
// payment holds (Stripe test mode). It refuses to run against anything but a local/LAN API.
//
//   node scripts/e2e-open-orders.mjs              # every open order
//   node scripts/e2e-open-orders.mjs 107 106      # just these order numbers
//   API=http://localhost:8081 node scripts/e2e-open-orders.mjs
//
// Needs SEED_DEMO_PASSWORD in .env (the demo accounts' password).
import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';

const env = Object.fromEntries(readFileSync(new URL('../.env', import.meta.url), 'utf8').split(/\r?\n/)
  .filter((l) => /^[A-Z0-9_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).replace(/^"|"$/g, '')]));
const API = process.env.API ?? 'http://localhost:8081';
const PASSWORD = process.env.SEED_DEMO_PASSWORD ?? env.SEED_DEMO_PASSWORD;
if (!/^https?:\/\/(localhost|127\.0\.0\.1|10\.|192\.168\.)/.test(API)) { console.error(`Refusing to run against ${API}: dev only`); process.exit(2); }
if (!PASSWORD) { console.error('Set SEED_DEMO_PASSWORD'); process.exit(2); }
const only = process.argv.slice(2).map(Number).filter(Boolean);

// 1x1 JPEG: the upload service sniffs real image bytes.
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64');
const WORKERS = ['marcus', 'ana', 'ray'];

const sessions = {};
// The auth limit is 10 logins a minute per IP: each demo account signs in once and is reused.
const ACCOUNTS = ['sam', 'lea', 'jordan', 'marcus', 'ana', 'ray'];
let ids;
async function whoIs(userId) {
  if (!ids) { ids = {}; for (const a of ACCOUNTS) { try { const me = await call(a, 'GET', '/api/me'); ids[me.user?.id ?? me.id] = a; } catch { /* account missing */ } } }
  return ids[userId];
}
async function login(who) {
  if (sessions[who]) return sessions[who];
  const r = await fetch(`${API}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: `${who}@demo.harvestrun.app`, password: PASSWORD }) });
  const j = await r.json();
  if (!r.ok) throw new Error(`login ${who}: ${j.error?.message ?? r.status}`);
  return (sessions[who] = j.access_token);
}
async function call(who, method, path, body, extra = {}) {
  const headers = { authorization: `Bearer ${await login(who)}`, ...(extra.headers ?? {}) };
  let payload;
  if (extra.raw) { payload = extra.raw; headers['content-type'] = 'image/jpeg'; }
  else if (body !== undefined) { payload = JSON.stringify(body); headers['content-type'] = 'application/json'; }
  const r = await fetch(`${API}${path}`, { method, headers, body: payload });
  const text = await r.text();
  let j; try { j = text ? JSON.parse(text) : null; } catch { j = text; }
  if (!r.ok) { const e = new Error(`${who} ${method} ${path} -> ${r.status}: ${j?.error?.message ?? text.slice(0, 200)}`); e.status = r.status; throw e; }
  return j;
}
const upload = (who, kind) => call(who, 'POST', `/api/uploads?kind=${kind}`, undefined, { raw: JPEG }).then((u) => u.id);

/** Runs one order from wherever it is to delivered. Returns the steps with pass/fail. */
async function drive(summary, farmer) {
  const steps = [];
  const step = async (name, fn) => {
    try { const out = await fn(); steps.push({ name, ok: true, note: typeof out === 'string' ? out : '' }); return out; }
    catch (e) { steps.push({ name, ok: false, note: e.message }); throw e; }
  };
  const id = summary.id;
  let o = await call(farmer, 'GET', `/api/orders/${id}`);
  try {
    // --- Farm ---
    if (o.status === 'pending') o = await step('farm: start preparing', () => call(farmer, 'POST', `/api/orders/${id}/start-prep`).then(() => call(farmer, 'GET', `/api/orders/${id}`)));
    if (o.status === 'preparing') {
      const weighed = o.items.filter((i) => i.is_variable_weight || i.est_dressed_weight_lbs != null);
      const weights = weighed.map((i) => ({ order_item_id: i.id, final_weight_lbs: Number(i.est_dressed_weight_lbs ?? i.estimated_weight_lbs) }));
      o = await step(`farm: finalize (${weighed.length} weighed line(s), 1 sealed, 36°F) + mint QR`, () => call(farmer, 'POST', `/api/orders/${id}/ready`,
        { weights, package_count: o.requires_livestock_hauler ? o.items.length : 1, ...(o.requires_cold_chain ? { farmer_verified_temp_f: 36 } : {}) },
        { headers: { 'idempotency-key': `e2e-ready-${id}` } }).then(() => call(farmer, 'GET', `/api/orders/${id}`)));
    }
    if (o.status !== 'ready_for_pickup' && o.status !== 'in_transit') throw new Error(`unexpected status ${o.status}`);
    const qr = (await call(farmer, 'GET', `/api/orders/${id}`)).pickup_qr_token;

    // --- Courier ---
    let worker = o.driver_id ? null : undefined;
    if (o.driver_id) {
      worker = (await whoIs(o.driver_id)) ?? null;
      if (!worker) throw new Error('claimed by a courier outside the demo accounts');
      steps.push({ name: `courier: already claimed by ${worker}`, ok: true, note: '' });
    } else {
      const reasons = [];
      for (const w of WORKERS) {
        try { await call(w, 'POST', `/api/orders/${id}/claim`); worker = w; break; } catch (e) { reasons.push(`${w}: ${e.message.split(': ').slice(1).join(': ')}`); }
      }
      if (!worker) await step('courier: claim', () => { throw new Error(reasons.join(' | ')); });
      steps.push({ name: `courier: claim (${worker})`, ok: true, note: '' });
    }
    const full = await call(worker, 'GET', `/api/orders/${id}`);
    if (full.status === 'ready_for_pickup') {
      await step('courier: start trip', () => call(worker, 'POST', `/api/orders/${id}/start-trip`).then(() => ''));
      await step('courier: GPS ping at the farm (teleport)', () => call(worker, 'POST', '/api/v1/telemetry', { ...full.farm_location, accuracy_m: 5, speed_mph: 25, order_id: id }).then(() => ''));
      const scan = await step('courier: scan pickup QR -> sealed manifest', () => call(worker, 'POST', '/api/v1/orders/scan-qr', { qr_token: qr, order_id: id }));
      const m = scan.manifest;
      const photo = await step('courier: cooler/trailer photo upload', () => upload(worker, 'cooler_pickup'));
      const manual = Object.fromEntries(scan.checks.map((c) => [c.key, true]));
      const legacyTemp = m.requires_cold_chain && m.farmer_verified_temp_f == null;
      await step(`courier: zero-touch pickup (manual cross-check${legacyTemp ? ', courier cooler reading 36°F for a pre-manifest order' : ''})`, () =>
        call(worker, 'POST', `/api/orders/${id}/pickup`, { qr_token: qr, cooler_photo_upload_id: photo, manual_checks: manual, ...(legacyTemp ? { temperature_f: 36 } : {}) }).then((r) => r.status));
    }
    await step('courier: en route, GPS ping at the customer (teleport)', () => call(worker, 'POST', '/api/v1/telemetry', { ...full.delivery_location, accuracy_m: 5, speed_mph: 20, order_id: id }).then((r) => `eta ${r.eta_minutes ?? '?'} min`));
    const proof = await step('courier: proof-of-delivery photo upload', () => upload(worker, 'delivery_proof'));
    await step('courier: deliver', () => call(worker, 'POST', `/api/orders/${id}/deliver`, { photo_upload_id: proof }).then((r) => r.status));

    // --- Customer and farm see it ---
    const cust = await step('customer: sees delivered', async () => {
      const c = await whoIs(o.customer_id);
      if (!c) throw new Error('the customer is not one of the demo accounts');
      const v = await call(c, 'GET', `/api/orders/${id}`);
      if (!v.viewer?.is_customer || v.status !== 'delivered') throw new Error(`customer sees ${v.status}`);
      return `${c}: delivered, charged ${(v.captured_amount_cents / 100).toFixed(2)} USD`;
    });
    await step('farm: sees delivered', async () => { const v = await call(farmer, 'GET', `/api/orders/${id}`); if (v.status !== 'delivered') throw new Error(v.status); return ''; });
    return { steps, ok: true, cust };
  } catch (e) {
    if (!steps.some((s) => !s.ok)) steps.push({ name: 'run', ok: false, note: e.message });
    return { steps, ok: false };
  }
}

const farmers = ['sam', 'lea'];
const results = [];
for (const f of farmers) {
  const list = await call(f, 'GET', '/api/farm/orders?status=pending,preparing,ready_for_pickup,in_transit');
  for (const o of list) {
    if (only.length && !only.includes(Number(o.order_number))) continue;
    console.log(`\n#${o.order_number} · ${o.farm_name} · ${o.customer_name} · ${o.status}`);
    const r = await drive(o, f);
    for (const s of r.steps) console.log(`  ${s.ok ? 'PASS' : 'FAIL'}  ${s.name}${s.note ? `  (${s.note})` : ''}`);
    results.push({ n: o.order_number, ok: r.ok });
  }
}
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} orders delivered end to end${results.some((r) => !r.ok) ? `; failed: ${results.filter((r) => !r.ok).map((r) => `#${r.n}`).join(', ')}` : ''}`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
