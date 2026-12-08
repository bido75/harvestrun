// Customer card saving in Stripe mode when the checkout.session.completed webhook never arrives
// (local dev without `stripe listen`, or a wrong STRIPE_WEBHOOK_SECRET). Stripe calls are stubbed at the
// provider boundary; everything else runs against the real test database.
import { beforeAll, describe, expect, it, vi } from 'vitest';

const stripeStub = vi.hoisted(() => ({
  session: null as null | { mode: string; userId: string | null; customerId: string | null; paymentMethod: string | null },
  newest: null as string | null,
}));

vi.mock('@/server/providers/payments', async (orig) => ({
  ...(await orig<typeof import('@/server/providers/payments')>()),
  provider: () => 'stripe' as const,
  setupSessionResult: vi.fn(async () => stripeStub.session),
  newestCard: vi.fn(async () => stripeStub.newest),
  describePaymentMethod: vi.fn(async (pm: string) => `Visa •••• ${pm.slice(-4)}`),
}));

import * as authRoute from '@/app/api/auth/[action]+api';
import * as onboardingRoute from '@/app/api/onboarding/[step]+api';
import * as meRoute from '@/app/api/me+api';
import { call, sql } from './helpers';

async function signUp() {
  const email = `card-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
  const r = await call(authRoute.POST, 'POST', '/api/auth/signup', { params: { action: 'signup' }, body: { email, password: 'long-enough-password-1', full_name: 'Card Tester', roles: ['customer'] } });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  const me = await call(meRoute.GET, 'GET', '/api/me', { token: r.json.access_token });
  return { token: r.json.access_token as string, id: me.json.user.id as string };
}
const refresh = (token: string, body: unknown = {}) =>
  call(onboardingRoute.POST, 'POST', '/api/onboarding/payment-method-refresh', { token, params: { step: 'payment-method-refresh' }, body });

let pat: { token: string; id: string };
let other: { token: string; id: string };
beforeAll(async () => {
  pat = await signUp();
  other = await signUp();
  await sql('update users set stripe_customer_id = $2 where id = $1', [pat.id, 'cus_test_pat']);
  await sql('update users set stripe_customer_id = $2 where id = $1', [other.id, 'cus_test_other']);
});

describe('saving a customer card without the webhook', () => {
  it('saves the card from the returned Checkout session', async () => {
    stripeStub.session = { mode: 'setup', userId: pat.id, customerId: 'cus_test_pat', paymentMethod: 'pm_card_4242' };
    const r = await refresh(pat.token, { session_id: 'cs_test_abc123' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.onboarding.customer.steps.payment_method).toBe(true);
    expect(r.json.onboarding.customer.payment_method_label).toBe('Visa •••• 4242');
    const [p] = await sql('select default_payment_method from customer_profiles where user_id = $1', [pat.id]);
    expect(p.default_payment_method).toBe('pm_card_4242');
  });

  it("refuses another account's Checkout session", async () => {
    stripeStub.session = { mode: 'setup', userId: pat.id, customerId: 'cus_test_pat', paymentMethod: 'pm_card_4242' };
    const r = await refresh(other.token, { session_id: 'cs_test_abc123' });
    expect(r.status).toBe(403);
    const rows = await sql('select default_payment_method from customer_profiles where user_id = $1', [other.id]);
    expect(rows[0]?.default_payment_method ?? null).toBeNull();
  });

  it('without a session id, picks up the newest card on the Stripe customer', async () => {
    stripeStub.newest = 'pm_card_1881';
    const r = await refresh(other.token);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.onboarding.customer.steps.payment_method).toBe(true);
    expect(r.json.onboarding.customer.payment_method_label).toBe('Visa •••• 1881');
  });

  it('rejects a malformed session id', async () => {
    const r = await refresh(pat.token, { session_id: 'https://evil.example' });
    expect(r.status).toBe(400);
  });
});
