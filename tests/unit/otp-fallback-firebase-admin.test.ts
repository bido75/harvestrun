// The real Firebase Admin path (no network): firebase-admin loads, initializes from FIREBASE_PROJECT_ID alone and
// rejects a token it can't parse before any key fetch. The claim rules themselves are in otp-fallback.test.ts.
import { afterAll, describe, expect, it, vi } from 'vitest';

describe('Firebase Admin verifyIdToken wiring', () => {
  afterAll(() => { vi.unstubAllEnvs(); vi.resetModules(); });

  it('offers firebase_phone when the project ID is set and rejects a forged token', async () => {
    vi.stubEnv('FIREBASE_PROJECT_ID', 'harvestrun-test');
    vi.resetModules();
    const { otpProviders } = await import('@/server/providers/otp-fallback');
    expect(otpProviders().available()[0]).toBe('firebase_phone');
    const forged = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from('{"phone_number":"+15555550123"}').toString('base64url')}.`;
    expect(await otpProviders().verify('firebase_phone', '+15555550123', { id_token: forged })).toEqual({ ok: false, reason: 'invalid_token' });
    expect(await otpProviders().verify('firebase_phone', '+15555550123', {})).toEqual({ ok: false, reason: 'missing_token' });
  });
});
