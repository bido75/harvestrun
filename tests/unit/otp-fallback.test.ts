import { describe, expect, it, vi } from 'vitest';
import {
  backupPlan, callAvailable, confirmPhoneCode, isProviderFailure, OtpTimeoutError, sendPhoneCode, startBackup,
  type FallbackOptions, type FirebasePhoneClient, type OtpDeps,
} from '@/lib/auth/otp-fallback';
import {
  checkFirebasePhoneClaims, FIREBASE_MAX_AUTH_AGE_S, firebaseErrorReason, verifyFirebasePhoneToken, type FirebaseIdClaims,
} from '@/server/providers/otp-fallback';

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

describe('Firebase Phone Auth as the first backup (app side)', () => {
  const BOTH: FallbackOptions = { providers: ['firebase_phone', 'twilio_verify'], channels: ['sms', 'call'] };
  const FIREBASE_ONLY: FallbackOptions = { providers: ['firebase_phone'], channels: ['sms'] };
  function fakeFirebase(opts: { available?: boolean; sendError?: unknown; confirmError?: unknown } = {}) {
    const sent: string[] = [];
    const client: FirebasePhoneClient = {
      available: () => opts.available ?? true,
      async send(phone) {
        sent.push(phone);
        if (opts.sendError) throw opts.sendError;
        return { async confirm(code) { if (opts.confirmError) throw opts.confirmError; return `firebase-id-token-for:${phone}:${code}`; } };
      },
    };
    return { client, sent };
  }

  it('fails over from the primary text to Firebase, telling the server first, then verifies the Firebase ID token', async () => {
    const fb = fakeFirebase();
    const bodies: Record<string, unknown> = {};
    const d = { ...deps({
      '/api/auth/request-phone-code': () => { throw httpError(503, 'sms down'); },
      '/api/auth/otp-fallback-start': (b) => { bodies.start = b; return { sent: true, retry_after_s: 30 }; },
      '/api/auth/verify-otp-fallback': (b) => { bodies.verify = b; return { access_token: 'fresh.jwt', expires_in: 900 }; },
    }, BOTH), firebase: fb.client };
    const path = await sendPhoneCode(d, PHONE, 'onboarding');
    expect(path).toMatchObject({ kind: 'fallback', provider: 'firebase_phone', reason: 'primary_error' });
    expect(bodies.start).toMatchObject({ phone: PHONE, provider: 'firebase_phone' });
    expect(fb.sent).toEqual([PHONE]);
    const r = await confirmPhoneCode(d, path, PHONE, 'onboarding', '654321');
    expect(r).toMatchObject({ path: 'fallback', access_token: 'fresh.jwt' });
    expect(bodies.verify).toEqual({ phone: PHONE, purpose: 'onboarding', provider: 'firebase_phone', id_token: `firebase-id-token-for:${PHONE}:654321`, mfa_ticket: undefined });
  });

  it('does not text through Firebase when the server refuses the start (rate limit)', async () => {
    const fb = fakeFirebase();
    const d = { ...deps({ '/api/auth/otp-fallback-start': () => { throw httpError(429, 'slow down'); } }, BOTH), firebase: fb.client };
    await expect(startBackup(d, PHONE, 'recovery')).rejects.toThrow('slow down');
    expect(fb.sent).toEqual([]);
  });

  it('falls back to Twilio Verify when Firebase cannot send (reCAPTCHA blocked) or is not in this build', async () => {
    const starts: unknown[] = [];
    const handlers = { '/api/auth/otp-fallback-start': (b: unknown) => { starts.push(b); return { sent: true }; } };
    const blocked = fakeFirebase({ sendError: Object.assign(new Error('recaptcha'), { code: 'auth/captcha-check-failed' }) });
    expect(await startBackup({ ...deps(handlers, BOTH), firebase: blocked.client }, PHONE, 'onboarding'))
      .toMatchObject({ provider: 'twilio_verify', channel: 'sms' });
    expect(await startBackup({ ...deps(handlers, BOTH), firebase: fakeFirebase({ available: false }).client }, PHONE, 'onboarding'))
      .toMatchObject({ provider: 'twilio_verify' });
    expect(starts.map((b) => (b as { provider: string }).provider)).toEqual(['firebase_phone', 'twilio_verify', 'twilio_verify']);
  });

  it('uses Twilio Verify for voice calls even when Firebase is available', async () => {
    const fb = fakeFirebase();
    const d = { ...deps({ '/api/auth/otp-fallback-start': () => ({ sent: true }) }, BOTH), firebase: fb.client };
    expect(await startBackup(d, PHONE, 'onboarding', 'call')).toMatchObject({ provider: 'twilio_verify', channel: 'call' });
    expect(fb.sent).toEqual([]);
    expect(callAvailable(FIREBASE_ONLY)).toBe(false);
    expect(callAvailable(BOTH)).toBe(true);
  });

  it('reports a plain error when Firebase fails and there is no second backup; web then offers email', async () => {
    const fb = fakeFirebase({ sendError: Object.assign(new Error('x'), { code: 'auth/network-request-failed' }) });
    const d = { ...deps({ '/api/auth/otp-fallback-start': () => ({ sent: true }) }, FIREBASE_ONLY), firebase: fb.client };
    await expect(startBackup(d, PHONE, 'onboarding')).rejects.toMatchObject({ status: 503, message: expect.stringMatching(/No connection/) });
    expect(backupPlan('web', FIREBASE_ONLY, fakeFirebase({ available: false }).client)).toBe('email_on_web');
    expect(backupPlan('web', FIREBASE_ONLY, fb.client)).toBe('phone_otp');
  });

  it('turns a wrong Firebase code into a plain 401 without calling the server', async () => {
    const fb = fakeFirebase({ confirmError: Object.assign(new Error('bad'), { code: 'auth/invalid-verification-code' }) });
    const d = { ...deps({ '/api/auth/otp-fallback-start': () => ({ sent: true }) }, BOTH), firebase: fb.client };
    const path = await startBackup(d, PHONE, 'onboarding');
    await expect(confirmPhoneCode(d, path, PHONE, 'onboarding', '000000')).rejects.toMatchObject({ status: 401, message: expect.stringMatching(/wrong/) });
    expect(d.calls).not.toContain('/api/auth/verify-otp-fallback');
  });
});

describe('Firebase ID token checks after Firebase Admin verifyIdToken (server side)', () => {
  const PROJECT = 'harvestrun-test';
  const NOW = 1_800_000_000;
  const claims = (o: Partial<FirebaseIdClaims> = {}): FirebaseIdClaims => ({
    iss: `https://securetoken.google.com/${PROJECT}`, aud: PROJECT, sub: 'firebase-uid-1', iat: NOW - 10, exp: NOW + 3000, auth_time: NOW - 10,
    phone_number: PHONE, firebase: { sign_in_provider: 'phone' }, ...o,
  });
  const check = (t: FirebaseIdClaims, phone = PHONE) => checkFirebasePhoneClaims(t, phone, { projectId: PROJECT, nowS: NOW });

  it('accepts a fresh phone sign-in for the exact E.164 number', () => {
    expect(check(claims())).toEqual({ ok: true });
  });
  it('rejects another number, including the same digits formatted differently', () => {
    expect(check(claims(), '+15555550999')).toEqual({ ok: false, reason: 'phone_mismatch' });
    expect(check(claims({ phone_number: '15555550123' }))).toEqual({ ok: false, reason: 'phone_mismatch' });
    expect(check(claims({ phone_number: undefined }))).toEqual({ ok: false, reason: 'phone_mismatch' });
  });
  it('rejects other projects, other issuers, expired tokens, non-phone sign-ins and stale sign-ins', () => {
    expect(check(claims({ aud: 'someone-else' }))).toMatchObject({ reason: 'wrong_audience' });
    expect(check(claims({ iss: 'https://evil.example' }))).toMatchObject({ reason: 'wrong_issuer' });
    expect(check(claims({ exp: NOW - 1 }))).toMatchObject({ reason: 'expired' });
    expect(check(claims({ firebase: { sign_in_provider: 'password' } }))).toMatchObject({ reason: 'not_a_phone_sign_in' });
    expect(check(claims({ auth_time: NOW - FIREBASE_MAX_AUTH_AGE_S - 1 }))).toMatchObject({ reason: 'stale_sign_in' });
  });
  it('maps Firebase Admin rejections; key-fetch and network failures are "unavailable", not "wrong"', async () => {
    const fail = (code: string, message = 'x') => async () => { throw Object.assign(new Error(message), { code }); };
    const run = (verifier: () => Promise<FirebaseIdClaims>) => verifyFirebasePhoneToken('tok', PHONE, { projectId: PROJECT, verifier, nowS: NOW });
    expect(await run(fail('auth/id-token-expired'))).toEqual({ ok: false, reason: 'expired' });
    expect(await run(fail('auth/id-token-revoked'))).toEqual({ ok: false, reason: 'revoked' });
    expect(await run(fail('auth/argument-error', 'Firebase ID token has invalid signature.'))).toEqual({ ok: false, reason: 'invalid_token' });
    expect(await run(fail('auth/argument-error', 'Error fetching public keys for Google certs: getaddrinfo ENOTFOUND'))).toEqual({ ok: false, reason: 'provider_unavailable' });
    expect(firebaseErrorReason(new Error('no code'))).toBe('invalid_token');
    const verifier = vi.fn(async () => claims());
    expect(await run(verifier)).toEqual({ ok: true });
    expect(verifier).toHaveBeenCalledWith('tok');
  });
});
