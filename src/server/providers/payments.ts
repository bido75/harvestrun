// Payments: Stripe (test or live keys) with manual-capture PaymentIntents, Connect Express
// transfers and webhooks; or the built-in "ledger" provider when no Stripe key is configured.
// The ledger provider keeps the exact same state machine in Postgres but moves no real money.
import Stripe from 'stripe';
import { randomBytes } from 'node:crypto';
import { env } from '../env';
import { HttpError } from '../errors';

export type Provider = 'stripe' | 'ledger';
export const provider = (): Provider => (env.stripeSecretKey ? 'stripe' : 'ledger');

let client: Stripe | null = null;
export function stripe(): Stripe {
  if (!env.stripeSecretKey) throw new HttpError(503, 'Stripe is not configured', 'stripe_unconfigured');
  client ??= new Stripe(env.stripeSecretKey, { maxNetworkRetries: 2, appInfo: { name: 'HarvestRun' } });
  return client;
}

const ledgerId = (prefix: string) => `ledger_${prefix}_${randomBytes(9).toString('base64url')}`;

export interface AuthorizeResult {
  provider: Provider;
  intentId: string;
  status: 'requires_capture' | 'requires_action' | 'requires_payment_method' | 'succeeded' | 'processing';
  clientSecret?: string | null;
}

/** Customer card hold with manual capture (orders). */
export async function authorizeHold(p: {
  amountCents: number;
  customerId: string | null;
  paymentMethod: string | null;
  description: string;
  metadata: Record<string, string>;
  idempotencyKey: string;
}): Promise<AuthorizeResult> {
  if (provider() === 'ledger') return { provider: 'ledger', intentId: ledgerId('pi'), status: 'requires_capture' };
  if (!p.customerId || !p.paymentMethod) throw new HttpError(402, 'Add a payment method before placing an order', 'payment_method_required');
  const pi = await stripe().paymentIntents.create(
    {
      amount: p.amountCents,
      currency: 'usd',
      customer: p.customerId,
      payment_method: p.paymentMethod,
      capture_method: 'manual',
      confirm: true,
      off_session: false,
      description: p.description,
      metadata: p.metadata,
      automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
    },
    { idempotencyKey: p.idempotencyKey },
  );
  return { provider: 'stripe', intentId: pi.id, status: pi.status as AuthorizeResult['status'], clientSecret: pi.client_secret };
}

/** Immediate charge (farm billed for labor). */
export async function chargeNow(p: { amountCents: number; customerId: string | null; paymentMethod: string | null; description: string; metadata: Record<string, string>; idempotencyKey: string }) {
  if (provider() === 'ledger') return { provider: 'ledger' as const, intentId: ledgerId('pi'), chargeId: ledgerId('ch'), status: 'succeeded' as const };
  if (!p.customerId || !p.paymentMethod) throw new HttpError(402, 'The farm needs a billing payment method on file before approving labor', 'payment_method_required');
  const pi = await stripe().paymentIntents.create(
    { amount: p.amountCents, currency: 'usd', customer: p.customerId, payment_method: p.paymentMethod, confirm: true, off_session: true, description: p.description, metadata: p.metadata },
    { idempotencyKey: p.idempotencyKey },
  );
  return { provider: 'stripe' as const, intentId: pi.id, chargeId: (pi.latest_charge as string) ?? null, status: pi.status };
}

export async function capture(intentId: string, amountCents: number, idempotencyKey: string) {
  if (intentId.startsWith('ledger_')) return { chargeId: ledgerId('ch'), captured: amountCents };
  const pi = await stripe().paymentIntents.capture(intentId, { amount_to_capture: amountCents }, { idempotencyKey });
  return { chargeId: (pi.latest_charge as string) ?? null, captured: pi.amount_received };
}

export async function cancelHold(intentId: string) {
  if (intentId.startsWith('ledger_')) return;
  try {
    await stripe().paymentIntents.cancel(intentId);
  } catch (e) {
    if ((e as { code?: string }).code !== 'payment_intent_unexpected_state') throw e;
  }
}

export async function refund(intentId: string, amountCents: number, idempotencyKey: string) {
  if (intentId.startsWith('ledger_')) return { id: ledgerId('re'), status: 'succeeded' as const };
  const r = await stripe().refunds.create({ payment_intent: intentId, amount: amountCents }, { idempotencyKey });
  return { id: r.id, status: r.status === 'succeeded' ? ('succeeded' as const) : ('pending' as const) };
}

/** Transfer a split to a Connect account. Throws if the account cannot receive transfers yet. */
export async function transfer(p: { destination: string; amountCents: number; group: string; sourceCharge?: string | null; idempotencyKey: string; description: string }) {
  if (provider() === 'ledger') return { id: ledgerId('tr') };
  const t = await stripe().transfers.create(
    {
      amount: p.amountCents,
      currency: 'usd',
      destination: p.destination,
      transfer_group: p.group,
      source_transaction: p.sourceCharge && p.sourceCharge.startsWith('ch_') ? p.sourceCharge : undefined,
      description: p.description,
    },
    { idempotencyKey: p.idempotencyKey },
  );
  return { id: t.id };
}

// ---------------------------------------------------------------------------
// Customers, payment methods and Connect onboarding
// ---------------------------------------------------------------------------
export async function createCustomer(email: string, name: string, userId: string) {
  const c = await stripe().customers.create({ email, name, metadata: { user_id: userId } }, { idempotencyKey: `cus_${userId}` });
  return c.id;
}

/** Hosted Stripe Checkout page in setup mode: collects and saves a card for later holds. */
export async function paymentMethodSetupUrl(customerId: string, userId: string, returnUrl: string) {
  const s = await stripe().checkout.sessions.create({
    mode: 'setup',
    customer: customerId,
    currency: 'usd',
    // Stripe fills in {CHECKOUT_SESSION_ID}, so the app can confirm the card itself without waiting for a webhook.
    success_url: `${returnUrl}?setup=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${returnUrl}?setup=cancel`,
    metadata: { user_id: userId },
  });
  return s.url!;
}

/** The card saved by a setup-mode Checkout Session, with the user and customer it was created for. */
export async function setupSessionResult(sessionId: string) {
  const s = await stripe().checkout.sessions.retrieve(sessionId, { expand: ['setup_intent'] });
  const si = s.setup_intent && typeof s.setup_intent !== 'string' ? s.setup_intent : null;
  const pm = si?.status === 'succeeded' ? (typeof si.payment_method === 'string' ? si.payment_method : si.payment_method?.id ?? null) : null;
  return {
    mode: s.mode,
    userId: s.metadata?.user_id ?? null,
    customerId: typeof s.customer === 'string' ? s.customer : s.customer?.id ?? null,
    paymentMethod: pm,
  };
}

/** Newest card attached to a Stripe customer (Stripe lists newest first), or null. */
export async function newestCard(customerId: string) {
  const list = await stripe().customers.listPaymentMethods(customerId, { type: 'card', limit: 1 });
  return list.data[0]?.id ?? null;
}

/** Cards saved on a Stripe customer, newest first (for the profile's payment methods list). */
export async function listCards(customerId: string) {
  const list = await stripe().customers.listPaymentMethods(customerId, { type: 'card', limit: 20 });
  return list.data.map((pm) => ({
    id: pm.id,
    label: pm.card ? `${pm.card.brand[0].toUpperCase()}${pm.card.brand.slice(1)} •••• ${pm.card.last4}` : pm.type,
    exp: pm.card ? `${String(pm.card.exp_month).padStart(2, '0')}/${String(pm.card.exp_year).slice(-2)}` : null,
    customer: typeof pm.customer === 'string' ? pm.customer : pm.customer?.id ?? null,
  }));
}

export async function detachCard(pmId: string) {
  await stripe().paymentMethods.detach(pmId);
}

/** Which Stripe customer a saved card belongs to (null if it isn't attached). */
export async function cardCustomer(pmId: string) {
  const pm = await stripe().paymentMethods.retrieve(pmId);
  return typeof pm.customer === 'string' ? pm.customer : pm.customer?.id ?? null;
}

export async function describePaymentMethod(pmId: string) {
  const pm = await stripe().paymentMethods.retrieve(pmId);
  return pm.card ? `${pm.card.brand[0].toUpperCase()}${pm.card.brand.slice(1)} •••• ${pm.card.last4}` : pm.type;
}

export async function createExpressAccount(email: string, userId: string, kind: 'farmer' | 'gig_worker') {
  const a = await stripe().accounts.create(
    {
      type: 'express',
      email,
      business_type: kind === 'farmer' ? 'company' : 'individual',
      capabilities: { transfers: { requested: true } },
      metadata: { user_id: userId, kind },
    },
    { idempotencyKey: `acct_${userId}` },
  );
  return a.id;
}

export async function onboardingLink(accountId: string, returnUrl: string) {
  const l = await stripe().accountLinks.create({ account: accountId, refresh_url: `${returnUrl}?connect=refresh`, return_url: `${returnUrl}?connect=return`, type: 'account_onboarding' });
  return l.url;
}

export async function dashboardLink(accountId: string) {
  return (await stripe().accounts.createLoginLink(accountId)).url;
}

export async function accountStatus(accountId: string) {
  const a = await stripe().accounts.retrieve(accountId);
  return { charges_enabled: a.charges_enabled, payouts_enabled: a.payouts_enabled, details_submitted: a.details_submitted };
}

export function verifyWebhook(rawBody: string, signature: string | null): Stripe.Event {
  if (!env.stripeWebhookSecret) throw new HttpError(503, 'STRIPE_WEBHOOK_SECRET is not configured', 'webhook_unconfigured');
  if (!signature) throw new HttpError(400, 'Missing stripe-signature header', 'bad_signature');
  try {
    return stripe().webhooks.constructEvent(rawBody, signature, env.stripeWebhookSecret);
  } catch {
    throw new HttpError(400, 'Invalid Stripe signature', 'bad_signature');
  }
}
