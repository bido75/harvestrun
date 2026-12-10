import { createSign, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  backupPlan, confirmPhoneCode, isProviderFailure, OtpTimeoutError, sendPhoneCode, startBackup, type FallbackOptions, type OtpDeps,
} from '@/lib/auth/otp-fallback';
import { resetFirebaseKeyCache, verifyFirebasePhoneToken } from '@/server/providers/otp-fallback';

const PHONE = '+15555550123';
const WITH_BACKUP: FallbackOptions = { providers: ['twilio_verify'], channels: ['sms', 'call'] };
const httpError = (status: number, message = 'x') => Object.assign(new Error(message), { status });

function deps(handlers: Record<string, (body: unknown) => unknown>, options: FallbackOptions | null = WITH_BACKUP, timeoutMs = 50): OtpDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls, options, timeoutMs,
    async post<T>(path: string, body?: unknown) {
      calls.push(path);
      const h = handlers[path];
      if (!h) throw new Error(`unexpected ${path}`);
      return (await h(body)) as T;
    },
  };
}

describe('primary-first phone verification with runtime fallback', () => {
  it('uses the primary SMS when it works and never touches the backup', async () => {
    const d = deps({ '/api/auth/request-phone-code': () => ({ sent: true, channel: 'sms' }) });
    expect(await sendPhoneCode(d, PHONE, 'onboarding')).toEqual({ kind: 'primary', devCode: null });
    expect(d.calls).toEqual(['/api/auth/request-phone-code']);
  });

  it('keeps the primary path when a dev server echoes the code', async () => {
    const d = deps({ '/api/auth/request-phone-code': () => ({ sent: false, dev_code: '123456' }) });
    expect(await sendPhoneCode(d, PHONE, 'onboarding')).toEqual({ kind: 'primary', devCode: '123456' });
  });

  it('fails over to the backup when the primary call errors', async () => {
    const d = deps({
      '/api/auth/request-phone-code': () => { throw httpError(502); },
      '/api/auth/otp-fallback-start': (b) => { expect(b).toMatchObject({ phone: PHONE, purpose: 'onboarding', channel: 'sms' }); return { sent: true, retry_after_s: 30 }; },
    });
    expect(await sendPhoneCode(d, PHONE, 'onboarding')).toMatchObject({ kind: 'fallback', provider: 'twilio_verify', reason: 'primary_error' });
    expect(d.calls).toEqual(['/api/auth/request-phone-code', '/api/auth/otp-fallback-start']);
  });

  it('fails over when the primary takes longer than the timeout', async () => {
    const d = deps({
      '/api/auth/request-phone-code': () => new Promise(() => {}),
      '/api/auth/otp-fallback-start': () => ({ sent: true }),
    }, WITH_BACKUP, 20);
    expect(await sendPhoneCode(d, PHONE, 'phone_change')).toMatchObject({ kind: 'fallback', reason: 'primary_timeout' });
  });

  it('fails over when the primary answered but the text did not go out', async () => {
    const d = deps({
      '/api/auth/request-phone-code': () => ({ sent: false, channel: 'none' }),
      '/api/auth/otp-fallback-start': () => ({ sent: true }),
    });
    expect(await sendPhoneCode(d, PHONE, 'onboarding')).toMatchObject({ kind: 'fallback', reason: 'primary_not_delivered' });
  });

  it('does not fail over on caller errors (taken number, bad input, rate limit)', async () => {
    for (const status of [409, 422, 429]) {
      const d = deps({ '/api/auth/request-phone-code': () => { throw httpError(status, `e${status}`); } });
      await expect(sendPhoneCode(d, PHONE, 'onboarding')).rejects.toThrow(`e${status}`);
      expect(d.calls).toEqual(['/api/auth/request-phone-code']);
    }
  });

  it('surfaces the primary error when no backup is configured', async () => {
    const d = deps({ '/api/auth/request-phone-code': () => { throw httpError(503, 'primary down'); } }, { providers: [], channels: [] });
    await expect(sendPhoneCode(d, PHONE, 'onboarding')).rejects.toThrow('primary down');
  });

  it('confirms on the path that sent the code and returns the refreshed access token from the backup', async () => {
    const d = deps({
      '/api/auth/verify-phone': () => ({ ok: true }),
      '/api/auth/verify-otp-fallback': (b) => { expect(b).toMatchObject({ phone: PHONE, purpose: 'onboarding', provider: 'twilio_verify', code: '4321' }); return { access_token: 'new.jwt', expires_in: 900 }; },
      '/api/auth/otp-fallback-start': () => ({ sent: true }),
    });
    expect(await confirmPhoneCode(d, { kind: 'primary', devCode: null }, PHONE, 'onboarding', '123456')).toMatchObject({ path: 'primary', access_token: null });
    const path = await startBackup(d, PHONE, 'onboarding', 'call');
    expect(path).toMatchObject({ kind: 'fallback', channel: 'call', reason: 'user_requested' });
    expect(await confirmPhoneCode(d, path, PHONE, 'onboarding', '4321')).toMatchObject({ path: 'fallback', access_token: 'new.jwt' });
  });

  it('classifies failures and plans per platform', () => {
    expect(isProviderFailure(new OtpTimeoutError(10))).toBe(true);
    expect(isProviderFailure(httpError(0))).toBe(true);
    expect(isProviderFailure(new TypeError('fetch failed'))).toBe(true);
    expect(isProviderFailure(httpError(429))).toBe(false);
    expect(backupPlan('ios', WITH_BACKUP)).toBe('phone_otp');
    expect(backupPlan('web', WITH_BACKUP)).toBe('phone_otp');
    expect(backupPlan('web', null)).toBe('email_on_web');
    expect(backupPlan('android', null)).toBe('none');
  });
});

describe('Firebase phone ID token verification (server side)', () => {
  const PROJECT = 'harvestrun-test';
  const NOW = 1_800_000_000;
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
  // Google publishes X.509 certificates; createPublicKey also accepts a PEM public key, which is enough here.
  const fetchCerts = vi.fn(async () => ({ certs: { k1: publicKey.export({ type: 'spki', format: 'pem' }).toString() }, maxAgeS: 3600 }));
  afterEach(() => { resetFirebaseKeyCache(); fetchCerts.mockClear(); });

  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  function token(claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}, key: KeyObject = privateKey) {
    const h = b64({ alg: 'RS256', kid: 'k1', typ: 'JWT', ...header });
    const p = b64({
      iss: `https://securetoken.google.com/${PROJECT}`, aud: PROJECT, sub: 'firebase-uid-1', iat: NOW - 10, exp: NOW + 3000, auth_time: NOW - 10,
      phone_number: PHONE, firebase: { sign_in_provider: 'phone', identities: { phone: [PHONE] } }, ...claims,
    });
    const s = createSign('RSA-SHA256').update(`${h}.${p}`).sign(key).toString('base64url');
    return `${h}.${p}.${s}`;
  }
  const check = (t: string, phone = PHONE) => verifyFirebasePhoneToken(t, phone, { projectId: PROJECT, fetchCerts, nowMs: NOW * 1000 });

  it('accepts a valid phone token for the exact number', async () => {
    expect(await check(token())).toEqual({ ok: true });
  });
  it('rejects a mismatched phone number', async () => {
    expect(await check(token(), '+15555550999')).toEqual({ ok: false, reason: 'phone_mismatch' });
  });
  it('rejects expired, wrong-audience, wrong-issuer and future tokens', async () => {
    expect(await check(token({ exp: NOW - 120 }))).toMatchObject({ reason: 'expired' });
    expect(await check(token({ aud: 'someone-else' }))).toMatchObject({ reason: 'wrong_audience' });
    expect(await check(token({ iss: 'https://evil.example' }))).toMatchObject({ reason: 'wrong_issuer' });
    expect(await check(token({ iat: NOW + 600 }))).toMatchObject({ reason: 'issued_in_future' });
    expect(await check(token({ sub: '' }))).toMatchObject({ reason: 'missing_subject' });
  });
  it('rejects tokens that are not a phone sign-in', async () => {
    expect(await check(token({ firebase: { sign_in_provider: 'password' } }))).toMatchObject({ reason: 'not_a_phone_sign_in' });
  });
  it('rejects bad signatures, unknown keys, other algorithms and a client-made "verified" token', async () => {
    expect(await check(token({}, {}, other.privateKey))).toMatchObject({ reason: 'bad_signature' });
    expect(await check(token({}, { kid: 'nope' }))).toMatchObject({ reason: 'unknown_key' });
    expect(await check(token({}, { alg: 'HS256' }))).toMatchObject({ reason: 'bad_algorithm' });
    const unsigned = `${b64({ alg: 'none' })}.${b64({ phone_number: PHONE, phoneVerified: true })}.`;
    expect(await check(unsigned)).toMatchObject({ ok: false });
    expect(await check('not-a-token')).toMatchObject({ reason: 'malformed_token' });
  });
  it('reports the provider as unavailable when Google keys cannot be fetched', async () => {
    const r = await verifyFirebasePhoneToken(token(), PHONE, { projectId: PROJECT, nowMs: NOW * 1000, fetchCerts: async () => { throw new Error('offline'); } });
    expect(r).toEqual({ ok: false, reason: 'provider_unavailable' });
  });
});
