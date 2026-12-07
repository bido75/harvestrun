// The on-screen dev code is a fallback for when the email could not be delivered, not a replacement for it.
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import * as authRoute from '@/app/api/auth/[action]+api';
import { pool } from '@/server/db';
import { env } from '@/server/env';
import { call } from './helpers';

const request = () => call(authRoute.POST, 'POST', '/api/auth/request-code', {
  params: { action: 'request-code' }, body: { email: 'lea@demo.harvestrun.app', purpose: 'reset_password' },
});

afterEach(() => { vi.unstubAllGlobals(); env.resendKey = undefined; });
afterAll(async () => { await pool().end().catch(() => {}); });

describe('emailed sign-in and reset codes', () => {
  it('emails the code through Resend and keeps it off the screen when the send succeeds', async () => {
    env.resendKey = 're_test';
    const sent: { to: string; text: string }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe('https://api.resend.com/emails');
      sent.push(JSON.parse(String(init.body)));
      return new Response('{"id":"em_1"}', { status: 200 });
    }));
    const r = await request();
    expect(r.status).toBe(200);
    expect(r.json.dev_code).toBeUndefined();
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('lea@demo.harvestrun.app');
    expect(sent[0].text).toMatch(/password reset code is \d{6}/);
  });

  it('falls back to the on-screen dev code when Resend rejects the email', async () => {
    env.resendKey = 're_test';
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"message":"domain is not verified"}', { status: 403 })));
    const r = await request();
    expect(r.status).toBe(200);
    expect(r.json.dev_code).toMatch(/^\d{6}$/);
  });
});
