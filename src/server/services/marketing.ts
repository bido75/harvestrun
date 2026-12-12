// Marketing opt-in, opt-out and lead capture. Every consent change goes through applyChannel(), which
// updates marketing_contacts and appends a consent_events row in the same transaction. Messages go out
// only after commit, and only through sendProgramSms / sendProgramEmail, which enforce consent,
// suppressions, the 8 am-8 pm window and the monthly cap. See docs/compliance/SMS_MARKETING.md.
import { createHash } from 'node:crypto';
import {
  BRAND, CONSENT_CHANNELS, CONSENT_VERSION, disclosures, INTERESTED_AS, INTERESTS, leadScore, leadStatus, marketingSendBlock, maskEmail, maskPhone,
  normalizeEmail, normalizeUsPhone, safeZone, SMS_PRIVACY_CLAUSE, smsFrequency, smsTexts, classifyInbound,
  type ConsentChannel, type ConsentStatus, type Keyword, type LeadSource, type ProgramConfig,
} from '@/domain/marketing';
import { asService, asUser, many, one, type Db } from '../db';
import { env } from '../env';
import { HttpError, invalid, notFound } from '../errors';
import { log } from '../http';
import { geocode } from '../providers/maps';
import { sendMarketingEmail, sendSms } from '../providers/messaging';
import { adminAudit } from './admin-audit';
import { mintUnsubscribeToken, readUnsubscribeToken, validSvixSignature, validTwilioSignature, type UnsubChannel } from '../webhook-signatures';

type Method = 'web_form' | 'signup' | 'checkout' | 'order_delivered' | 'profile' | 'sms_keyword' | 'sms_reply_stop' | 'sms_reply_start'
  | 'email_link' | 'email_one_click' | 'web_unsubscribe' | 'provider_complaint' | 'provider_bounce' | 'admin' | 'import';

export interface ConsentMeta {
  method: Method;
  ip?: string | null;
  userAgent?: string | null;
  pageUrl?: string | null;
  userId?: string | null;
  adminId?: string | null;
  reason?: string | null;
  messageSid?: string | null;
}

interface Contact {
  id: string; user_id: string | null; first_name: string | null; last_name: string | null; email: string | null; phone_e164: string | null; zip: string | null;
  in_service_area: boolean | null; interested_as: string[]; interests: string[]; source: string; lead_score: number; lead_status: string;
  sms_transactional: ConsentStatus; sms_marketing: ConsentStatus; email_marketing: ConsentStatus; sms_marketing_before_stop: boolean; timezone: string;
  created_at: Date;
}

const placeholder = (name: string) => `[${name} not set]`;

/** Business details for disclosures, texts and email footers. Unset values show as [X not set] on purpose. */
export function programConfig(): ProgramConfig {
  const m = env.marketing;
  return {
    legalName: m.legalName ?? placeholder('MARKETING_LEGAL_NAME'),
    supportEmail: m.supportEmail ?? placeholder('SUPPORT_EMAIL'),
    supportPhone: m.supportPhone ?? placeholder('SUPPORT_PHONE'),
    postalAddress: m.postalAddress ?? placeholder('MARKETING_POSTAL_ADDRESS'),
    smsMaxPerMonth: m.smsMaxPerMonth,
    publicUrl: env.publicUrl,
  };
}

/** Settings still to fill in before submitting toll-free verification (shown on the admin Marketing screen). */
export function missingConfig(): string[] {
  const m = env.marketing;
  const out: string[] = [];
  if (!/^https:\/\//.test(env.publicUrl) || /localhost|127\.0\.0\.1/.test(env.publicUrl)) out.push('PUBLIC_APP_URL (the live https domain)');
  if (!m.legalName) out.push('MARKETING_LEGAL_NAME');
  if (!m.supportEmail) out.push('SUPPORT_EMAIL');
  if (!m.supportPhone) out.push('SUPPORT_PHONE');
  if (!m.postalAddress) out.push('MARKETING_POSTAL_ADDRESS');
  if (!m.emailFrom) out.push('MARKETING_EMAIL_FROM');
  if (!m.resendWebhookSecret) out.push('RESEND_WEBHOOK_SECRET');
  if (!env.twilioSid || !env.twilioToken || !env.twilioFrom) out.push('TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_FROM_NUMBER');
  return out;
}

/** Everything the public pages and opt-in components render. Public: no personal data. */
export function publicProgram() {
  const cfg = programConfig();
  const texts = smsTexts(cfg);
  return {
    version: CONSENT_VERSION,
    brand: BRAND,
    disclosures: disclosures(cfg),
    sms_frequency: smsFrequency(cfg),
    legal_name: cfg.legalName,
    support_email: cfg.supportEmail,
    support_phone: cfg.supportPhone,
    postal_address: cfg.postalAddress,
    sms_number: env.twilioFrom ?? null,
    privacy_sms_clause: SMS_PRIVACY_CLAUSE,
    sample_messages: { marketing: texts.sampleMarketing, transactional: texts.sampleTransactional },
    keyword_replies: { stop: texts.stop, start: texts.start, help: texts.help, join: texts.marketingConfirmation },
    interested_as: INTERESTED_AS,
    interests: INTERESTS,
  };
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const valueHash = (channel: 'sms' | 'email', value: string) => sha(`${channel}:${channel === 'email' ? value.trim().toLowerCase() : value}`);

// ---------------------------------------------------------------------------------------------------
// Core: contacts and consent events
// ---------------------------------------------------------------------------------------------------

const CONTACT_COLS = `id, user_id, first_name, last_name, email, phone_e164, zip, in_service_area, interested_as, interests, source, lead_score, lead_status,
  sms_transactional, sms_marketing, email_marketing, sms_marketing_before_stop, timezone, created_at`;

async function findContact(c: Db, by: { userId?: string | null; phone?: string | null; email?: string | null }): Promise<Contact | undefined> {
  if (by.userId) {
    const r = await one<Contact>(c, `select ${CONTACT_COLS} from marketing_contacts where user_id = $1 for update`, [by.userId]);
    if (r) return r;
  }
  if (by.phone) {
    const r = await one<Contact>(c, `select ${CONTACT_COLS} from marketing_contacts where phone_e164 = $1 for update`, [by.phone]);
    if (r) return r;
  }
  if (by.email) return one<Contact>(c, `select ${CONTACT_COLS} from marketing_contacts where lower(email) = lower($1) for update`, [by.email]);
  return undefined;
}

async function createContact(c: Db, p: { userId?: string | null; phone?: string | null; email?: string | null; firstName?: string | null; source: string; timezone?: string | null }) {
  return (await one<Contact>(c,
    `insert into marketing_contacts (user_id, phone_e164, email, first_name, source, timezone) values ($1, $2, $3, $4, $5, $6) returning ${CONTACT_COLS}`,
    [p.userId ?? null, p.phone ?? null, p.email ?? null, p.firstName ?? null, p.source, safeZone(p.timezone)]))!;
}

/** Fill in missing phone/email/user on a contact, skipping a value another contact already holds. */
async function attach(c: Db, contact: Contact, p: { userId?: string | null; phone?: string | null; email?: string | null }) {
  const sets: string[] = [];
  const args: unknown[] = [contact.id];
  if (p.userId && !contact.user_id && !(await one(c, 'select 1 from marketing_contacts where user_id = $1', [p.userId]))) { args.push(p.userId); sets.push(`user_id = $${args.length}`); }
  if (p.phone && !contact.phone_e164 && !(await one(c, 'select 1 from marketing_contacts where phone_e164 = $1', [p.phone]))) { args.push(p.phone); sets.push(`phone_e164 = $${args.length}`); }
  if (p.email && !contact.email && !(await one(c, 'select 1 from marketing_contacts where lower(email) = lower($1)', [p.email]))) { args.push(p.email); sets.push(`email = $${args.length}`); }
  if (!sets.length) return contact;
  return (await one<Contact>(c, `update marketing_contacts set ${sets.join(', ')}, updated_at = now() where id = $1 returning ${CONTACT_COLS}`, args))!;
}

async function recordEvent(c: Db, contact: Contact, channel: ConsentChannel, action: 'opt_in' | 'opt_out' | 'help' | 'confirmation_sent', meta: ConsentMeta, text: string) {
  await c.query(
    `insert into consent_events (contact_id, user_id, channel, action, method, consent_version, consent_text, consent_text_sha256, phone_e164, email, page_url, ip, user_agent,
                                 provider_message_sid, actor_admin_id, reason, prev_hash, row_hash)
     values ($1, $2, $3, $4, $5, $6, $7, '', $8, $9, $10, $11, $12, $13, $14, $15, '', '')
     on conflict do nothing`,
    [contact.id, meta.userId ?? contact.user_id, channel, action, meta.method, CONSENT_VERSION, text, contact.phone_e164, contact.email,
     meta.pageUrl?.slice(0, 2000) ?? null, meta.ip ?? null, meta.userAgent?.slice(0, 500) ?? null, meta.messageSid ?? null, meta.adminId ?? null, meta.reason ?? null],
  );
}

const STATUS_COLS: Record<ConsentChannel, string[]> = {
  sms_transactional: [],
  sms_marketing: ['sms_marketing_opted_in_at'],
  email_marketing: ['email_opted_in_at'],
};

/**
 * Sets one channel and logs it. Returns true when the status actually changed. `text` is what the person
 * saw or sent (the disclosure, the inbound SMS, the unsubscribe action); it is stored verbatim.
 */
async function applyChannel(c: Db, contact: Contact, channel: ConsentChannel, status: 'opted_in' | 'opted_out', meta: ConsentMeta, text: string): Promise<boolean> {
  if (contact[channel] === status) return false;
  const sets = [`${channel} = $2`];
  if (status === 'opted_in') sets.push(...STATUS_COLS[channel].map((col) => `${col} = now()`));
  if (status === 'opted_out') sets.push(channel === 'email_marketing' ? 'email_opted_out_at = now()' : 'sms_opted_out_at = now()');
  await c.query(`update marketing_contacts set ${sets.join(', ')}, updated_at = now() where id = $1`, [contact.id, status]);
  contact[channel] = status;
  await recordEvent(c, contact, channel, status === 'opted_in' ? 'opt_in' : 'opt_out', meta, text);
  return true;
}

async function suppress(c: Db, channel: 'sms' | 'email', value: string | null | undefined, reason: string) {
  if (!value) return;
  await c.query('insert into marketing_suppressions (value_hash, channel, reason) values ($1, $2, $3) on conflict do nothing', [valueHash(channel, value), channel, reason]);
}
async function unsuppress(c: Db, channel: 'sms' | 'email', value: string | null | undefined) {
  if (!value) return;
  await c.query('delete from marketing_suppressions where value_hash = $1 and channel = $2', [valueHash(channel, value), channel]);
}
async function isSuppressed(c: Db, channel: 'sms' | 'email', value: string | null | undefined) {
  if (!value) return false;
  return !!(await one(c, 'select 1 from marketing_suppressions where value_hash = $1 and channel = $2', [valueHash(channel, value), channel]));
}

/** Recompute lead score and status from what we know about the person. */
async function rescore(c: Db, contactId: string) {
  const r = await one<Contact & { has_ordered: boolean; verified: boolean; engaged: boolean }>(c,
    `select m.in_service_area, m.sms_marketing, m.email_marketing, m.interests,
            coalesce((select exists (select 1 from orders o where o.customer_id = m.user_id and o.status not in ('cancelled'))), false) as has_ordered,
            coalesce((select u.phone_verified_at is not null or u.email_verified_at is not null from users u where u.id = m.user_id), false) as verified,
            m.lead_status = 'engaged' as engaged
       from marketing_contacts m where m.id = $1`, [contactId]);
  if (!r) return;
  const score = leadScore({ in_service_area: r.in_service_area, sms_marketing: r.sms_marketing, email_marketing: r.email_marketing, verified: r.verified, interests: r.interests, has_ordered: r.has_ordered });
  const status = leadStatus({ has_ordered: r.has_ordered, in_service_area: r.in_service_area, engaged: r.engaged,
    all_opted_out: r.sms_marketing !== 'opted_in' && r.email_marketing !== 'opted_in' && (r.sms_marketing === 'opted_out' || r.email_marketing === 'opted_out') });
  await c.query('update marketing_contacts set lead_score = $2, lead_status = $3 where id = $1', [contactId, score, status]);
}

/** Inside an active farm's delivery radius? Null when no geocoder is configured or the ZIP is unknown. */
async function serviceArea(zip: string | null | undefined): Promise<boolean | null> {
  if (!zip) return null;
  try {
    const g = await geocode(`${zip}, USA`);
    if (!g) return null;
    const r = await asService((c) => one<{ ok: boolean }>(c,
      `select exists (select 1 from farms where is_active and st_dwithin(location, st_setsrid(st_makepoint($1, $2), 4326)::geography, service_radius_miles * 1609.34)) as ok`, [g.lng, g.lat]));
    return r?.ok ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------
// Sending (the only way marketing messages go out)
// ---------------------------------------------------------------------------------------------------

type SendKind = 'confirmation' | 'welcome' | 'campaign' | 'keyword_reply';

/**
 * Marketing SMS with every rule applied. Confirmations of an opt-in the person just made skip the time
 * window and the monthly cap (CTIA expects them immediately), but never the consent or suppression check.
 */
export async function sendProgramSms(contactId: string, body: string, kind: SendKind, now = new Date()) {
  const gate = await asService(async (c) => {
    const k = await one<Contact & { sent_30d: number }>(c,
      `select ${CONTACT_COLS}, (select count(*)::int from marketing_sends s where s.contact_id = m.id and s.channel = 'sms' and s.kind = 'campaign' and s.status = 'sent'
         and s.created_at > now() - interval '30 days') as sent_30d from marketing_contacts m where id = $1`, [contactId]);
    if (!k) return { block: 'no_address' as const, k };
    const block = marketingSendBlock({ channel: 'sms', status: k.sms_marketing, suppressed: await isSuppressed(c, 'sms', k.phone_e164), hasAddress: !!k.phone_e164,
      now, timeZone: k.timezone, sentLast30d: kind === 'campaign' ? k.sent_30d : 0, maxPerMonth: env.marketing.smsMaxPerMonth });
    // Confirmations go out at once: only consent and suppression apply.
    const effective = kind !== 'campaign' && (block === 'quiet_hours' || block === 'frequency_cap') ? null : block;
    return { block: effective, k };
  });
  if (gate.block || !gate.k) {
    if (gate.k) await asService((c) => c.query(`insert into marketing_sends (contact_id, channel, kind, status, blocked_reason) values ($1, 'sms', $2, 'blocked', $3)`, [contactId, kind, gate.block]));
    return { status: 'blocked' as const, reason: gate.block };
  }
  const status = await sendSms(gate.k.phone_e164, body);
  if (status === 'failed') log('warn', { msg: 'marketing sms failed (toll-free number may still be waiting for verification)', to: maskPhone(gate.k.phone_e164), kind });
  await asService(async (c) => {
    await c.query(`insert into marketing_sends (contact_id, channel, kind, status) values ($1, 'sms', $2, $3)`, [contactId, kind, status]);
    if (status === 'sent' && kind === 'campaign') await c.query('update marketing_contacts set last_marketing_sms_at = now() where id = $1', [contactId]);
  });
  return { status };
}

/** Footer, unsubscribe link and RFC 8058 one-click headers for one recipient. */
export function emailCompliance(contactId: string, optedInAt: Date | null) {
  const cfg = programConfig();
  const site = env.publicUrl.replace(/\/$/, '');
  const token = mintUnsubscribeToken(contactId, 'email');
  const unsubscribeUrl = `${site}/unsubscribe?t=${encodeURIComponent(token)}`;
  const oneClick = `${site}/api/marketing/one-click?t=${encodeURIComponent(token)}`;
  const why = `You're getting this because you opted in to ${BRAND} emails at ${site}${optedInAt ? ` on ${optedInAt.toISOString().slice(0, 10)}` : ''}.`;
  const footer = `\n\n--\n${why}\nUnsubscribe: ${unsubscribeUrl}\n${cfg.legalName}, ${cfg.postalAddress}`;
  const headers = {
    'List-Unsubscribe': `<${oneClick}>${env.marketing.supportEmail ? `, <mailto:${env.marketing.supportEmail}?subject=unsubscribe>` : ''}`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
  return { footer, headers, unsubscribeUrl };
}

export async function sendProgramEmail(contactId: string, subject: string, text: string, kind: SendKind) {
  const k = await asService(async (c) => {
    const r = await one<Contact & { email_opted_in_at: Date | null }>(c, `select ${CONTACT_COLS}, email_opted_in_at from marketing_contacts where id = $1`, [contactId]);
    if (!r) return null;
    const block = marketingSendBlock({ channel: 'email', status: r.email_marketing, suppressed: await isSuppressed(c, 'email', r.email), hasAddress: !!r.email,
      now: new Date(), timeZone: r.timezone, sentLast30d: 0, maxPerMonth: 0 });
    return { r, block };
  });
  if (!k) return { status: 'blocked' as const, reason: 'no_address' };
  const block = k.block ?? (env.marketing.emailFrom ? null : 'no_sender');
  if (block) {
    await asService((c) => c.query(`insert into marketing_sends (contact_id, channel, kind, status, blocked_reason) values ($1, 'email', $2, 'blocked', $3)`, [contactId, kind, block]));
    return { status: 'blocked' as const, reason: block };
  }
  const comp = emailCompliance(contactId, k.r.email_opted_in_at);
  const res = await sendMarketingEmail({ from: env.marketing.emailFrom!, to: k.r.email!, subject, text: text + comp.footer, headers: comp.headers });
  await asService((c) => c.query(`insert into marketing_sends (contact_id, channel, kind, status, provider_id) values ($1, 'email', $2, $3, $4)`, [contactId, kind, res.status, res.id ?? null]));
  return res;
}

/** After commit: confirmation text and welcome email for channels that were just switched on. */
async function afterOptIn(contactId: string, newly: ConsentChannel[]) {
  try {
    if (newly.includes('sms_marketing')) {
      const r = await sendProgramSms(contactId, smsTexts(programConfig()).marketingConfirmation, 'confirmation');
      if (r.status === 'sent') await asService(async (c) => {
        const k = await one<Contact>(c, `select ${CONTACT_COLS} from marketing_contacts where id = $1`, [contactId]);
        if (k) await recordEvent(c, k, 'sms_marketing', 'confirmation_sent', { method: 'web_form' }, smsTexts(programConfig()).marketingConfirmation);
      });
    }
    if (newly.includes('email_marketing')) {
      await sendProgramEmail(contactId, `Welcome to ${BRAND}: fresh from local farms`,
        `Thanks for joining ${BRAND}! We'll email you seasonal farm drops, new farms near you and the occasional offer.\n\nShop now: ${env.publicUrl.replace(/\/$/, '')}/customer`, 'welcome');
    }
  } catch (e) {
    log('error', { msg: 'marketing after-opt-in send failed', error: String(e) });
  }
}

// ---------------------------------------------------------------------------------------------------
// Public lead capture
// ---------------------------------------------------------------------------------------------------

export interface SubscribeInput {
  first_name: string; last_name?: string | null; email?: string | null; phone?: string | null; zip: string;
  interested_as?: string[]; interests?: string[]; source: LeadSource; page_url?: string | null; utm?: Record<string, string>; timezone?: string | null;
  consents: Partial<Record<ConsentChannel, boolean>>; consent_version: string;
  website?: string | null; // honeypot: real people never fill it
}

const SAVED_MESSAGE = 'Saved. Reply STOP to any text to opt out, or use the unsubscribe link in any email.';

export async function subscribe(input: SubscribeInput, meta: { ip: string; userAgent?: string | null }) {
  if (input.website) return { ok: true, saved: {}, message: SAVED_MESSAGE }; // bot: look successful, store nothing
  if (input.consent_version !== CONSENT_VERSION) throw new HttpError(409, 'This page is out of date. Reload it and try again.', 'stale_consent');
  const phone = input.phone ? normalizeUsPhone(input.phone) : null;
  if (input.phone && !phone) throw invalid('Enter a valid US mobile number, e.g. (410) 555-0123');
  const email = normalizeEmail(input.email);
  const wantsSms = !!(input.consents.sms_marketing || input.consents.sms_transactional);
  if (wantsSms && !phone) throw invalid('Add your mobile number to get texts');
  if (input.consents.email_marketing && !email) throw invalid('Add your email to get emails');
  if (!phone && !email) throw invalid('Add an email or a mobile number');
  const inArea = await serviceArea(input.zip);
  const cfg = programConfig();
  const texts = disclosures(cfg);
  const consentMeta: ConsentMeta = { method: 'web_form', ip: meta.ip, userAgent: meta.userAgent, pageUrl: input.page_url };

  const out = await asService(async (c) => {
    let k = await findContact(c, { phone, email });
    if (!k) k = await createContact(c, { phone, email, firstName: input.first_name, source: input.source, timezone: input.timezone });
    else k = await attach(c, k, { phone, email });
    const interestedAs = (input.interested_as ?? []).filter((x) => (INTERESTED_AS as readonly string[]).includes(x));
    const interests = (input.interests ?? []).filter((x) => (INTERESTS as readonly string[]).includes(x));
    await c.query(
      `update marketing_contacts set first_name = coalesce(first_name, $2), last_name = coalesce(last_name, $3), zip = coalesce($4, zip),
              in_service_area = coalesce($5, in_service_area),
              interested_as = array(select distinct unnest(interested_as || $6::text[])), interests = array(select distinct unnest(interests || $7::text[])),
              utm = case when utm = '{}'::jsonb then $8::jsonb else utm end, timezone = $9, updated_at = now()
        where id = $1`,
      [k.id, input.first_name.trim(), input.last_name?.trim() || null, input.zip, inArea, interestedAs, interests, JSON.stringify(input.utm ?? {}), safeZone(input.timezone ?? k.timezone)]);
    const newly: ConsentChannel[] = [];
    for (const ch of CONSENT_CHANNELS) {
      if (!input.consents[ch]) continue; // an unchecked box never changes anything
      if (await applyChannel(c, k, ch, 'opted_in', consentMeta, texts[ch].text)) newly.push(ch);
      if (ch !== 'email_marketing') await unsuppress(c, 'sms', phone);
      else await unsuppress(c, 'email', email);
    }
    await rescore(c, k.id);
    return { id: k.id, newly, status: { sms_transactional: k.sms_transactional, sms_marketing: k.sms_marketing, email_marketing: k.email_marketing } };
  });
  void afterOptIn(out.id, out.newly);
  log('info', { msg: 'marketing subscribe', source: input.source, phone: maskPhone(phone), email: maskEmail(email), newly: out.newly });
  // Only what this request turned on; never whether the address was already on file.
  return { ok: true, saved: Object.fromEntries(out.newly.map((ch) => [ch, 'opted_in'])), message: SAVED_MESSAGE };
}

// ---------------------------------------------------------------------------------------------------
// Signed-in people (signup, checkout, order delivered, profile)
// ---------------------------------------------------------------------------------------------------

export interface UserConsentChange {
  consents: Partial<Record<ConsentChannel, boolean>>;
  consent_version: string;
  source: 'signup' | 'checkout' | 'order_delivered' | 'profile';
  page_url?: string | null;
}

/** Applies a signed-in user's choices inside the caller's transaction. Returns the channels newly switched on. */
export async function applyForUser(c: Db, userId: string, ch: UserConsentChange, meta: { ip?: string | null; userAgent?: string | null }) {
  if (ch.consent_version !== CONSENT_VERSION) throw new HttpError(409, 'This page is out of date. Reload it and try again.', 'stale_consent');
  const u = await one<{ email: string; phone: string | null; full_name: string; timezone: string }>(c, 'select email, phone, full_name, timezone from users where id = $1', [userId]);
  if (!u) throw notFound('Account');
  const phone = normalizeUsPhone(u.phone);
  const email = normalizeEmail(u.email);
  const wantsSms = !!(ch.consents.sms_marketing || ch.consents.sms_transactional);
  if (wantsSms && !phone) throw invalid('Add a valid US mobile number to your profile first');
  let k = await findContact(c, { userId, phone, email });
  if (!k) k = await createContact(c, { userId, phone, email, firstName: u.full_name.split(' ')[0], source: ch.source, timezone: u.timezone });
  else k = await attach(c, k, { userId, phone, email });
  const texts = disclosures(programConfig());
  const meta2: ConsentMeta = { method: ch.source, ip: meta.ip, userAgent: meta.userAgent, pageUrl: ch.page_url, userId };
  const newly: ConsentChannel[] = [];
  for (const channel of CONSENT_CHANNELS) {
    const v = ch.consents[channel];
    if (v === undefined) continue;
    if (v) {
      if (await applyChannel(c, k, channel, 'opted_in', meta2, texts[channel].text)) newly.push(channel);
      await unsuppress(c, channel === 'email_marketing' ? 'email' : 'sms', channel === 'email_marketing' ? email : phone);
      if (channel === 'sms_transactional') await setOrderTexts(c, userId, true);
    } else if (ch.source === 'profile') {
      // Only the profile switches turn things off; an unchecked box at signup or checkout never opts anyone out.
      await applyChannel(c, k, channel, 'opted_out', meta2, `Turned off "${texts[channel].label}" in Profile > Preferences.`);
      if (channel === 'sms_transactional') await setOrderTexts(c, userId, false);
    }
  }
  await rescore(c, k.id);
  return { contactId: k.id, newly };
}

async function setOrderTexts(c: Db, userId: string, on: boolean) {
  await c.query('insert into user_preferences (user_id) values ($1) on conflict (user_id) do nothing', [userId]);
  await c.query('update user_preferences set sms_order_updates = $2, updated_at = now() where user_id = $1', [userId, on]);
}

export async function updateMine(userId: string, ch: UserConsentChange, meta: { ip?: string | null; userAgent?: string | null }) {
  const r = await asService((c) => applyForUser(c, userId, ch, meta), userId);
  void afterOptIn(r.contactId, r.newly);
  return mine(userId);
}

/** Called after signup commits, with the account's consent choices. */
export function afterSignup(contactId: string | null, newly: ConsentChannel[]) {
  if (contactId) void afterOptIn(contactId, newly);
}

export async function mine(userId: string) {
  return asUser(userId, async (c) => {
    const k = await one<Contact & { sms_marketing_opted_in_at: Date | null; email_opted_in_at: Date | null }>(c,
      `select ${CONTACT_COLS}, sms_marketing_opted_in_at, email_opted_in_at from marketing_contacts where user_id = $1`, [userId]);
    const history = k ? await many(c, `select channel, action, method, created_at from consent_events where contact_id = $1 order by id desc limit 20`, [k.id]) : [];
    return {
      version: CONSENT_VERSION,
      sms_transactional: k?.sms_transactional ?? 'never', sms_marketing: k?.sms_marketing ?? 'never', email_marketing: k?.email_marketing ?? 'never',
      sms_marketing_opted_in_at: k?.sms_marketing_opted_in_at ?? null, email_opted_in_at: k?.email_opted_in_at ?? null, source: k?.source ?? null, history,
    };
  });
}

// ---------------------------------------------------------------------------------------------------
// Opt-out: web page, email links, one-click, account deletion
// ---------------------------------------------------------------------------------------------------

const UNSUB_MESSAGE = "If we have that address on file, it's unsubscribed. Order texts: reply STOP to any HarvestRun text.";

export async function unsubscribe(p: { email?: string | null; phone?: string | null; channels?: ('sms' | 'email')[]; token?: string | null }, meta: { ip: string; userAgent?: string | null; method?: Method }) {
  let targets: { contactId?: string; email?: string | null; phone?: string | null; channels: UnsubChannel[] };
  if (p.token) {
    const t = readUnsubscribeToken(p.token);
    if (!t) throw invalid('This unsubscribe link is invalid or expired. Enter your email or number instead.');
    targets = { contactId: t.contactId, channels: [t.channel] };
  } else {
    const email = normalizeEmail(p.email);
    const phone = p.phone ? normalizeUsPhone(p.phone) : null;
    if (!email && !phone) throw invalid('Enter your email or mobile number');
    targets = { email, phone, channels: p.channels?.length ? p.channels : ['email', 'sms'] };
  }
  const method: Method = meta.method ?? (p.token ? 'email_link' : 'web_unsubscribe');
  await asService(async (c) => {
    const k = targets.contactId
      ? await one<Contact>(c, `select ${CONTACT_COLS} from marketing_contacts where id = $1 for update`, [targets.contactId])
      : await findContact(c, { phone: targets.phone, email: targets.email });
    const m: ConsentMeta = { method, ip: meta.ip, userAgent: meta.userAgent };
    const wantEmail = targets.channels.includes('email') || targets.channels.includes('all');
    const wantSms = targets.channels.includes('sms') || targets.channels.includes('all');
    if (wantEmail) await suppress(c, 'email', k?.email ?? targets.email, 'unsubscribe');
    if (!k) return;
    if (wantEmail) await applyChannel(c, k, 'email_marketing', 'opted_out', m, `Unsubscribed from HarvestRun emails (${method === 'email_one_click' ? 'one-click header' : method === 'email_link' ? 'email link' : 'web unsubscribe page'}).`);
    if (wantSms) await applyChannel(c, k, 'sms_marketing', 'opted_out', m, 'Unsubscribed from HarvestRun offer texts on the web unsubscribe page.');
    await rescore(c, k.id);
  });
  return { ok: true, message: UNSUB_MESSAGE };
}

/** Account deletion: everything off, addresses scrubbed from the lead, suppressions kept. consent_events stay as legal proof. */
export async function forgetUser(c: Db, userId: string) {
  const k = await one<Contact>(c, `select ${CONTACT_COLS} from marketing_contacts where user_id = $1 for update`, [userId]);
  const u = await one<{ email: string; phone: string | null }>(c, 'select email, phone from users where id = $1', [userId]);
  await suppress(c, 'email', k?.email ?? u?.email, 'account_deleted');
  await suppress(c, 'sms', k?.phone_e164 ?? normalizeUsPhone(u?.phone), 'account_deleted');
  if (!k) return;
  const m: ConsentMeta = { method: 'profile', reason: 'account_deleted', userId };
  for (const ch of CONSENT_CHANNELS) await applyChannel(c, k, ch, 'opted_out', m, 'Account closed: all HarvestRun texts and emails stopped.');
  await c.query(`update marketing_contacts set first_name = null, last_name = null, email = null, phone_e164 = null, zip = null, utm = '{}', lead_status = 'unsubscribed', updated_at = now() where id = $1`, [k.id]);
}

/** Transactional texts (notify.ts) are allowed unless the person opted out or texted STOP. */
export async function transactionalSmsAllowed(c: Db, userId: string, phone: string | null | undefined) {
  const e164 = normalizeUsPhone(phone);
  const k = await one<{ sms_transactional: ConsentStatus }>(c, 'select sms_transactional from marketing_contacts where user_id = $1 or (phone_e164 is not null and phone_e164 = $2) limit 1', [userId, e164]);
  if (k?.sms_transactional === 'opted_out') return false;
  return !(await isSuppressed(c, 'sms', e164));
}

// ---------------------------------------------------------------------------------------------------
// Inbound SMS (Twilio webhook)
// ---------------------------------------------------------------------------------------------------

const twiml = (message?: string) => new Response(
  `<?xml version="1.0" encoding="UTF-8"?><Response>${message ? `<Message>${message.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</Message>` : ''}</Response>`,
  { status: 200, headers: { 'content-type': 'text/xml; charset=utf-8' } });

/** The URL Twilio signed: our public origin plus this path, never the Host header (it is wrong behind proxies). */
export const twilioWebhookUrl = (path: string, search = '') => `${env.publicUrl.replace(/\/$/, '')}${path}${search}`;

export async function handleInboundSms(raw: string, signature: string | null, requestUrl: string) {
  const params = Object.fromEntries(new URLSearchParams(raw)) as Record<string, string>;
  const u = new URL(requestUrl);
  if (!validTwilioSignature(env.twilioToken, twilioWebhookUrl(u.pathname, u.search), params, signature)) {
    return new Response('Invalid signature', { status: 403 });
  }
  const sid = params.MessageSid ?? params.SmsSid;
  const from = normalizeUsPhone(params.From);
  const body = (params.Body ?? '').slice(0, 1600);
  if (!sid || !from) return twiml();
  const keyword = classifyInbound(body, params.OptOutType);
  const fresh = await asService((c) => one(c, 'insert into sms_inbound_messages (message_sid, from_e164, body, keyword) values ($1, $2, $3, $4) on conflict do nothing returning 1',
    [sid, from, body, keyword]));
  if (!fresh) return twiml(); // Twilio retried a message we already handled
  if (!keyword) return twiml(); // e.g. a reply meant for the driver; never treated as consent
  const texts = smsTexts(programConfig());
  const reply = await asService((c) => applyKeyword(c, keyword, from, body, sid, texts));
  log('info', { msg: 'inbound sms keyword', keyword, from: maskPhone(from) });
  // With Advanced Opt-Out on, Twilio already answered STOP/START/HELP; answering again would double-text.
  if (keyword !== 'join' && env.marketing.twilioAdvancedOptOut) return twiml();
  return twiml(reply);
}

async function applyKeyword(c: Db, keyword: Keyword, from: string, body: string, sid: string, texts: ReturnType<typeof smsTexts>) {
  const user = await one<{ id: string }>(c, `select id from users where phone is not null and deleted_at is null
    and ('+1' || right(regexp_replace(phone, '[^0-9]', '', 'g'), 10)) = $1 order by phone_verified_at desc nulls last limit 1`, [from]);
  let k = await findContact(c, { phone: from, userId: user?.id });
  if (!k) k = await createContact(c, { phone: from, userId: user?.id, source: 'sms_keyword' });
  const inbound = `Inbound text "${body.trim().slice(0, 300)}" from ${from} to ${env.twilioFrom ?? 'our number'}.`;
  const m = (method: Method): ConsentMeta => ({ method, messageSid: sid, userId: user?.id ?? k!.user_id });
  if (keyword === 'stop') {
    const wasMarketing = k.sms_marketing === 'opted_in';
    // Carriers block everything from our number after STOP, so both text channels go off.
    await applyChannel(c, k, 'sms_marketing', 'opted_out', m('sms_reply_stop'), inbound);
    await applyChannel(c, k, 'sms_transactional', 'opted_out', m('sms_reply_stop'), inbound);
    await c.query('update marketing_contacts set sms_marketing_before_stop = $2 where id = $1', [k.id, wasMarketing || k.sms_marketing_before_stop]);
    await suppress(c, 'sms', from, 'stop');
    const uid = user?.id ?? k.user_id;
    if (uid) await c.query(`update user_preferences set sms_order_updates = false, sms_shift_alerts = false, sms_compliance = false, sms_payouts = false, updated_at = now() where user_id = $1`, [uid]);
    return texts.stop;
  }
  if (keyword === 'start') {
    await unsuppress(c, 'sms', from);
    await applyChannel(c, k, 'sms_transactional', 'opted_in', m('sms_reply_start'), `${inbound} Reply: ${texts.start}`);
    if (k.sms_marketing_before_stop) await applyChannel(c, k, 'sms_marketing', 'opted_in', m('sms_reply_start'), `${inbound} Reply: ${texts.start}`);
    await c.query('update marketing_contacts set sms_marketing_before_stop = false where id = $1', [k.id]);
    const uid = user?.id ?? k.user_id;
    if (uid) await c.query(`update user_preferences set sms_order_updates = true, sms_shift_alerts = true, sms_compliance = true, updated_at = now() where user_id = $1`, [uid]);
    return texts.start;
  }
  if (keyword === 'help') {
    await recordEvent(c, k, 'sms_transactional', 'help', m('sms_keyword'), `${inbound} Reply: ${texts.help}`);
    return texts.help;
  }
  // JOIN / SUBSCRIBE: keyword opt-in to offers. The confirmation is the reply to this message.
  await unsuppress(c, 'sms', from);
  await applyChannel(c, k, 'sms_marketing', 'opted_in', m('sms_keyword'), `${inbound} Reply: ${texts.marketingConfirmation}`);
  await rescore(c, k.id);
  return texts.marketingConfirmation;
}

// ---------------------------------------------------------------------------------------------------
// Resend webhook: complaints, bounces, engagement
// ---------------------------------------------------------------------------------------------------

export async function handleResendEvent(raw: string, h: { id: string | null; timestamp: string | null; signature: string | null }) {
  if (!validSvixSignature(env.marketing.resendWebhookSecret, h, raw)) return new Response('Invalid signature', { status: 403 });
  let evt: { type?: string; data?: { to?: string[] | string; bounce?: { type?: string } } };
  try { evt = JSON.parse(raw); } catch { return new Response('Bad JSON', { status: 400 }); }
  const to = ([] as string[]).concat(evt.data?.to ?? []).map((e) => normalizeEmail(e)).filter(Boolean) as string[];
  await asService(async (c) => {
    for (const email of to) {
      const k = await findContact(c, { email });
      if (evt.type === 'email.complained') {
        await suppress(c, 'email', email, 'complaint');
        if (k) await applyChannel(c, k, 'email_marketing', 'opted_out', { method: 'provider_complaint' }, `Spam complaint reported by the mailbox provider (Resend event ${h.id}).`);
      } else if (evt.type === 'email.bounced' && !/transient|soft/i.test(evt.data?.bounce?.type ?? '')) {
        await suppress(c, 'email', email, 'hard_bounce');
        if (k) await applyChannel(c, k, 'email_marketing', 'opted_out', { method: 'provider_bounce' }, `Hard bounce (Resend event ${h.id}).`);
      } else if ((evt.type === 'email.opened' || evt.type === 'email.clicked') && k) {
        await c.query(`update marketing_contacts set lead_status = 'engaged', updated_at = now() where id = $1 and lead_status in ('new', 'waitlist')`, [k.id]);
      }
      if (k) await rescore(c, k.id);
    }
  });
  return Response.json({ ok: true });
}

// ---------------------------------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------------------------------

export interface ContactFilter {
  channel?: ConsentChannel; status?: ConsentStatus; source?: string; in_service_area?: 'yes' | 'no' | 'unknown'; interested_as?: string; interest?: string;
  lead_status?: string; min_score?: number; q?: string; since?: string; limit?: number; offset?: number;
}

function contactWhere(f: ContactFilter) {
  const w: string[] = [];
  const a: unknown[] = [];
  const add = (sql: string, v: unknown) => { a.push(v); w.push(sql.replace('$?', `$${a.length}`)); };
  if (f.channel && f.status) w.push(`m.${f.channel} = '${f.status}'`); // both are enum-validated by zod
  if (f.source) add('m.source = $?', f.source);
  if (f.in_service_area === 'yes') w.push('m.in_service_area'); else if (f.in_service_area === 'no') w.push('m.in_service_area = false'); else if (f.in_service_area === 'unknown') w.push('m.in_service_area is null');
  if (f.interested_as) add('$? = any(m.interested_as)', f.interested_as);
  if (f.interest) add('$? = any(m.interests)', f.interest);
  if (f.lead_status) add('m.lead_status = $?', f.lead_status);
  if (f.min_score != null) add('m.lead_score >= $?', f.min_score);
  if (f.since) add('m.created_at >= $?::date', f.since);
  if (f.q) add(`(m.email ilike '%' || $? || '%' or m.phone_e164 like '%' || regexp_replace($?, '[^0-9]', '', 'g') || '%' or (m.first_name || ' ' || coalesce(m.last_name, '')) ilike '%' || $? || '%')`.replace(/\$\?/g, `$${a.length + 1}`), f.q);
  return { where: w.length ? `where ${w.join(' and ')}` : '', args: a };
}

export async function adminOverview() {
  return asService(async (c) => ({
    missing_config: missingConfig(),
    counts: await one(c, `select count(*)::int as contacts,
        count(*) filter (where sms_marketing = 'opted_in')::int as sms_marketing, count(*) filter (where email_marketing = 'opted_in')::int as email_marketing,
        count(*) filter (where sms_transactional = 'opted_in')::int as sms_transactional, count(*) filter (where lead_status = 'waitlist')::int as waitlist,
        count(*) filter (where lead_status = 'customer')::int as customers from marketing_contacts`),
    last_30_days: await many(c, `select channel, action, count(*)::int as n from consent_events where created_at > now() - interval '30 days' and action in ('opt_in', 'opt_out')
        group by channel, action order by channel, action`),
    by_source: await many(c, `select source, count(*)::int as n from marketing_contacts group by source order by n desc`),
    sends_30_days: await many(c, `select channel, status, count(*)::int as n from marketing_sends where created_at > now() - interval '30 days' group by channel, status order by channel, status`),
    sms_number: env.twilioFrom ?? null,
    advanced_opt_out: env.marketing.twilioAdvancedOptOut,
    webhooks: { twilio_sms: twilioWebhookUrl('/api/webhooks/twilio/sms'), resend: twilioWebhookUrl('/api/webhooks/resend') },
    keyword_replies: publicProgram().keyword_replies,
  }));
}

export async function adminContacts(f: ContactFilter) {
  const { where, args } = contactWhere(f);
  return asService(async (c) => ({
    total: (await one<{ n: number }>(c, `select count(*)::int as n from marketing_contacts m ${where}`, args))?.n ?? 0,
    rows: await many(c, `select m.id, m.first_name, m.last_name, m.email, m.phone_e164, m.zip, m.in_service_area, m.interested_as, m.interests, m.source, m.lead_score, m.lead_status,
        m.sms_transactional, m.sms_marketing, m.email_marketing, m.created_at, m.user_id
        from marketing_contacts m ${where} order by m.created_at desc limit ${Math.min(f.limit ?? 50, 200)} offset ${Math.max(0, f.offset ?? 0)}`, args),
  }));
}

/** Full consent history for one person: the proof to hand a carrier or a lawyer. */
export async function adminContactHistory(id: string) {
  return asService(async (c) => {
    const k = await one(c, `select ${CONTACT_COLS}, utm from marketing_contacts where id = $1`, [id]);
    if (!k) throw notFound('Contact');
    const events = await many(c, `select id, channel, action, method, consent_version, consent_text, consent_text_sha256, phone_e164, email, page_url, ip, user_agent,
        provider_message_sid, reason, created_at, row_hash from consent_events where contact_id = $1 order by id`, [id]);
    const chain = await one<{ ok: boolean }>(c, `with o as (select e.id, e.prev_hash, e.row_hash, lag(e.row_hash) over (order by e.id) as expected_prev, app.consent_event_row_hash(e.prev_hash, e) as recomputed from consent_events e)
        select bool_and(prev_hash = coalesce(expected_prev, 'genesis') and row_hash = recomputed) as ok from o`);
    return { contact: k, events, chain_ok: chain?.ok ?? true };
  });
}

const csvCell = (v: unknown) => {
  const s = v == null ? '' : Array.isArray(v) ? v.join(';') : v instanceof Date ? v.toISOString() : String(v);
  // Neutralize spreadsheet formulas and quote everything.
  return `"${(/^[=+\-@]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
};

/** CSV of people who can be marketed to on one channel right now: opted in and not suppressed. */
export async function adminExport(adminId: string, channel: 'sms_marketing' | 'email_marketing', f: ContactFilter, ip: string) {
  const { where, args } = contactWhere({ ...f, channel, status: 'opted_in' });
  const rows = await asService(async (c) => {
    const all = await many<Contact & { consent_at: Date | null }>(c, `select m.id, m.first_name, m.last_name, m.email, m.phone_e164, m.zip, m.in_service_area, m.interested_as, m.interests,
        m.source, m.lead_score, m.lead_status, m.timezone, ${channel === 'sms_marketing' ? 'm.sms_marketing_opted_in_at' : 'm.email_opted_in_at'} as consent_at
        from marketing_contacts m ${where} order by m.created_at`, args);
    const ok: typeof all = [];
    for (const r of all) if (!(await isSuppressed(c, channel === 'sms_marketing' ? 'sms' : 'email', channel === 'sms_marketing' ? r.phone_e164 : r.email))) ok.push(r);
    await adminAudit(c, { adminId, action: 'marketing.export', targetType: 'marketing', targetId: channel, note: `${ok.length} contacts`, next: { filters: f }, ip });
    return ok;
  });
  const cols = ['id', 'first_name', 'last_name', 'email', 'phone_e164', 'zip', 'in_service_area', 'interested_as', 'interests', 'source', 'lead_score', 'lead_status', 'timezone', 'consent_at'] as const;
  const csv = [cols.join(','), ...rows.map((r) => cols.map((k) => csvCell((r as unknown as Record<string, unknown>)[k])).join(','))].join('\n');
  return new Response(csv, { status: 200, headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="harvestrun-${channel}-${new Date().toISOString().slice(0, 10)}.csv"` } });
}

export async function adminOptOut(adminId: string, id: string, channels: ConsentChannel[], reason: string, ip: string) {
  await asService(async (c) => {
    const k = await one<Contact>(c, `select ${CONTACT_COLS} from marketing_contacts where id = $1 for update`, [id]);
    if (!k) throw notFound('Contact');
    const before = { sms_transactional: k.sms_transactional, sms_marketing: k.sms_marketing, email_marketing: k.email_marketing };
    for (const ch of channels) await applyChannel(c, k, ch, 'opted_out', { method: 'admin', adminId, reason, ip }, `Opted out by HarvestRun support at the person's request. Reason: ${reason}`);
    if (channels.includes('email_marketing')) await suppress(c, 'email', k.email, 'admin');
    if (channels.includes('sms_transactional') && channels.includes('sms_marketing')) await suppress(c, 'sms', k.phone_e164, 'admin');
    await rescore(c, k.id);
    await adminAudit(c, { adminId, action: 'marketing.opt_out', targetType: 'marketing_contact', targetId: id, note: reason, prev: before, next: { channels }, ip });
  });
  return adminContactHistory(id);
}
