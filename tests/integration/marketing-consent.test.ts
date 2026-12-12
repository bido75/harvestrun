// Marketing opt-in / opt-out / lead capture end to end: public form, signup, STOP/START/HELP/JOIN over the
// Twilio webhook (signature checked), Resend complaints, the unsubscribe page and links, the append-only
// consent log, transactional SMS gating, admin export and account deletion.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as adminRoute from '@/app/api/admin/[view]+api';
import * as authRoute from '@/app/api/auth/[action]+api';
import * as legalRoute from '@/app/api/legal/[doc]+api';
import * as mkRoute from '@/app/api/marketing/[action]+api';
import * as meRoute from '@/app/api/me+api';
import * as profileAction from '@/app/api/v1/profile/[action]+api';
import * as resendRoute from '@/app/api/webhooks/resend+api';
import * as smsRoute from '@/app/api/webhooks/twilio/sms+api';
import { CONSENT_VERSION } from '@/domain/marketing';
import { asService } from '@/server/db';
import { env } from '@/server/env';
import { mintUnsubscribeToken, twilioSignature } from '@/server/webhook-signatures';
import { transactionalSmsAllowed } from '@/server/services/marketing';
import { call, enableTwoStep, PASSWORD, resetTwoStep, sql } from './helpers';

const TWILIO_TOKEN = 'test-twilio-auth-token-0123456789';
const RESEND_SECRET = `whsec_${randomBytes(24).toString('base64')}`;
const before = { token: env.twilioToken, resend: env.marketing.resendWebhookSecret };
beforeAll(() => { env.twilioToken = TWILIO_TOKEN; env.marketing.resendWebhookSecret = RESEND_SECRET; });
afterAll(async () => { env.twilioToken = before.token; env.marketing.resendWebhookSecret = before.resend; await resetTwoStep(); });

let n = 0;
const uniq = () => `${Date.now().toString().slice(-6)}${n++}`;
/** A valid, unique US mobile in E.164 (NANP rules: area and exchange start 2-9). */
const phone = () => `+1410${(2000000 + Math.floor(Math.random() * 7999999)).toString()}`;

const subscribe = (body: Record<string, unknown>, headers?: Record<string, string>) => call(mkRoute.POST, 'POST', '/api/marketing/subscribe', {
  params: { action: 'subscribe' }, headers: { 'user-agent': 'vitest-browser/1.0', ...headers },
  body: { first_name: 'Dana', zip: '21201', source: 'sms_opt_in_page', page_url: 'http://localhost:8081/sms-opt-in', consent_version: CONSENT_VERSION, consents: {}, ...body },
});
const contactBy = async (where: string, v: string) => (await sql(`select * from marketing_contacts where ${where} = $1`, [v]))[0];
const events = (contactId: string) => sql('select * from consent_events where contact_id = $1 order by id', [contactId]);

let sid = 0;
async function inbound(from: string, body: string, extra: Record<string, string> = {}, signWith = TWILIO_TOKEN) {
  const params: Record<string, string> = { MessageSid: `SM${Date.now()}${sid++}`, From: from, To: '+18555550100', Body: body, ...extra };
  const url = 'http://localhost:8081/api/webhooks/twilio/sms';
  return call(smsRoute.POST, 'POST', '/api/webhooks/twilio/sms', {
    raw: new URLSearchParams(params).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': twilioSignature(signWith, url, params) },
  }).then((r) => ({ ...r, params }));
}

async function signUp(body: Record<string, unknown> = {}) {
  const email = `mk-${uniq()}@example.com`;
  const r = await call(authRoute.POST, 'POST', '/api/auth/signup', { params: { action: 'signup' }, headers: { 'user-agent': 'vitest-browser/1.0' },
    body: { email, password: 'long-enough-password-1', full_name: 'Morgan Buyer', roles: ['customer'], ...body } });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  const me = await call(meRoute.GET, 'GET', '/api/me', { token: r.json.access_token });
  return { token: r.json.access_token as string, id: me.json.user.id as string, email };
}

describe('public program details', () => {
  it('serves the disclosure texts and consent version without login', async () => {
    const r = await call(mkRoute.GET, 'GET', '/api/marketing/program', { params: { action: 'program' } });
    expect(r.status).toBe(200);
    expect(r.json.version).toBe(CONSENT_VERSION);
    for (const ch of ['sms_transactional', 'sms_marketing', 'email_marketing']) expect(r.json.disclosures[ch].text).toMatch(/HarvestRun/);
    expect(r.json.disclosures.sms_marketing.text).toMatch(/Message and data rates may apply/);
    expect(r.json.disclosures.sms_marketing.text).toMatch(/STOP/);
    expect(r.json.disclosures.sms_marketing.text).toMatch(/HELP/);
    expect(r.json.disclosures.sms_marketing.text).toMatch(/not a condition of any purchase/);
    expect(r.json.privacy_sms_clause).toMatch(/will not be shared with any third parties/);
  });

  it('serves the privacy policy and terms publicly', async () => {
    for (const doc of ['privacy', 'terms']) {
      const r = await call(legalRoute.GET, 'GET', `/api/legal/${doc}`, { params: { doc } });
      expect(r.status).toBe(200);
      expect(r.json.body_markdown.length).toBeGreaterThan(100);
    }
  });
});

describe('lead capture form', () => {
  it('keeps a lead with every box unchecked and opts them into nothing', async () => {
    const email = `lead-${uniq()}@example.com`;
    const r = await subscribe({ email, interested_as: ['customer'], interests: ['produce', 'eggs_dairy'] });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const k = await contactBy('email', email);
    expect(k.sms_marketing).toBe('never');
    expect(k.email_marketing).toBe('never');
    expect(k.sms_transactional).toBe('never');
    expect([...k.interests].sort((a: string, b: string) => a.localeCompare(b))).toEqual(['eggs_dairy', 'produce']);
    expect(await events(k.id)).toHaveLength(0);
  });

  it('records SMS marketing consent with IP, user agent, page, version and the exact text', async () => {
    const p = phone();
    const r = await subscribe({ phone: p.replace('+1', '(').replace(/^\((\d{3})(\d{3})/, '($1) $2-'), consents: { sms_marketing: true }, utm: { utm_source: 'flyer' } },
      { 'x-forwarded-for': '203.0.113.7' });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.saved).toEqual({ sms_marketing: 'opted_in' });
    const k = await contactBy('phone_e164', p);
    expect(k.sms_marketing).toBe('opted_in');
    expect(k.sms_transactional).toBe('never'); // separate box, not checked
    expect(k.utm).toEqual({ utm_source: 'flyer' });
    const ev = (await events(k.id)).filter((e) => e.action === 'opt_in');
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ channel: 'sms_marketing', method: 'web_form', ip: '203.0.113.7', user_agent: 'vitest-browser/1.0', page_url: 'http://localhost:8081/sms-opt-in', consent_version: CONSENT_VERSION });
    expect(ev[0].consent_text).toMatch(/HarvestRun offers/);
    expect(ev[0].consent_text_sha256).toBe(createHash('sha256').update(ev[0].consent_text).digest('hex'));
    expect(ev[0].row_hash).toMatch(/^[0-9a-f]{64}$/);
    // Same person again: nothing new is logged.
    await subscribe({ phone: p, consents: { sms_marketing: true } });
    expect((await events(k.id)).filter((e) => e.action === 'opt_in')).toHaveLength(1);
  });

  it('refuses SMS consent without a valid US mobile, and stale pages', async () => {
    expect((await subscribe({ consents: { sms_marketing: true }, email: `x-${uniq()}@example.com` })).status).toBe(422);
    expect((await subscribe({ phone: '555-0100', consents: { sms_marketing: true } })).status).toBe(422);
    expect((await subscribe({ phone: phone(), consents: { sms_marketing: true }, consent_version: '2020-01-v0' })).status).toBe(409);
  });

  it('silently drops bots that fill the honeypot', async () => {
    const email = `bot-${uniq()}@example.com`;
    const r = await subscribe({ email, consents: { email_marketing: true }, website: 'http://spam.example' });
    expect(r.status).toBe(200);
    expect(await contactBy('email', email)).toBeUndefined();
  });

  it('consent_events refuses UPDATE and DELETE', async () => {
    const p = phone();
    await subscribe({ phone: p, consents: { sms_marketing: true } });
    const k = await contactBy('phone_e164', p);
    await expect(sql(`update consent_events set consent_text = 'edited' where contact_id = $1`, [k.id])).rejects.toThrow(/append-only/);
    await expect(sql('delete from consent_events where contact_id = $1', [k.id])).rejects.toThrow(/append-only/);
  });
});

describe('signup', () => {
  it('creates an account with every box unchecked', async () => {
    const u = await signUp({ phone: '(410) 555-2671' });
    const row = (await sql('select phone from users where id = $1', [u.id]))[0];
    expect(row.phone).toBe('+14105552671'); // stored in E.164
    expect(await contactBy('user_id', u.id)).toBeUndefined();
  });

  it('stores each checked box as its own consent, linked to the account', async () => {
    const p = phone();
    const u = await signUp({ phone: p, consents: { sms_transactional: true, email_marketing: true }, consent_version: CONSENT_VERSION, page_url: 'http://localhost:8081/sign-in' });
    const k = await contactBy('user_id', u.id);
    expect(k).toMatchObject({ sms_transactional: 'opted_in', sms_marketing: 'never', email_marketing: 'opted_in', phone_e164: p, source: 'signup' });
    const ev = await events(k.id);
    expect(ev.map((e) => `${e.channel}:${e.method}`).sort((a, b) => a.localeCompare(b))).toEqual(['email_marketing:signup', 'sms_transactional:signup']);
  });

  it('signed-in users change consent at checkout and in their profile', async () => {
    const p = phone();
    const u = await signUp({ phone: p });
    const set = (consents: object, source: string) => call(mkRoute.POST, 'POST', '/api/marketing/me', { token: u.token, params: { action: 'me' },
      body: { consents, consent_version: CONSENT_VERSION, source, page_url: 'http://localhost:8081/customer/checkout' } });
    let r = await set({ sms_marketing: true }, 'checkout');
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.sms_marketing).toBe('opted_in');
    // Unchecked at checkout never opts anyone out.
    r = await set({ sms_marketing: false }, 'checkout');
    expect(r.json.sms_marketing).toBe('opted_in');
    r = await set({ sms_marketing: false }, 'profile');
    expect(r.json.sms_marketing).toBe('opted_out');
    const mine = await call(mkRoute.GET, 'GET', '/api/marketing/me', { token: u.token, params: { action: 'me' } });
    expect(mine.json.history.length).toBeGreaterThanOrEqual(2);
  });
});

describe('inbound SMS keywords', () => {
  it('rejects a bad Twilio signature and stores nothing', async () => {
    const p = phone();
    const r = await inbound(p, 'STOP', {}, 'wrong-token');
    expect(r.status).toBe(403);
    expect((await sql('select 1 from sms_inbound_messages where message_sid = $1', [r.params.MessageSid])).length).toBe(0);
    expect(await contactBy('phone_e164', p)).toBeUndefined();
  });

  it('STOP turns off every text, suppresses the number and user SMS switches, once per MessageSid', async () => {
    const p = phone();
    const u = await signUp({ phone: p, consents: { sms_transactional: true, sms_marketing: true }, consent_version: CONSENT_VERSION });
    expect(await asService((c) => transactionalSmsAllowed(c, u.id, p))).toBe(true);
    const r = await inbound(p, 'Stop');
    expect(r.status).toBe(200);
    expect(r.json).toMatch(/<Response><\/Response>/); // Advanced Opt-Out on: Twilio replies, we stay silent
    const k = await contactBy('phone_e164', p);
    expect(k).toMatchObject({ sms_marketing: 'opted_out', sms_transactional: 'opted_out', sms_marketing_before_stop: true });
    const prefs = (await sql('select sms_order_updates, sms_shift_alerts from user_preferences where user_id = $1', [u.id]))[0];
    expect(prefs).toEqual({ sms_order_updates: false, sms_shift_alerts: false });
    expect(await asService((c) => transactionalSmsAllowed(c, u.id, p))).toBe(false);
    const stops = (await events(k.id)).filter((e) => e.method === 'sms_reply_stop');
    expect(stops).toHaveLength(2);
    expect(stops[0].consent_text).toMatch(/Inbound text "Stop"/);
    // Twilio retries the same message: nothing new.
    const again = await call(smsRoute.POST, 'POST', '/api/webhooks/twilio/sms', {
      raw: new URLSearchParams(r.params).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': twilioSignature(TWILIO_TOKEN, 'http://localhost:8081/api/webhooks/twilio/sms', r.params) },
    });
    expect(again.status).toBe(200);
    expect((await events(k.id)).filter((e) => e.method === 'sms_reply_stop')).toHaveLength(2);

    // START restores order texts and (because it was on before STOP) offers.
    await inbound(p, 'START');
    const k2 = await contactBy('phone_e164', p);
    expect(k2).toMatchObject({ sms_marketing: 'opted_in', sms_transactional: 'opted_in', sms_marketing_before_stop: false });
    expect(await asService((c) => transactionalSmsAllowed(c, u.id, p))).toBe(true);
  });

  it('treats clear free-text requests as STOP but not ordinary replies', async () => {
    const p = phone();
    await subscribe({ phone: p, consents: { sms_marketing: true } });
    await inbound(p, 'can you stop by the side gate?');
    expect((await contactBy('phone_e164', p)).sms_marketing).toBe('opted_in');
    await inbound(p, 'please stop texting me');
    expect((await contactBy('phone_e164', p)).sms_marketing).toBe('opted_out');
  });

  it('HELP is logged and JOIN opts in with the confirmation as the reply', async () => {
    const p = phone();
    const h = await inbound(p, 'HELP');
    expect(h.status).toBe(200);
    const k = await contactBy('phone_e164', p);
    expect((await events(k.id)).map((e) => e.action)).toEqual(['help']);
    const j = await inbound(p, 'join');
    expect(j.json).toMatch(/<Message>HarvestRun: You're subscribed to offers/);
    expect(j.json).toMatch(/STOP to cancel/);
    expect((await contactBy('phone_e164', p)).sms_marketing).toBe('opted_in');
  });

  it('replies itself to STOP when Advanced Opt-Out is off', async () => {
    env.marketing.twilioAdvancedOptOut = false;
    try {
      const r = await inbound(phone(), 'STOP');
      expect(r.json).toMatch(/<Message>HarvestRun: You're unsubscribed/);
    } finally {
      env.marketing.twilioAdvancedOptOut = true;
    }
  });
});

describe('email opt-out', () => {
  it('web unsubscribe answers the same for unknown addresses and suppresses known ones', async () => {
    const email = `unsub-${uniq()}@example.com`;
    await subscribe({ email, consents: { email_marketing: true } });
    const unsub = (body: object) => call(mkRoute.POST, 'POST', '/api/marketing/unsubscribe', { params: { action: 'unsubscribe' }, body });
    const a = await unsub({ email, channels: ['email'] });
    const b = await unsub({ email: `nobody-${uniq()}@example.com`, channels: ['email'] });
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.json.message).toBe(b.json.message);
    expect((await contactBy('email', email)).email_marketing).toBe('opted_out');
    expect((await sql(`select 1 from marketing_suppressions where channel = 'email'`)).length).toBeGreaterThanOrEqual(2);
  });

  it('signed links and the RFC 8058 one-click endpoint unsubscribe; GET only redirects', async () => {
    const email = `oneclick-${uniq()}@example.com`;
    await subscribe({ email, consents: { email_marketing: true } });
    const k = await contactBy('email', email);
    const t = mintUnsubscribeToken(k.id, 'email');
    const g = await call(mkRoute.GET, 'GET', '/api/marketing/one-click', { params: { action: 'one-click' }, query: { t } });
    expect(g.status).toBe(302);
    expect((await contactBy('email', email)).email_marketing).toBe('opted_in');
    const p = await call(mkRoute.POST, 'POST', '/api/marketing/one-click', { params: { action: 'one-click' }, query: { t },
      raw: 'List-Unsubscribe=One-Click', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    expect(p.status).toBe(200);
    expect((await contactBy('email', email)).email_marketing).toBe('opted_out');
    expect((await events(k.id)).at(-1)!.method).toBe('email_one_click');
    expect((await call(mkRoute.POST, 'POST', '/api/marketing/unsubscribe', { params: { action: 'unsubscribe' }, body: { token: `${t}x` } })).status).toBe(422);
  });

  it('Resend complaints opt the address out; unsigned events are refused', async () => {
    const email = `complain-${uniq()}@example.com`;
    await subscribe({ email, consents: { email_marketing: true } });
    const body = JSON.stringify({ type: 'email.complained', data: { to: [email] } });
    const id = `msg_${uniq()}`, ts = String(Math.floor(Date.now() / 1000));
    const sig = createHmac('sha256', Buffer.from(RESEND_SECRET.slice(6), 'base64')).update(`${id}.${ts}.${body}`).digest('base64');
    const bad = await call(resendRoute.POST, 'POST', '/api/webhooks/resend', { raw: body, headers: { 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': 'v1,AAAA' } });
    expect(bad.status).toBe(403);
    expect((await contactBy('email', email)).email_marketing).toBe('opted_in');
    const ok = await call(resendRoute.POST, 'POST', '/api/webhooks/resend', { raw: body, headers: { 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': `v1,${sig}` } });
    expect(ok.status).toBe(200);
    expect((await contactBy('email', email)).email_marketing).toBe('opted_out');
  });
});

describe('admin and account deletion', () => {
  let admin = '';
  beforeAll(async () => {
    const r = await call(authRoute.POST, 'POST', '/api/auth/login', { params: { action: 'login' }, body: { email: 'admin@demo.harvestrun.app', password: PASSWORD } });
    admin = r.json.access_token;
    await enableTwoStep(admin);
  });
  const get = (view: string, query?: Record<string, string>) => call(adminRoute.GET, 'GET', `/api/admin/${view}`, { token: admin, params: { view }, query });

  it('exports only opted-in, unsuppressed contacts and writes an admin audit row (after step-up)', async () => {
    const yes = phone(), stopped = phone();
    await subscribe({ phone: yes, consents: { sms_marketing: true } });
    await subscribe({ phone: stopped, consents: { sms_marketing: true } });
    await inbound(stopped, 'STOP');
    const needStepUp = await get('marketing-export', { channel: 'sms_marketing' });
    expect(needStepUp.status).toBe(403);
    expect((await call(adminRoute.POST, 'POST', '/api/admin/step-up', { token: admin, params: { view: 'step-up' }, body: { password: PASSWORD } })).status).toBe(200);
    const csv = await get('marketing-export', { channel: 'sms_marketing' });
    expect(csv.status).toBe(200);
    expect(csv.json).toContain(yes);
    expect(csv.json).not.toContain(stopped);
    expect((await sql(`select 1 from admin_audit_logs where action_type = 'marketing.export'`)).length).toBeGreaterThan(0);
    const ov = await get('marketing');
    expect(ov.status).toBe(200);
    expect(ov.json.counts.sms_marketing).toBeGreaterThan(0);
    const list = await get('marketing-contacts', { channel: 'sms_marketing', status: 'opted_in' });
    expect(list.json.rows.some((r: { phone_e164: string }) => r.phone_e164 === yes)).toBe(true);
    const k = await contactBy('phone_e164', yes);
    const hist = await get('marketing-contact', { id: k.id });
    expect(hist.json.chain_ok).toBe(true);
    const out = await call(adminRoute.POST, 'POST', '/api/admin/marketing-opt-out', { token: admin, params: { view: 'marketing-opt-out' },
      body: { contact_id: k.id, channels: ['sms_marketing'], reason: 'Asked on a support call' } });
    expect(out.status, JSON.stringify(out.json)).toBe(200);
    expect((await contactBy('phone_e164', yes)).sms_marketing).toBe('opted_out');
  });

  it('account deletion turns everything off, scrubs the lead and keeps the proof', async () => {
    const p = phone();
    const u = await signUp({ phone: p, consents: { sms_marketing: true, email_marketing: true }, consent_version: CONSENT_VERSION });
    const k = await contactBy('user_id', u.id);
    const r = await call(profileAction.POST, 'POST', '/api/v1/profile/deactivate', { token: u.token, params: { action: 'deactivate' }, body: { password: 'long-enough-password-1', confirm: 'DELETE' } });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const after = (await sql('select * from marketing_contacts where id = $1', [k.id]))[0];
    expect(after).toMatchObject({ sms_marketing: 'opted_out', email_marketing: 'opted_out', phone_e164: null, email: null });
    expect((await events(k.id)).length).toBeGreaterThanOrEqual(4);
    // Signing up again later with the same number doesn't start texting them without a new opt-in.
    expect((await sql(`select 1 from marketing_suppressions where channel = 'sms'`)).length).toBeGreaterThan(0);
  });
});
