import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as authRoute from '@/app/api/auth/[action]+api';
import * as onboarding from '@/app/api/onboarding/[step]+api';
import * as farms from '@/app/api/farms+api';
import * as farmDetail from '@/app/api/farms/[id]+api';
import * as farmItems from '@/app/api/farms/[id]/items+api';
import * as farmAnimals from '@/app/api/farms/[id]/animals+api';
import * as animalRoute from '@/app/api/animals/[id]+api';
import * as quoteRoute from '@/app/api/quote+api';
import * as orders from '@/app/api/orders+api';
import * as orderAction from '@/app/api/orders/[id]/[action]+api';
import * as feed from '@/app/api/worker/feed+api';
import { LIVESTOCK, processingFeeCents } from '@/domain/pricing';
import { pool } from '@/server/db';
import { call, IDS, SEAL, PASSWORD, SHEPHERD, sql } from './helpers';

const G104 = 'c0000000-0000-4000-8000-000000000010';
const G108 = 'c0000000-0000-4000-8000-000000000011';
const L202 = 'c0000000-0000-4000-8000-000000000012';
const T: Record<string, string> = {};
async function login(who: string) {
  const r = await call(authRoute.POST, 'POST', '/api/auth/login', { params: { action: 'login' }, body: { email: `${who}@demo.harvestrun.app`, password: PASSWORD } });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r.json.access_token as string;
}
let n = 0;
const place = (body: object, token = T.jordan) => call(orders.POST, 'POST', '/api/orders', { token, headers: { 'idempotency-key': `livestock-${Date.now()}-${n++}` }, body });
const act = (action: string, id: string, token: string, body: unknown = {}) => call(orderAction.POST, 'POST', `/api/orders/${id}/${action}`, { token, params: { id, action }, body });
const butcher = (item_id: string, extra: object = {}) => ({
  farm_id: IDS.shepherd, mode: 'express_delivery', lines: [{ item_id, quantity: 1 }], address_id: IDS.jordanHome, tip_cents: 500,
  livestock: { fulfillment: 'butcher_delivery', bill_of_sale_accepted: true, cut_sheets: [{ item_id, cuts: ['curry_stew_cubes'], keep_offal: true, notes: null }] }, ...extra,
});
const detail = (token: string) => call(farmDetail.GET, 'GET', `/api/farms/${IDS.shepherd}`, { token, params: { id: IDS.shepherd } });

beforeAll(async () => {
  for (const who of ['jordan', 'sam', 'lea', 'marcus', 'ray']) T[who] = await login(who);
  const pm = await call(onboarding.POST, 'POST', '/api/onboarding/payment-method', { token: T.jordan, params: { step: 'payment-method' }, body: { return_path: '/customer' } });
  expect(pm.status, JSON.stringify(pm.json)).toBe(200);
});
afterAll(async () => { await pool().end(); });

describe('live livestock in the marketplace', () => {
  it('lists individual animals by ear tag under the Live Livestock filter', async () => {
    const r = await call(farms.GET, 'GET', '/api/farms', { token: T.jordan, query: { lat: 39.6068, lng: -75.8333, radius_miles: 25, category: 'livestock' } });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.map((f: any) => f.id)).toEqual([IDS.shepherd]);
    const animals = r.json[0].items.filter((i: any) => i.animal);
    expect(animals.map((i: any) => i.animal.ear_tag).sort()).toEqual(['G-104', 'G-108', 'L-202']); // G-099 is being butchered for Jordan
    const g104 = animals.find((i: any) => i.animal.ear_tag === 'G-104');
    expect(g104.unit_price_cents).toBe(25500);
    expect(g104.animal.live_weight_lbs).toBe(68);
    expect(g104.animal.est_dressed_weight_lbs).toBe(32);
    expect(r.json[0].badges).toContain('Custom-Exempt Live Animal Eligible');
  });

  it('prices butchering on the estimated dressed weight and holds 15% of the per-lb part', async () => {
    const q = await call(quoteRoute.POST, 'POST', '/api/quote', { token: T.jordan, body: butcher(G104) });
    expect(q.status, JSON.stringify(q.json)).toBe(200);
    expect(q.json.processing_fee_cents).toBe(processingFeeCents(32)); // $45 + 32 lb × $1.50
    expect(q.json.subtotal_cents).toBe(25500 + 4500 + 4800);
    expect(q.json.hold_buffer_cents).toBe(720 + 43); // 15% of $48, plus its 6% service fee
    expect(q.json.requires_cold_chain).toBe(true);
    expect(q.json.livestock_fulfillment).toBe('butcher_delivery');
  });

  it('requires a fulfillment choice, a cut sheet and the bill of sale', async () => {
    const bare = { farm_id: IDS.shepherd, mode: 'express_delivery', lines: [{ item_id: G104, quantity: 1 }], address_id: IDS.jordanHome, tip_cents: 0 };
    expect((await call(quoteRoute.POST, 'POST', '/api/quote', { token: T.jordan, body: bare })).status).toBe(422);
    const noSheet = await call(quoteRoute.POST, 'POST', '/api/quote', { token: T.jordan, body: { ...bare, livestock: { fulfillment: 'butcher_delivery', bill_of_sale_accepted: true, cut_sheets: [] } } });
    expect(noSheet.status).toBe(422);
    expect(noSheet.json.error.message).toMatch(/cut sheet/);
    const noBill = await call(quoteRoute.POST, 'POST', '/api/quote', { token: T.jordan, body: { ...bare, livestock: { fulfillment: 'live_pickup', bill_of_sale_accepted: false, cut_sheets: [] } } });
    expect(noBill.status).toBe(400);
    const two = await call(quoteRoute.POST, 'POST', '/api/quote', { token: T.jordan, body: { ...butcher(G104), lines: [{ item_id: G104, quantity: 2 }] } });
    expect(two.status).toBe(422);
  });

  let butchered: any;
  it('locks the ear tag to the buyer and records the bill of sale before slaughter', async () => {
    const r = await place(butcher(G104));
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    butchered = r.json;
    expect(butchered.livestock_fulfillment).toBe('butcher_delivery');
    expect(butchered.bill_of_sale.ear_tags).toEqual(['G-104']);
    expect(butchered.bill_of_sale.statement).toMatch(/Jordan Rivera .* #G-104 .* before slaughter/);
    expect(butchered.items[0].ear_tag).toBe('G-104');
    expect(butchered.items[0].cut_sheet.cuts).toEqual(['curry_stew_cubes']);
    const [a] = await sql('select status, reserved_order_id from livestock_animals where item_id = $1', [G104]);
    expect(a).toEqual({ status: 'reserved', reserved_order_id: butchered.id });
    const d = await detail(T.jordan);
    expect(d.json.items.some((i: any) => i.id === G104)).toBe(false);
    // A second buyer for the same animal is refused.
    const again = await place(butcher(G104));
    expect(again.status).toBe(409);
    expect(again.json.error.message).toMatch(/#G-104 was just reserved/);
  });

  it('bills the real dressed weight (capped at the hold), marks the animal sold and mints the QR', async () => {
    expect((await act('start-prep', butchered.id, T.sam)).status).toBe(200);
    expect((await sql('select status from livestock_animals where item_id = $1', [G104]))[0].status).toBe('in_processing');
    const line = butchered.items[0];
    expect((await act('ready', butchered.id, T.sam, { ...SEAL, weights: [] })).status).toBe(422);
    const ok = await act('ready', butchered.id, T.sam, { ...SEAL, weights: [{ order_item_id: line.id, final_weight_lbs: 40 }] });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    const fee = processingFeeCents(36.8); // 32 lb + 15% cap
    expect(ok.json.order.subtotal_cents).toBe(25500 + fee);
    expect(ok.json.captured_cents).toBeLessThanOrEqual(butchered.authorized_amount_cents);
    expect(ok.json.order.items[0].final_dressed_weight_lbs).toBe(40);
    expect(ok.json.order.pickup_qr_token).toBeTruthy();
    expect((await sql('select status from livestock_animals where item_id = $1', [G104]))[0].status).toBe('sold');
  });

  let live: any;
  it('hauls a live animal on demand only, with the hauler surcharge', async () => {
    const body = { farm_id: IDS.shepherd, mode: 'scheduled_batch', lines: [{ item_id: G108, quantity: 1 }], address_id: IDS.jordanHome, tip_cents: 800,
      livestock: { fulfillment: 'live_pickup', bill_of_sale_accepted: true, cut_sheets: [] } };
    expect((await place(body)).status).toBe(422);
    const mixed = await place({ ...body, mode: 'express_delivery', lines: [{ item_id: G108, quantity: 1 }, { item_id: IDS.goat, quantity: 1 }] });
    expect(mixed.status).toBe(422);
    const r = await place({ ...body, mode: 'express_delivery' });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    live = r.json;
    expect(live.pick_fee_cents).toBe(LIVESTOCK.LIVE_HAUL_FEE_CENTS);
    expect(live.requires_livestock_hauler).toBe(true);
    expect(live.requires_cold_chain).toBe(false);
    expect(live.subtotal_cents).toBe(28000);
  });

  it('only offers live transport to a worker with a verified pickup truck', async () => {
    expect((await act('ready', live.id, T.sam, { ...SEAL, weights: [] })).status).toBe(200);
    const f = await call(feed.GET, 'GET', '/api/worker/feed', { token: T.marcus, query: SHEPHERD });
    const gig = f.json.available.find((g: any) => g.id === live.id);
    expect(gig.blocked_reason).toMatch(/pickup truck/);
    expect(gig.ear_tags).toEqual(['G-108']);
    // Marcus may also be at his 3-delivery limit from other suites, so assert only that the claim is refused,
    // then hit the DB guard directly: it refuses an SUV driver regardless of the API path.
    expect((await act('claim', live.id, T.marcus)).status).not.toBe(200);
    await expect(sql('update orders set driver_id = $2 where id = $1', [live.id, IDS.marcus])).rejects.toThrow(/pickup truck/);
    expect((await sql('select driver_id from orders where id = $1', [live.id]))[0].driver_id).toBeNull();
    const rf = await call(feed.GET, 'GET', '/api/worker/feed', { token: T.ray, query: SHEPHERD });
    expect(rf.json.available.find((g: any) => g.id === live.id).blocked_reason).toBeNull();
    const c = await act('claim', live.id, T.ray);
    expect(c.status, JSON.stringify(c.json)).toBe(200);
  });

  it('puts an unprocessed animal back on the pasture when the order is cancelled', async () => {
    const r = await place({ farm_id: IDS.shepherd, mode: 'express_delivery', lines: [{ item_id: L202, quantity: 1 }], address_id: IDS.jordanHome, tip_cents: 0,
      livestock: { fulfillment: 'live_pickup', bill_of_sale_accepted: true, cut_sheets: [] } });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const c = await act('cancel', r.json.id, T.sam, { reason: 'Animal went lame' });
    expect(c.status, JSON.stringify(c.json)).toBe(200);
    const [a] = await sql('select la.status, la.reserved_order_id, i.stock_quantity from livestock_animals la join inventory_items i on i.id = la.item_id where la.item_id = $1', [L202]);
    expect(a).toEqual({ status: 'available', reserved_order_id: null, stock_quantity: 1 });
  });
});

describe('herd manager', () => {
  let id: string;
  it('lists a new animal, priced per lb of live weight', async () => {
    const body = { ear_tag: 'g-200', species: 'goat', breed: 'Nubian', sex: 'Wether', age_months: 10, live_weight_lbs: 80, price_basis: 'per_lb_live', price_cents: 385,
      slaughter_path: 'custom_exempt', allows_butcher_delivery: true, allows_live_pickup: false };
    const r = await call(farmAnimals.POST, 'POST', `/api/farms/${IDS.shepherd}/animals`, { token: T.sam, params: { id: IDS.shepherd }, body });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    id = r.json.id;
    expect(r.json.category).toBe('livestock');
    expect(r.json.unit_price_cents).toBe(30800); // 80 lb × $3.85
    expect(r.json.animal.ear_tag).toBe('G-200');
    expect(r.json.animal.est_dressed_weight_lbs).toBe(37.6);
    const dup = await call(farmAnimals.POST, 'POST', `/api/farms/${IDS.shepherd}/animals`, { token: T.sam, params: { id: IDS.shepherd }, body });
    expect(dup.status).toBe(409);
    // Another farmer cannot list on Shepherd Farms or edit its animals.
    expect((await call(farmAnimals.POST, 'POST', `/api/farms/${IDS.shepherd}/animals`, { token: T.lea, params: { id: IDS.shepherd }, body: { ...body, ear_tag: 'X-1' } })).status).toBe(404);
    expect((await call(animalRoute.PATCH, 'PATCH', `/api/animals/${id}`, { token: T.lea, params: { id }, body: { status: 'reserved' } })).status).toBe(404);
  });

  it('toggles Available / Reserved / In processing and hides non-available animals from buyers', async () => {
    const r = await call(animalRoute.PATCH, 'PATCH', `/api/animals/${id}`, { token: T.sam, params: { id }, body: { status: 'reserved' } });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect((await detail(T.jordan)).json.items.some((i: any) => i.id === id)).toBe(false);
    expect((await detail(T.sam)).json.items.find((i: any) => i.id === id).animal.status).toBe('reserved');
    expect((await call(animalRoute.PATCH, 'PATCH', `/api/animals/${id}`, { token: T.sam, params: { id }, body: { status: 'available' } })).status).toBe(200);
    expect((await detail(T.jordan)).json.items.some((i: any) => i.id === id)).toBe(true);
  });

  it('refuses a manual status change on an animal tied to an order, and generic item edits for animals', async () => {
    const g099 = 'c0000000-0000-4000-8000-000000000013';
    expect((await call(animalRoute.PATCH, 'PATCH', `/api/animals/${g099}`, { token: T.sam, params: { id: g099 }, body: { status: 'available' } })).status).toBe(409);
    const item = await call(farmItems.POST, 'POST', `/api/farms/${IDS.shepherd}/items`, { token: T.sam, params: { id: IDS.shepherd },
      body: { name: 'Goat', category: 'livestock', unit: 'each', unit_price_cents: 100, is_variable_weight: false, prep_lead_minutes: 0, stock_quantity: 1, is_available: true } });
    expect(item.status).toBe(422);
  });
});
