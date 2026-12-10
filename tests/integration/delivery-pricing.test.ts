// Delivery pricing engine end to end: checkout options and peak badge, the pricing snapshot on the
// order, and the guarantee top-up booked in the ledger with every cent accounted for.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as adminRoute from '@/app/api/admin/[view]+api';
import * as authRoute from '@/app/api/auth/[action]+api';
import * as onboarding from '@/app/api/onboarding/[step]+api';
import * as orders from '@/app/api/orders+api';
import * as quoteRoute from '@/app/api/quote+api';
import { calculateCustomerDeliveryFee } from '@/domain/delivery-pricing';
import { asService, pool } from '@/server/db';
import { writeOrderLedger } from '@/server/services/settlement';
import { call, IDS, PASSWORD, sql, enableTwoStep, resetTwoStep } from './helpers';

let jordan = '';
const T: Record<string, string> = {};
const login = async (who: string) => (await call(authRoute.POST, 'POST', '/api/auth/login', { params: { action: 'login' }, body: { email: `${who}@demo.harvestrun.app`, password: PASSWORD } })).json.access_token as string;
const adminGet = (view: string, token: string) => call(adminRoute.GET, 'GET', `/api/admin/${view}`, { token, params: { view } });
const adminPost = (view: string, token: string, body: unknown) => call(adminRoute.POST, 'POST', `/api/admin/${view}`, { token, params: { view }, body });
const goatOrder = (mode: string) => ({ farm_id: IDS.shepherd, mode, lines: [{ item_id: IDS.goat, quantity: 1 }], address_id: IDS.jordanHome, tip_cents: 500 });

afterAll(() => resetTwoStep());
beforeAll(async () => {
  const r = await call(authRoute.POST, 'POST', '/api/auth/login', { params: { action: 'login' }, body: { email: 'jordan@demo.harvestrun.app', password: PASSWORD } });
  jordan = r.json.access_token;
  const pm = await call(onboarding.POST, 'POST', '/api/onboarding/payment-method', { token: jordan, params: { step: 'payment-method' }, body: { return_path: '/customer' } });
  expect(pm.status, JSON.stringify(pm.json)).toBe(200);
  for (const who of ['admin', 'dispatch', 'support', 'compliance']) T[who] = await login(who);
  for (const who of ['admin', 'dispatch', 'support', 'compliance']) await enableTwoStep(T[who] = await login(who));
});
afterAll(async () => {
  await sql("update pricing_zone_flags set adverse_weather = false where zone = 'default'");
  await pool().end();
});

describe('checkout pricing', () => {
  it('quotes side-by-side batch and express fees from the engine', async () => {
    const q = await call(quoteRoute.POST, 'POST', '/api/quote', { token: jordan, body: goatOrder('express_delivery') });
    expect(q.status, JSON.stringify(q.json)).toBe(200);
    const m = q.json.pricing.multiplier;
    expect(m).toBeGreaterThanOrEqual(1);
    expect(m).toBeLessThanOrEqual(1.5);
    expect(q.json.delivery_fee_cents).toBe(calculateCustomerDeliveryFee({ mode: 'express_delivery', miles: q.json.distance_miles, multiplier: m }));
    const batch = q.json.delivery_options.find((o: any) => o.mode === 'scheduled_batch');
    const express = q.json.delivery_options.find((o: any) => o.mode === 'express_delivery');
    expect(batch).toMatchObject({ multiplier: 1, is_peak: false });
    expect(batch.delivery_fee_cents).toBeGreaterThanOrEqual(699);
    expect(express.delivery_fee_cents).toBe(q.json.delivery_fee_cents);
    expect(batch.delivery_fee_cents).toBeLessThan(express.delivery_fee_cents);
  });

  it('adverse weather raises on-demand pricing (peak badge) but never the batch fee', async () => {
    await sql("update pricing_zone_flags set adverse_weather = true where zone = 'default'");
    try {
      const q = await call(quoteRoute.POST, 'POST', '/api/quote', { token: jordan, body: goatOrder('express_delivery') });
      expect(q.json.pricing.is_peak).toBe(true);
      expect(q.json.pricing.multiplier).toBeGreaterThanOrEqual(1.1);
      expect(q.json.pricing.breakdown.weatherBonus).toBe(0.1);
      expect(q.json.delivery_options.find((o: any) => o.mode === 'express_delivery').is_peak).toBe(true);
      const b = await call(quoteRoute.POST, 'POST', '/api/quote', { token: jordan, body: goatOrder('scheduled_batch') });
      expect(b.json.pricing).toMatchObject({ multiplier: 1, is_peak: false });
    } finally {
      await sql("update pricing_zone_flags set adverse_weather = false where zone = 'default'");
    }
  });

  it('snapshots the multiplier and driver guarantee on the order', async () => {
    const r = await call(orders.POST, 'POST', '/api/orders', { token: jordan, body: goatOrder('express_delivery'), headers: { 'idempotency-key': `pricing-${Date.now()}` } });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    const [o] = await sql(`select pricing_multiplier::float8 as m, delivery_fee_cents, distance_miles::float8 as miles, driver_base_guarantee_cents,
                                  driver_rush_bonus_cents, est_route_minutes from orders where id = $1`, [r.json.id]);
    expect(o.delivery_fee_cents).toBe(calculateCustomerDeliveryFee({ mode: 'express_delivery', miles: o.miles, multiplier: o.m }));
    expect(o.est_route_minutes).toBeGreaterThan(10);
    // Never below $18/hr of the estimated active time.
    expect(o.driver_base_guarantee_cents).toBeGreaterThanOrEqual(Math.round((o.est_route_minutes / 60) * 1800));
    expect(o.driver_rush_bonus_cents).toBe(o.m > 1 ? 300 : 0);
  });
});

describe('guarantee settlement', () => {
  it('tops the driver up to the guarantee, books it as a platform cost, and balances to the captured total', async () => {
    const id = 'e7000000-0000-4000-8000-000000000001';
    await sql(`do $$ begin set local session_replication_role = replica;
      insert into orders (id, customer_id, farm_id, driver_id, status, mode, delivery_address, delivery_location, subtotal_cents, delivery_fee_cents, service_fee_cents,
                          tip_cents, authorized_amount_cents, captured_amount_cents, distance_miles, distance_source, delivered_at, driver_base_guarantee_cents,
                          scheduled_window_start, scheduled_window_end)
      values ('${id}', '${IDS.jordan}', '${IDS.shepherd}', '${IDS.marcus}', 'delivered', 'scheduled_batch', '1 Test Rd, Elkton, MD', 'SRID=4326;POINT(-75.8 39.6)',
              2500, 757, 150, 300, 3707, 3707, 9, 'estimate', now(), 1500, now() - interval '3 hours', now());
      insert into payments (order_id, payer_id, provider, status, amount_authorized_cents, amount_captured_cents)
      values ('${id}', '${IDS.jordan}', 'ledger', 'succeeded', 3707, 3707);
    end $$`);
    await asService((c) => writeOrderLedger(c, id));
    const rows = await sql('select user_id, kind, amount_cents from payout_ledger where order_id = $1', [id]);
    const by = (k: string) => rows.find((r: any) => r.kind === k)?.amount_cents ?? 0;
    expect(by('delivery_fee')).toBe(1500);          // guarantee, not the $7.57 fee
    expect(by('tip')).toBe(300);                    // 100% of the tip
    expect(by('driver_guarantee_topup')).toBe(-(1500 - 757));
    const commission = Math.round(2500 * Number((await sql('select payout_commission_rate from farms where id = $1', [IDS.shepherd]))[0].payout_commission_rate));
    expect(by('platform_commission')).toBe(commission);
    expect(by('farmer_payout') + by('delivery_fee') + by('tip') + by('platform_commission') + by('platform_service_fee') + by('driver_guarantee_topup')).toBe(3707);
  });
});

describe('admin bad-weather switch', () => {
  const quote = () => call(quoteRoute.POST, 'POST', '/api/quote', { token: jordan, body: goatOrder('express_delivery') });

  it('shows the switch, the rush window and each farm\'s live multiplier to dispatch viewers', async () => {
    const r = await adminGet('pricing', T.support); // support agents can view dispatch
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.weather.adverse_weather).toBe(false);
    expect(r.json.rates.weather_bonus).toBe(0.1);
    expect(r.json.farms.some((f: any) => f.farm_id === IDS.shepherd)).toBe(true);
    expect((await adminGet('pricing', T.compliance)).status).toBe(403); // no dispatch access
  });

  it('only Dispatch Ops / Super Admin can change it, and a reason code is required', async () => {
    expect((await adminPost('pricing-weather', T.support, { on: true, reason_code: 'heavy_rain' })).status).toBe(403);
    expect((await adminPost('pricing-weather', T.dispatch, { on: true, reason_code: 'not_a_reason' })).status).toBe(422);
    expect((await adminPost('pricing-weather', T.dispatch, { on: true, reason_code: 'conditions_cleared' })).status).toBe(422);
  });

  it('turning it on surcharges on-demand quotes, is audited, and turning it off restores pricing', async () => {
    const before = (await quote()).json;
    const on = await adminPost('pricing-weather', T.dispatch, { on: true, hours: 6, reason_code: 'heavy_rain', note: 'NWS flood watch' });
    expect(on.status, JSON.stringify(on.json)).toBe(200);
    expect(on.json.weather).toMatchObject({ adverse_weather: true, note: 'NWS flood watch', updated_by_name: expect.any(String) });
    expect(Date.parse(on.json.weather.expires_at) - Date.now()).toBeGreaterThan(5.9 * 3_600_000);
    expect(on.json.farms.find((f: any) => f.farm_id === IDS.shepherd).breakdown.weatherBonus).toBe(0.1);

    const during = (await quote()).json;
    expect(during.pricing.breakdown.weatherBonus).toBe(0.1);
    expect(during.pricing.is_peak).toBe(true);
    expect(during.delivery_fee_cents).toBeGreaterThan(before.delivery_fee_cents);

    const [log] = await sql("select action_type, reason_code, new_state from admin_audit_logs where target_type = 'pricing_zone' order by id desc limit 1");
    expect(log).toMatchObject({ action_type: 'pricing.weather_on', reason_code: 'heavy_rain', new_state: { adverse_weather: true } });

    const off = await adminPost('pricing-weather', T.dispatch, { on: false, reason_code: 'conditions_cleared' });
    expect(off.status).toBe(200);
    expect(off.json.weather.adverse_weather).toBe(false);
    expect((await quote()).json.delivery_fee_cents).toBe(before.delivery_fee_cents);
  });

  it('an expired switch stops surcharging on its own', async () => {
    expect((await adminPost('pricing-weather', T.admin, { on: true, hours: 1, reason_code: 'snow_ice' })).status).toBe(200);
    await sql("update pricing_zone_flags set expires_at = now() - interval '1 minute' where zone = 'default'");
    expect((await quote()).json.pricing.breakdown?.weatherBonus ?? 0).toBe(0);
    expect((await adminGet('pricing', T.admin)).json.weather.adverse_weather).toBe(false);
  });
});
