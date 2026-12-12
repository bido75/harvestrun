import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  classifyInbound, disclosures, inMarketingWindow, leadScore, leadStatus, marketingSendBlock, maskEmail, maskPhone, normalizeUsPhone, smsTexts, type ProgramConfig,
} from '@/domain/marketing';
import { mintUnsubscribeToken, readUnsubscribeToken, twilioSignature, validSvixSignature, validTwilioSignature } from '@/server/webhook-signatures';

const cfg: ProgramConfig = { legalName: 'HarvestRun LLC', supportEmail: 'support@example.com', supportPhone: '+1 (855) 555-0123', postalAddress: '1 Farm Rd', smsMaxPerMonth: 6, publicUrl: 'https://harvestrun.example' };

describe('phone normalization', () => {
  it.each([
    ['(410) 555-2671', '+14105552671'], ['410.555.2671', '+14105552671'], ['+1 410 555 2671', '+14105552671'], ['14105552671', '+14105552671'],
  ])('%s -> %s', (raw, e164) => expect(normalizeUsPhone(raw)).toBe(e164));
  it.each(['555-0100', '(011) 555-2671', '(410) 155-2671', '(911) 555-2671', '(410) 411-2671', '(410) 555-0142', '(222) 222-2222', '+44 20 7946 0958', ''])(
    'rejects %s', (raw) => expect(normalizeUsPhone(raw)).toBeNull());
  it('masks for logs', () => {
    expect(maskPhone('+14105552671')).toBe('+1******2671');
    expect(maskEmail('jordan@example.com')).toBe('j***@example.com');
  });
});

describe('inbound keywords', () => {
  it.each(['STOP', 'stop', ' Stop. ', 'STOPALL', 'stop all', 'UNSUBSCRIBE', 'cancel', 'END', 'quit', 'revoke', 'opt out', 'OPTOUT', 'Remove me'])('%s is STOP', (b) => expect(classifyInbound(b)).toBe('stop'));
  it.each(['START', 'unstop', 'Yes'])('%s is START', (b) => expect(classifyInbound(b)).toBe('start'));
  it.each(['HELP', 'info', 'Support'])('%s is HELP', (b) => expect(classifyInbound(b)).toBe('help'));
  it.each(['JOIN', 'subscribe'])('%s is JOIN', (b) => expect(classifyInbound(b)).toBe('join'));
  it.each(['please stop texting me', "Don't text me again", 'no more messages please', 'remove me from your list', 'I want to unsubscribe'])(
    'free text "%s" counts as STOP', (b) => expect(classifyInbound(b)).toBe('stop'));
  it.each(['can you stop by the gate?', 'Thanks!', 'running 5 min late', 'Is the cooler at the end of the driveway?', 'yes please leave it at the door'])(
    '"%s" is not a keyword', (b) => expect(classifyInbound(b)).toBeNull());
  it("prefers Twilio's OptOutType", () => expect(classifyInbound('hello', 'STOP')).toBe('stop'));
});

describe('disclosures and SMS texts', () => {
  it('every disclosure names the brand; SMS ones say rates, STOP, HELP and frequency', () => {
    const d = disclosures(cfg);
    for (const x of Object.values(d)) expect(x.text).toMatch(/HarvestRun/);
    for (const ch of ['sms_transactional', 'sms_marketing'] as const) {
      expect(d[ch].text).toMatch(/Message and data rates may apply/);
      expect(d[ch].text).toMatch(/STOP/);
      expect(d[ch].text).toMatch(/HELP/);
      expect(d[ch].text).toMatch(/text/i);
    }
    expect(d.sms_marketing.text).toMatch(/Up to 6 msgs\/month/);
    expect(d.sms_marketing.text).toMatch(/not a condition/);
    expect(d.sms_transactional.links.map((l) => l.path)).toEqual(['/sms-terms', '/privacy']);
    // The checkbox shows the label in bold then the rest, so label + rest must be exactly the stored text.
    for (const x of Object.values(d)) expect(x.text.startsWith(x.label)).toBe(true);
  });
  it('program texts start with the brand, carry opt-out and avoid URL shorteners', () => {
    const t = smsTexts(cfg);
    for (const v of Object.values(t)) {
      expect(v.startsWith('HarvestRun:')).toBe(true);
      expect(v).not.toMatch(/bit\.ly|tinyurl|t\.co\//);
    }
    for (const k of ['marketingConfirmation', 'start', 'help', 'sampleMarketing', 'sampleTransactional'] as const) expect(t[k]).toMatch(/STOP/);
    expect(t.help).toContain(cfg.supportEmail);
    expect(t.marketingConfirmation.length).toBeLessThanOrEqual(160);
  });
});

describe('marketing send rules', () => {
  // 2026-07-15 (EDT, UTC-4) and 2026-01-15 (EST, UTC-5)
  it('only 8 am to 8 pm in the recipient zone, across DST', () => {
    expect(inMarketingWindow(new Date('2026-07-15T12:00:00Z'), 'America/New_York')).toBe(true); // 8:00 EDT
    expect(inMarketingWindow(new Date('2026-07-15T11:59:00Z'), 'America/New_York')).toBe(false); // 7:59 EDT
    expect(inMarketingWindow(new Date('2026-07-16T00:00:00Z'), 'America/New_York')).toBe(false); // 20:00 EDT
    expect(inMarketingWindow(new Date('2026-01-15T12:30:00Z'), 'America/New_York')).toBe(false); // 7:30 EST
    expect(inMarketingWindow(new Date('2026-01-15T13:00:00Z'), 'America/New_York')).toBe(true); // 8:00 EST
    expect(inMarketingWindow(new Date('2026-07-15T14:00:00Z'), 'America/Los_Angeles')).toBe(false); // 7:00 PDT
    expect(inMarketingWindow(new Date('2026-07-15T14:00:00Z'), 'Not/AZone')).toBe(true); // falls back to New York (10:00)
  });
  const base = { channel: 'sms' as const, status: 'opted_in' as const, suppressed: false, hasAddress: true, now: new Date('2026-07-15T16:00:00Z'), timeZone: 'America/New_York', sentLast30d: 0, maxPerMonth: 6 };
  it('blocks without consent, when suppressed, at night and over the cap', () => {
    expect(marketingSendBlock(base)).toBeNull();
    expect(marketingSendBlock({ ...base, status: 'never' })).toBe('not_opted_in');
    expect(marketingSendBlock({ ...base, status: 'opted_out' })).toBe('not_opted_in');
    expect(marketingSendBlock({ ...base, suppressed: true })).toBe('suppressed');
    expect(marketingSendBlock({ ...base, now: new Date('2026-07-15T03:00:00Z') })).toBe('quiet_hours');
    expect(marketingSendBlock({ ...base, sentLast30d: 6 })).toBe('frequency_cap');
    expect(marketingSendBlock({ ...base, hasAddress: false })).toBe('no_address');
    expect(marketingSendBlock({ ...base, channel: 'email', now: new Date('2026-07-15T03:00:00Z'), sentLast30d: 99 })).toBeNull();
  });
});

describe('lead scoring', () => {
  it('scores service area, consent, verification, interests and orders', () => {
    const l = { in_service_area: true, sms_marketing: 'opted_in' as const, email_marketing: 'opted_in' as const, verified: true, interests: ['produce', 'eggs_dairy'], has_ordered: false };
    expect(leadScore(l)).toBe(30 + 20 + 15 + 15 + 20);
    expect(leadScore({ ...l, interests: ['a', 'b', 'c', 'd', 'a'], has_ordered: true })).toBe(100);
    expect(leadScore({ in_service_area: null, sms_marketing: 'never', email_marketing: 'never', verified: false, interests: [], has_ordered: false })).toBe(0);
  });
  it('status follows orders, opt-outs, engagement and area', () => {
    expect(leadStatus({ has_ordered: true, in_service_area: false, engaged: false, all_opted_out: true })).toBe('customer');
    expect(leadStatus({ has_ordered: false, in_service_area: true, engaged: false, all_opted_out: true })).toBe('unsubscribed');
    expect(leadStatus({ has_ordered: false, in_service_area: false, engaged: true, all_opted_out: false })).toBe('engaged');
    expect(leadStatus({ has_ordered: false, in_service_area: false, engaged: false, all_opted_out: false })).toBe('waitlist');
    expect(leadStatus({ has_ordered: false, in_service_area: null, engaged: false, all_opted_out: false })).toBe('new');
  });
});

describe('webhook signatures', () => {
  it("matches Twilio's published example (docs/usage/security)", () => {
    const params = { CallSid: 'CA1234567890ABCDE', Caller: '+14158675310', Digits: '1234', From: '+14158675310', To: '+18005551212' };
    const url = 'https://example.com/myapp.php?foo=1&bar=2';
    expect(twilioSignature('12345', url, params)).toBe('L/OH5YylLD5NRKLltdqwSvS0BnU=');
    expect(validTwilioSignature('12345', url, params, 'L/OH5YylLD5NRKLltdqwSvS0BnU=')).toBe(true);
    expect(validTwilioSignature('12345', url, { ...params, Digits: '1235' }, 'L/OH5YylLD5NRKLltdqwSvS0BnU=')).toBe(false);
    expect(validTwilioSignature(undefined, url, params, 'L/OH5YylLD5NRKLltdqwSvS0BnU=')).toBe(false);
    expect(validTwilioSignature('12345', url, params, null)).toBe(false);
  });
  it('verifies Svix signatures and rejects stale timestamps', () => {
    const secret = `whsec_${Buffer.from('a-very-secret-key-for-tests').toString('base64')}`;
    const body = '{"type":"email.complained"}';
    const now = 1_800_000_000;
    const sig = createHmac('sha256', Buffer.from('a-very-secret-key-for-tests')).update(`msg_1.${now}.${body}`).digest('base64');
    const h = { id: 'msg_1', timestamp: String(now), signature: `v1,bogus v1,${sig}` };
    expect(validSvixSignature(secret, h, body, now)).toBe(true);
    expect(validSvixSignature(secret, h, `${body} `, now)).toBe(false);
    expect(validSvixSignature(secret, h, body, now + 301)).toBe(false);
    expect(validSvixSignature(undefined, h, body, now)).toBe(false);
  });
  it('unsubscribe tokens round-trip and fail when tampered or expired', () => {
    const id = '0f1e2d3c-4b5a-4968-8776-655443322110';
    const t = mintUnsubscribeToken(id, 'email', 1_000);
    expect(readUnsubscribeToken(t, 2_000)).toEqual({ contactId: id, channel: 'email' });
    expect(readUnsubscribeToken(`${t.slice(0, -2)}xx`, 2_000)).toBeNull();
    expect(readUnsubscribeToken(t, 1_000 + 121 * 24 * 3600)).toBeNull();
    expect(readUnsubscribeToken('hid1.abc.def', 2_000)).toBeNull();
  });
});
