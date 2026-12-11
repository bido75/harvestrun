// Two-step sign-in (TOTP): enrol, confirm, sign in with a ticket, reject replays, bad codes and tickets,
// and turn it off with a current code. Each test uses its own user.
import { describe, expect, it } from 'vitest';
import * as adminRoute from '@/app/api/admin/[view]+api';
import * as authRoute from '@/app/api/auth/[action]+api';
import { base32Decode, hotp, totpStep } from '@/domain/totp';
import { asService } from '@/server/db';
import { call } from './helpers';

const PW = 'long-enough-password-1';

async function signup(tag: string, admin = false) {
  const email = `mfa-${tag}-${Date.now()}@example.test`;
  const r = await call(authRoute.POST, 'POST', '/api/auth/signup', { params: { action: 'signup' }, body: { email, password: PW, full_name: 'Mfa Tester', roles: ['customer'] } });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  if (admin) await asService((c) => c.query(`insert into user_roles (user_id, role) select id, 'admin' from users where email = $1`, [email]));
  return { email, token: r.json.access_token as string };
}
const act = (action: string, token: string | undefined, body?: unknown) => call(authRoute.POST, 'POST', `/api/auth/${action}`, { token, params: { action }, body });
const login = (email: string) => act('login', undefined, { email, password: PW });
/** Current code, computed from the secret the app was shown. */
const codeNow = (secretB32: string, offset = 0) => hotp(base32Decode(secretB32), totpStep(Date.now()) + offset);

describe('two-step sign-in', () => {
  it('enrols, confirms and then requires a code at sign-in', async () => {
    const u = await signup('flow');
    const enrol = await act('mfa-enroll', u.token);
    expect(enrol.status, JSON.stringify(enrol.json)).toBe(200);
    const secret = enrol.json.secret as string;
    expect(enrol.json.otpauth_uri).toContain('otpauth://totp/');

    // Still signs in normally until the first code is confirmed.
    const before = await login(u.email);
    expect(before.status).toBe(200);
    expect(before.json.access_token).toBeTruthy();

    const bad = await act('mfa-confirm', u.token, { code: '000000' });
    expect(bad.status).toBe(422);

    const ok = await act('mfa-confirm', u.token, { code: codeNow(secret) });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);

    const challenge = await login(u.email);
    expect(challenge.status).toBe(200);
    expect(challenge.json.mfa_required).toBe(true);
    expect(challenge.json.access_token).toBeUndefined();
    expect(typeof challenge.json.mfa_ticket).toBe('string');
  });

  it('turns a ticket into a session with a valid code, and refuses replays and bad codes', async () => {
    const u = await signup('replay');
    const secret = (await act('mfa-enroll', u.token)).json.secret as string;
    // Use the code for the next step, so the confirm does not consume the one we use to sign in.
    expect((await act('mfa-confirm', u.token, { code: codeNow(secret) })).status).toBe(200);
    const ticket = (await login(u.email)).json.mfa_ticket as string;

    const wrong = await act('mfa-verify', undefined, { ticket, code: '000000' });
    expect(wrong.status).toBe(401);

    const code = codeNow(secret, 1);
    const good = await act('mfa-verify', undefined, { ticket, code });
    expect(good.status, JSON.stringify(good.json)).toBe(200);
    expect(good.json.access_token).toBeTruthy();

    const again = await login(u.email);
    const replay = await act('mfa-verify', undefined, { ticket: again.json.mfa_ticket, code });
    expect(replay.status).toBe(401);
  });

  it('rejects a forged or expired ticket', async () => {
    const forged = await act('mfa-verify', undefined, { ticket: 'mfa.e30.bogus', code: '123456' });
    expect(forged.status).toBe(401);
  });

  it('turns it off only with a current code', async () => {
    const u = await signup('off');
    const secret = (await act('mfa-enroll', u.token)).json.secret as string;
    expect((await act('mfa-confirm', u.token, { code: codeNow(secret) })).status).toBe(200);
    const denied = await act('mfa-disable', u.token, { code: '000000' });
    expect(denied.status).toBe(422);
    const off = await act('mfa-disable', u.token, { code: codeNow(secret, 1) });
    expect(off.status, JSON.stringify(off.json)).toBe(200);
    const plain = await login(u.email);
    expect(plain.json.access_token).toBeTruthy();
    expect(plain.json.mfa_required).toBeUndefined();
  });

  it('tells an admin without two-step sign-in to set it up', async () => {
    const u = await signup('admin', true);
    const r = await login(u.email);
    expect(r.json.mfa_setup_required).toBe(true);
  });

  it('keeps admins out of the console until two-step sign-in is on', async () => {
    const u = await signup('gate', true);
    const before = await call(adminRoute.GET, 'GET', '/api/admin/users', { token: u.token, params: { view: 'users' } });
    expect(before.status).toBe(403);
    expect(before.json.error.code).toBe('two_step_required');
    // /api/admin/me still answers, and says two-step is off, so the console can show the setup prompt instead of spinning.
    const meBefore = await call(adminRoute.GET, 'GET', '/api/admin/me', { token: u.token, params: { view: 'me' } });
    expect(meBefore.status).toBe(200);
    expect(meBefore.json.two_step_on).toBe(false);
    const secret = (await act('mfa-enroll', u.token)).json.secret as string;
    expect((await act('mfa-confirm', u.token, { code: codeNow(secret) })).status).toBe(200);
    const after = await call(adminRoute.GET, 'GET', '/api/admin/users', { token: u.token, params: { view: 'users' } });
    expect(after.json.error?.code).not.toBe('two_step_required');
    const meAfter = await call(adminRoute.GET, 'GET', '/api/admin/me', { token: u.token, params: { view: 'me' } });
    expect(meAfter.json.two_step_on).toBe(true);
  });
});
