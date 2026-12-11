// Backup phone verification (OTP fallback) end to end against Postgres: primary-first failover from the app's
// client logic, server-side verification only, per-phone / per-IP limits, the single transaction that updates the
// phone fields + worker tiers + audit rows, and the refreshed JWT/session. The provider is a fake (no network).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as authRoute from '@/app/api/auth/[action]+api';
import * as meRoute from '@/app/api/me+api';
import { confirmPhoneCode, sendPhoneCode, startBackup, type FallbackOptions } from '@/lib/auth/otp-fallback';
import { pool } from '@/server/db';
import { setOtpFallbackProvidersForTests, type OtpFallbackProviders } from '@/server/providers/otp-fallback';
import { OTP_LIMITS } from '@/server/services/otp-fallback';
import { call, makeTierReady, PASSWORD, sql, enableTwoStep, resetTwoStep } from './helpers';

// --- Fake provider: remembers the last code per number, like Twilio Verify does ------------------------------
const CODE = '246810';
const sentTo: string[] = [];
const fake: OtpFallbackProviders = {
  available: () => ['twilio_verify', 'firebase_phone'],
  async start(_p, phone) { sentTo.push(phone); return { ok: true }; },
  async verify(provider, phone, proof) {
    if (provider === 'firebase_phone') {
      if (proof.id_token === 'expired-firebase-id-token') return { ok: false, reason: 'expired' };
      return proof.id_token === `firebase-good-token:${phone}` ? { ok: true } : { ok: false, reason: 'phone_mismatch' };
    }
    if (!sentTo.includes(phone)) return { ok: false, reason: 'expired' };
    return proof.code === CODE ? { ok: true } : { ok: false, reason: 'wrong_code' };
  },
};

let n = 0;
const uniquePhone = () => `+1555${String(Date.now()).slice(-5)}${String(n++).padStart(2, '0')}`.slice(0, 12);
const IP = { 'x-forwarded-for': '203.0.113.7' };

async function signUp(roles: string[], name = 'Otto Fallback') {
  const email = `otp-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
  const r = await call(authRoute.POST, 'POST', '/api/auth/signup', { params: { action: 'signup' }, body: { email, password: 'long-enough-password-1', full_name: name, roles } });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  const me = await call(meRoute.GET, 'GET', '/api/me', { token: r.json.access_token });
  return { token: r.json.access_token as string, id: me.json.user.id as string, email };
}
const auth = (action: string, body: unknown, token?: string, headers?: Record<string, string>) =>
  call(authRoute.POST, 'POST', `/api/auth/${action}`, { params: { action }, body, token, headers });
const claims = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
const events = (phone: string) => sql<{ status: string; purpose: string; provider: string; reason: string | null }>(
  'select status, purpose, provider, reason from otp_verification_events where phone_e164 = $1 order by created_at, status', [phone]);

/** The app's own failover logic, wired to the in-process routes. `primary` replaces the primary SMS route. */
function appDeps(token: string, primary: (body: unknown) => Promise<unknown>, options: FallbackOptions = { providers: ['twilio_verify'], channels: ['sms', 'call'] }) {
  return {
    options, timeoutMs: 100,
    async post<T>(path: string, body?: unknown): Promise<T> {
      if (path === '/api/auth/request-phone-code') return (await primary(body)) as T;
      const r = await auth(path.replace('/api/auth/', ''), body, token);
      if (r.status >= 400) throw Object.assign(new Error(r.json?.error?.message ?? 'failed'), { status: r.status });
      return r.json as T;
    },
  };
}

beforeAll(() => setOtpFallbackProvidersForTests(fake));
afterAll(async () => {
  setOtpFallbackProvidersForTests(null);
  await resetTwoStep();
  await pool().end().catch(() => {});
});

describe('runtime failover: primary first, backup on failure', () => {
  it('uses the primary SMS when it works and never calls the backup provider', async () => {
    const w = await signUp(['gig_worker']);
    const phone = uniquePhone();
    const before = sentTo.length;
    const d = appDeps(w.token, async (body) => (await auth('request-phone-code', body, w.token)).json);
    const path = await sendPhoneCode(d, phone, 'onboarding');
    expect(path.kind).toBe('primary');
    expect(sentTo.length).toBe(before);
    await confirmPhoneCode(d, path, phone, 'onboarding', (path as { devCode: string }).devCode);
    expect((await sql('select phone_verified, phone_verified_via from users where id = $1', [w.id]))[0]).toEqual({ phone_verified: true, phone_verified_via: 'sms_code' });
    expect(await events(phone)).toEqual([]);
  });

  it('switches to the backup when the primary errors, verifies, refreshes the token and re-evaluates Tier 1', async () => {
    const w = await signUp(['gig_worker'], 'Tia Tier');
    await sql("insert into worker_profiles (user_id, vehicle_type) values ($1, 'sedan')", [w.id]);
    await makeTierReady([w.id]);
    await sql('update users set phone_verified_at = null where id = $1', [w.id]);
    expect((await sql('select tier1_identity_verified from worker_profiles where user_id = $1', [w.id]))[0].tier1_identity_verified).toBe(false);
    const phone = uniquePhone();
    const d = appDeps(w.token, async () => { throw Object.assign(new Error('carrier down'), { status: 502 }); });
    const path = await sendPhoneCode(d, phone, 'onboarding');
    expect(path).toMatchObject({ kind: 'fallback', reason: 'primary_error' });
    expect(sentTo).toContain(phone);
    const r = await confirmPhoneCode(d, path, phone, 'onboarding', CODE);
    // Fresh platform JWT for the same session, now carrying phone_verified: true.
    expect(claims(r.access_token!)).toMatchObject({ phone_verified: true, sid: claims(w.token).sid });
    expect(claims(w.token).phone_verified).toBe(false);
    const u = (await sql('select phone, phone_verified, phone_verified_at, phone_verified_via from users where id = $1', [w.id]))[0];
    expect(u).toMatchObject({ phone, phone_verified: true, phone_verified_via: 'otp_fallback' });
    expect(u.phone_verified_at).not.toBeNull();
    expect((await sql('select tier1_identity_verified from worker_profiles where user_id = $1', [w.id]))[0].tier1_identity_verified).toBe(true);
    expect((await events(phone)).map((e) => e.status)).toEqual(['started', 'verified']);
    expect((await sql("select data from audit_log where actor_id = $1 and action = 'user.phone_verified'", [w.id]))[0].data).toMatchObject({ via: 'otp_fallback', purpose: 'onboarding' });
    // Downstream routes work with the new token and see the verified phone.
    const me = await call(meRoute.GET, 'GET', '/api/me', { token: r.access_token! });
    expect(me.status).toBe(200);
    expect(me.json.user.phone_verified_at).not.toBeNull();
  });

  it('switches to the backup when the primary hangs past the timeout', async () => {
    const w = await signUp(['customer']);
    const phone = uniquePhone();
    const d = appDeps(w.token, () => new Promise(() => {}));
    const path = await sendPhoneCode(d, phone, 'phone_change');
    expect(path).toMatchObject({ kind: 'fallback', reason: 'primary_timeout' });
    await confirmPhoneCode(d, path, phone, 'phone_change', CODE);
    expect((await sql('select phone_verified from users where id = $1', [w.id]))[0].phone_verified).toBe(true);
  });
});

describe('server-side verification only', () => {
  it('needs a session for onboarding and phone_change', async () => {
    expect((await auth('otp-fallback-start', { phone: uniquePhone(), purpose: 'onboarding' })).status).toBe(401);
    expect((await auth('verify-otp-fallback', { phone: uniquePhone(), purpose: 'phone_change', provider: 'twilio_verify', code: CODE })).status).toBe(401);
  });

  it('ignores a client-sent phoneVerified flag and rejects a wrong code without changing anything', async () => {
    const w = await signUp(['customer']);
    const phone = uniquePhone();
    expect((await auth('otp-fallback-start', { phone, purpose: 'onboarding' }, w.token)).status).toBe(200);
    const r = await auth('verify-otp-fallback', { phone, purpose: 'onboarding', provider: 'twilio_verify', code: '000000', phoneVerified: true, phone_verified: true }, w.token);
    expect(r.status).toBe(401);
    expect((await sql('select phone_verified, phone_verified_via from users where id = $1', [w.id]))[0]).toEqual({ phone_verified: false, phone_verified_via: null });
    expect((await events(phone)).map((e) => [e.status, e.reason])).toEqual([['started', null], ['rejected', 'wrong_code']]);
  });

  it('rejects mismatched-phone and expired Firebase tokens, and accepts a valid one', async () => {
    const w = await signUp(['customer']);
    const phone = uniquePhone();
    const mismatch = await auth('verify-otp-fallback', { phone, purpose: 'onboarding', provider: 'firebase_phone', id_token: 'firebase-good-token:+15550000000' }, w.token);
    expect(mismatch.status).toBe(401);
    expect(mismatch.json.error.message).toBe('That verification was for a different phone number');
    expect((await auth('verify-otp-fallback', { phone, purpose: 'onboarding', provider: 'firebase_phone', id_token: 'expired-firebase-id-token' }, w.token)).status).toBe(401);
    expect((await sql('select phone_verified from users where id = $1', [w.id]))[0].phone_verified).toBe(false);
    const ok = await auth('verify-otp-fallback', { phone, purpose: 'onboarding', provider: 'firebase_phone', id_token: `firebase-good-token:${phone}` }, w.token);
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json).toMatchObject({ verified: true, phone, phone_verified: true, phone_verified_via: 'otp_fallback' });
    expect((await events(phone)).map((e) => e.provider)).toEqual(['firebase_phone', 'firebase_phone', 'firebase_phone']);
  });

  it('refuses a number already verified on another account', async () => {
    const a = await signUp(['customer']);
    const b = await signUp(['customer']);
    const phone = uniquePhone();
    await sql("update users set phone = $2, phone_verified_at = now(), phone_verified_via = 'sms_code' where id = $1", [a.id, phone]);
    expect((await auth('otp-fallback-start', { phone, purpose: 'phone_change' }, b.token)).status).toBe(409);
    expect((await auth('verify-otp-fallback', { phone, purpose: 'phone_change', provider: 'firebase_phone', id_token: `firebase-good-token:${phone}` }, b.token)).status).toBe(409);
    expect((await sql('select phone_verified from users where id = $1', [b.id]))[0].phone_verified).toBe(false);
  });
});

describe('rate limits and cooldowns', () => {
  it('fails over to Firebase Phone Auth first: server records and rate-limits the start, the app texts, the server verifies the ID token', async () => {
    const w = await signUp(['gig_worker'], 'Fia Firebase');
    const phone = uniquePhone();
    const before = sentTo.length;
    const texted: string[] = [];
    const firebase = {
      available: () => true,
      async send(p: string) { texted.push(p); return { confirm: async () => `firebase-good-token:${p}` }; },
    };
    const d = { ...appDeps(w.token, async () => ({ sent: false }), { providers: ['firebase_phone', 'twilio_verify'], channels: ['sms', 'call'] }), firebase };
    const path = await sendPhoneCode(d, phone, 'onboarding');
    expect(path).toMatchObject({ kind: 'fallback', provider: 'firebase_phone', reason: 'primary_not_delivered' });
    expect(texted).toEqual([phone]);
    expect(sentTo.length).toBe(before); // the server did not send anything itself
    const r = await confirmPhoneCode(d, path, phone, 'onboarding', '123456');
    expect(claims(r.access_token!)).toMatchObject({ phone_verified: true, sid: claims(w.token).sid });
    expect((await sql('select phone, phone_verified_via from users where id = $1', [w.id]))[0]).toMatchObject({ phone, phone_verified_via: 'otp_fallback' });
    expect(await events(phone)).toEqual([
      { status: 'started', purpose: 'onboarding', provider: 'firebase_phone', reason: 'client_sends' },
      { status: 'verified', purpose: 'onboarding', provider: 'firebase_phone', reason: null },
    ]);
    expect((await sql("select data from audit_log where actor_id = $1 and action = 'user.phone_verified'", [w.id]))[0].data).toMatchObject({ provider: 'firebase_phone' });
    // The cooldown applies to Firebase starts too, so the app can't be used to pump texts.
    const again = await auth('otp-fallback-start', { phone, purpose: 'onboarding', provider: 'firebase_phone' }, w.token);
    expect(again.status).toBe(429);
    // Voice calls are Twilio Verify only.
    expect((await auth('otp-fallback-start', { phone: uniquePhone(), purpose: 'onboarding', provider: 'firebase_phone', channel: 'call' }, w.token)).status).toBe(400);
  });

  it('enforces the cooldown between sends', async () => {
    const w = await signUp(['customer']);
    const phone = uniquePhone();
    expect((await auth('otp-fallback-start', { phone, purpose: 'onboarding' }, w.token)).status).toBe(200);
    const again = await auth('otp-fallback-start', { phone, purpose: 'onboarding', channel: 'call' }, w.token);
    expect(again.status).toBe(429);
    expect(again.json.error.details.retry_after_s).toBeGreaterThan(0);
    expect((await events(phone)).map((e) => e.status).sort()).toEqual(['rate_limited', 'started']);
  });

  it('caps sends per phone per hour', async () => {
    const w = await signUp(['customer']);
    const phone = uniquePhone();
    for (let i = 0; i < OTP_LIMITS.startsPerPhonePerHour; i++) {
      await sql(`insert into otp_verification_events (phone_e164, purpose, provider, status, created_at) values ($1, 'onboarding', 'twilio_verify', 'started', now() - interval '5 minutes')`, [phone]);
    }
    const r = await auth('otp-fallback-start', { phone, purpose: 'onboarding' }, w.token);
    expect(r.status).toBe(429);
    expect((await sql("select reason from otp_verification_events where phone_e164 = $1 and status = 'rate_limited'", [phone]))[0].reason).toBe('phone_limit');
  });

  it('locks out repeated wrong codes per phone, even if the right code comes next, and per IP', async () => {
    const w = await signUp(['customer']);
    const phone = uniquePhone();
    expect((await auth('otp-fallback-start', { phone, purpose: 'onboarding' }, w.token)).status).toBe(200);
    for (let i = 0; i < OTP_LIMITS.failuresPerPhonePerHour; i++) {
      expect((await auth('verify-otp-fallback', { phone, purpose: 'onboarding', provider: 'twilio_verify', code: '111111' }, w.token)).status).toBe(401);
    }
    const locked = await auth('verify-otp-fallback', { phone, purpose: 'onboarding', provider: 'twilio_verify', code: CODE }, w.token);
    expect(locked.status).toBe(429);
    expect((await sql('select phone_verified from users where id = $1', [w.id]))[0].phone_verified).toBe(false);

    // Per IP: failures spread over many numbers from one address.
    for (let i = 0; i < OTP_LIMITS.failuresPerIpPerHour; i++) {
      await sql(`insert into otp_verification_events (phone_e164, purpose, provider, status, ip_address) values ($1, 'recovery', 'twilio_verify', 'rejected', '203.0.113.7')`, [uniquePhone()]);
    }
    const fromIp = await auth('verify-otp-fallback', { phone: uniquePhone(), purpose: 'recovery', provider: 'twilio_verify', code: CODE }, undefined, IP);
    expect(fromIp.status).toBe(429);
  });
});

describe('recovery and lost authenticator', () => {
  it('signs a verified number back in, without telling strangers whether a number exists', async () => {
    const w = await signUp(['customer']);
    const phone = uniquePhone();
    await sql("update users set phone = $2, phone_verified_at = now() - interval '30 days', phone_verified_via = 'sms_code' where id = $1", [w.id, phone]);
    const unknown = uniquePhone();
    const before = sentTo.length;
    const u1 = await auth('otp-fallback-start', { phone: unknown, purpose: 'recovery' });
    expect(u1.status).toBe(200);
    expect(u1.json.sent).toBe(true);
    expect(sentTo.length).toBe(before); // nothing texted to an unknown number
    expect((await auth('verify-otp-fallback', { phone: unknown, purpose: 'recovery', provider: 'twilio_verify', code: CODE })).status).toBe(401);

    expect((await auth('otp-fallback-start', { phone, purpose: 'recovery', channel: 'call' })).status).toBe(200);
    const r = await auth('verify-otp-fallback', { phone, purpose: 'recovery', provider: 'twilio_verify', code: CODE });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.refresh_token).toBeTruthy();
    expect(claims(r.json.access_token)).toMatchObject({ sub: w.id, phone_verified: true });
    expect((await call(meRoute.GET, 'GET', '/api/me', { token: r.json.access_token })).json.user.id).toBe(w.id);
    expect(await sql("select 1 from audit_log where actor_id = $1 and action = 'auth.recovered_by_phone'", [w.id])).toHaveLength(1);
  });

  it('does not let a text alone recover an account that has two-step sign-in', async () => {
    const w = await signUp(['customer']);
    const phone = uniquePhone();
    await sql("update users set phone = $2, phone_verified_at = now() where id = $1", [w.id, phone]);
    await enableTwoStep(w.token);
    const before = sentTo.length;
    expect((await auth('otp-fallback-start', { phone, purpose: 'recovery' })).status).toBe(200);
    expect(sentTo.length).toBe(before);
    expect((await auth('verify-otp-fallback', { phone, purpose: 'recovery', provider: 'twilio_verify', code: CODE })).status).toBe(401);
  });

  it('replaces a lost authenticator with the verified number after the password step (not for admins)', async () => {
    const w = await signUp(['customer']);
    const phone = uniquePhone();
    await sql("update users set phone = $2, phone_verified_at = now() where id = $1", [w.id, phone]);
    await enableTwoStep(w.token);
    const login = await auth('login', { email: w.email, password: 'long-enough-password-1' });
    expect(login.json.mfa_required).toBe(true);
    const ticket = login.json.mfa_ticket as string;
    expect((await auth('otp-fallback-start', { phone: uniquePhone(), purpose: 'mfa_fallback', mfa_ticket: ticket })).status).toBe(401);
    expect((await auth('otp-fallback-start', { phone, purpose: 'mfa_fallback' })).status).toBe(401);
    const path = await startBackup({ options: { providers: ['twilio_verify'], channels: ['sms', 'call'] }, post: async <T,>(p: string, b?: unknown) => (await auth(p.replace('/api/auth/', ''), b)).json as T }, phone, 'mfa_fallback', 'sms', 'user_requested', ticket);
    expect(path.kind).toBe('fallback');
    const r = await auth('verify-otp-fallback', { phone, purpose: 'mfa_fallback', provider: 'twilio_verify', code: CODE, mfa_ticket: ticket });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(claims(r.json.access_token).sub).toBe(w.id);

    // Admin tools need the authenticator: no text-message substitute.
    const admin = await auth('login', { email: 'admin@demo.harvestrun.app', password: PASSWORD });
    let adminTicket = admin.json.mfa_ticket as string | undefined;
    if (!adminTicket) {
      await enableTwoStep(admin.json.access_token);
      adminTicket = (await auth('login', { email: 'admin@demo.harvestrun.app', password: PASSWORD })).json.mfa_ticket;
    }
    const adminPhone = uniquePhone();
    await sql("update users set phone = $1, phone_verified_at = now() where email = 'admin@demo.harvestrun.app'", [adminPhone]);
    const refused = await auth('otp-fallback-start', { phone: adminPhone, purpose: 'mfa_fallback', mfa_ticket: adminTicket });
    expect(refused.status).toBe(403);
    expect(refused.json.error.code).toBe('two_step_required');
  });
});

describe('configuration', () => {
  it('reports the providers and hides the option when none is configured', async () => {
    const r = await call(authRoute.GET, 'GET', '/api/auth/otp-fallback-options', { params: { action: 'otp-fallback-options' } });
    expect(r.json).toEqual({ providers: ['twilio_verify', 'firebase_phone'], channels: ['sms', 'call'] });
    setOtpFallbackProvidersForTests({ ...fake, available: () => ['firebase_phone'] });
    expect((await call(authRoute.GET, 'GET', '/api/auth/otp-fallback-options', { params: { action: 'otp-fallback-options' } })).json).toEqual({ providers: ['firebase_phone'], channels: ['sms'] });
    setOtpFallbackProvidersForTests(null); // real providers, no keys in tests
    const off = await call(authRoute.GET, 'GET', '/api/auth/otp-fallback-options', { params: { action: 'otp-fallback-options' } });
    expect(off.json).toEqual({ providers: [], channels: [] });
    const w = await signUp(['customer']);
    expect((await auth('otp-fallback-start', { phone: uniquePhone(), purpose: 'onboarding' }, w.token)).status).toBe(503);
    setOtpFallbackProvidersForTests(fake);
  });
});
