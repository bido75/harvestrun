// Marketing consent rules (pure, shared by app and server): the exact disclosure text next to each
// checkbox, the SMS program texts, phone normalization, STOP/START/HELP keyword matching, the marketing
// quiet-hours window, the frequency cap and lead scoring. The server is the source of truth for the
// business details (support contact, legal name...) and hands the rendered texts to the app, so the text
// a person saw is exactly the text stored in consent_events.

export const CONSENT_VERSION = '2026-12-v1';
export const BRAND = 'HarvestRun';
export const SMS_PROGRAM_NAME = 'HarvestRun Texts';

export const CONSENT_CHANNELS = ['sms_transactional', 'sms_marketing', 'email_marketing'] as const;
export type ConsentChannel = (typeof CONSENT_CHANNELS)[number];
export type ConsentStatus = 'opted_in' | 'opted_out' | 'never';

export const LEAD_SOURCES = ['sms_opt_in_page', 'landing', 'subscribe_page', 'signup', 'checkout', 'order_delivered', 'profile', 'sms_keyword', 'admin_import'] as const;
export type LeadSource = (typeof LEAD_SOURCES)[number];
export const INTERESTED_AS = ['customer', 'farmer', 'gig_worker'] as const;
export const INTERESTS = ['produce', 'fruit_u_pick', 'eggs_dairy', 'meat_butchered', 'live_animals', 'bulk_orders'] as const;
export const INTERESTED_AS_LABEL: Record<(typeof INTERESTED_AS)[number], string> = {
  customer: '🛒 Buying farm food', farmer: '🚜 Selling from my farm', gig_worker: '🚚 Delivering or farm shifts',
};
export const INTEREST_LABEL: Record<(typeof INTERESTS)[number], string> = {
  produce: 'Vegetables', fruit_u_pick: 'Fruit & U-pick', eggs_dairy: 'Eggs & dairy', meat_butchered: 'Butchered meat', live_animals: 'Live animals', bulk_orders: 'Bulk orders',
};

/** Business details that only the operator knows. Unset values render as a visible [PLACEHOLDER] so nobody ships them by accident. */
export interface ProgramConfig {
  legalName: string;
  supportEmail: string;
  supportPhone: string;
  postalAddress: string;
  /** Max marketing texts per rolling 30 days; also shown as "Up to N msgs/month". */
  smsMaxPerMonth: number;
  publicUrl: string;
}

export const smsFrequency = (cfg: Pick<ProgramConfig, 'smsMaxPerMonth'>) => `Up to ${cfg.smsMaxPerMonth} msgs/month`;

export interface Disclosure { channel: ConsentChannel; label: string; text: string; links: { label: string; path: string }[] }

/** The text shown directly next to each (unchecked, optional) checkbox. */
export function disclosures(cfg: ProgramConfig): Record<ConsentChannel, Disclosure> {
  const links = [{ label: 'SMS Terms', path: '/sms-terms' }, { label: 'Privacy Policy', path: '/privacy' }];
  return {
    sms_transactional: {
      channel: 'sms_transactional',
      label: 'Text me order and delivery updates from HarvestRun',
      text: 'Text me order and delivery updates from HarvestRun (order confirmations, driver on the way, delivered, substitutions). '
        + 'Message frequency varies by order. Message and data rates may apply. Reply STOP to opt out, HELP for help. Consent is not required to order.',
      links,
    },
    sms_marketing: {
      channel: 'sms_marketing',
      label: 'Yes, text me HarvestRun offers, seasonal farm drops and new-farm alerts',
      text: `Yes, text me HarvestRun offers, seasonal farm drops and new-farm alerts at the mobile number provided. ${smsFrequency(cfg)}. `
        + 'Message and data rates may apply. Reply STOP to cancel, HELP for help. Consent is not a condition of any purchase.',
      links,
    },
    email_marketing: {
      channel: 'email_marketing',
      label: 'Email me HarvestRun offers, seasonal picks and farm news',
      text: 'Email me HarvestRun offers, seasonal picks and farm news. Unsubscribe anytime with the link in every email.',
      links: [{ label: 'Privacy Policy', path: '/privacy' }],
    },
  };
}

/** Every SMS we send for the program. Each starts with the brand and the marketing ones carry STOP. */
export function smsTexts(cfg: ProgramConfig) {
  const site = cfg.publicUrl.replace(/\/$/, '');
  return {
    marketingConfirmation: `HarvestRun: You're subscribed to offers & farm drops. ${smsFrequency(cfg)}. Msg & data rates may apply. Reply HELP for help, STOP to cancel.`,
    stop: "HarvestRun: You're unsubscribed and will receive no more texts from us. Reply START to resubscribe.",
    start: "HarvestRun: You're resubscribed to HarvestRun texts. Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to cancel.",
    help: `HarvestRun: Help at ${cfg.supportEmail} or ${cfg.supportPhone}. Order & delivery texts and optional offers. Msg & data rates may apply. Reply STOP to cancel.`,
    sampleMarketing: `HarvestRun: Lea Farms just picked fresh strawberries near you. Order by 6pm for same-day delivery: ${site}/customer Reply STOP to opt out.`,
    sampleTransactional: `HarvestRun: Your driver Sam picked up your order from Shepherd Farms and is 15 min away. Track: ${site}/customer/orders Reply STOP to opt out.`,
  };
}

/** The "Text messaging and mobile information" section of the privacy policy (CTIA wording). */
export const SMS_PRIVACY_CLAUSE =
  'We do not sell, rent or share your mobile phone number or SMS opt-in data and consent with third parties or affiliates for their marketing or promotional purposes. '
  + 'Text messaging originator opt-in data and consent are excluded from all information-sharing described in this policy and will not be shared with any third parties. '
  + 'We share phone numbers only with service providers (such as our SMS carrier) that deliver our messages on our behalf.';

// ---------------------------------------------------------------------------------------------------
// Phones and emails
// ---------------------------------------------------------------------------------------------------

/** US/Canada mobile to E.164 (+1NXXNXXXXXX), or null. Rejects N11 service codes and 555-01XX fiction numbers. */
export function normalizeUsPhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let d = raw.replace(/[^0-9]/g, '');
  if (d.length === 11 && d.startsWith('1')) d = d.slice(1);
  if (!/^[2-9][0-9]{2}[2-9][0-9]{6}$/.test(d)) return null;
  const area = d.slice(0, 3), exch = d.slice(3, 6), line = d.slice(6);
  if (/^[2-9]11$/.test(area) || /^[2-9]11$/.test(exch)) return null;
  if (exch === '555' && /^01[0-9]{2}$/.test(line)) return null;
  if (/^(\d)\1{9}$/.test(d)) return null;
  return `+1${d}`;
}

export const normalizeEmail = (e: string | null | undefined) => (e ? e.trim().toLowerCase() : null);

/** For logs: +1******0123 and j***@example.com. */
export const maskPhone = (p: string | null | undefined) => (p ? `${p.slice(0, 2)}******${p.slice(-4)}` : null);
export const maskEmail = (e: string | null | undefined) => (e ? e.replace(/^(.)[^@]*@/, '$1***@') : null);

// ---------------------------------------------------------------------------------------------------
// Inbound SMS keywords (CTIA + the FCC "any reasonable means" opt-out rule)
// ---------------------------------------------------------------------------------------------------

export type Keyword = 'stop' | 'start' | 'help' | 'join';
const STOP_WORDS = new Set(['STOP', 'STOPALL', 'STOP ALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'REVOKE', 'OPTOUT', 'OPT OUT', 'STOP PLEASE', 'PLEASE STOP', 'REMOVE', 'REMOVE ME']);
const START_WORDS = new Set(['START', 'UNSTOP', 'YES']);
const HELP_WORDS = new Set(['HELP', 'INFO', 'SUPPORT']);
const JOIN_WORDS = new Set(['JOIN', 'SUBSCRIBE']);
// Longer messages that clearly ask us to stop texting. A message like "can you stop by the gate" is not an opt-out.
const STOP_PHRASES = [
  /\b(stop|quit|cease|no more)\b.{0,20}\b(text|texts|texting|messag\w*|sms)\b/i,
  /\b(don'?t|do not|never)\b.{0,10}\b(text|message|contact)\b.{0,10}\b(me|us|again)\b/i,
  /\b(remove|take)\b.{0,10}\bme\b.{0,20}\b(list|texts?|messages?)\b/i,
  /\b(unsubscribe|opt\s?-?\s?out|revoke)\b/i,
];

/** Classifies an inbound text. Exact keywords always count; free text counts only when it clearly asks to stop. */
export function classifyInbound(body: string, optOutType?: string | null): Keyword | null {
  const t = (optOutType ?? '').trim().toUpperCase();
  if (t === 'STOP') return 'stop';
  if (t === 'START') return 'start';
  if (t === 'HELP') return 'help';
  const norm = body.trim().toUpperCase().replace(/[^A-Z ]/g, '').replace(/\s+/g, ' ').trim();
  if (STOP_WORDS.has(norm)) return 'stop';
  if (START_WORDS.has(norm)) return 'start';
  if (HELP_WORDS.has(norm)) return 'help';
  if (JOIN_WORDS.has(norm)) return 'join';
  if (STOP_PHRASES.some((re) => re.test(body))) return 'stop';
  return null;
}

// ---------------------------------------------------------------------------------------------------
// Sending rules
// ---------------------------------------------------------------------------------------------------

/** Marketing texts go out only 8:00 am to 8:00 pm in the recipient's time zone (covers FL/OK-style state rules). */
export const MARKETING_SMS_WINDOW = { startHour: 8, endHour: 20 } as const;

export function localHour(now: Date, timeZone: string): number {
  const tz = safeZone(timeZone);
  const h = new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: tz }).formatToParts(now).find((p) => p.type === 'hour')?.value;
  return Number(h ?? 12) % 24;
}

export function safeZone(timeZone: string | null | undefined) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timeZone ?? undefined });
    return timeZone || 'America/New_York';
  } catch {
    return 'America/New_York';
  }
}

export const inMarketingWindow = (now: Date, timeZone: string) => {
  const h = localHour(now, timeZone);
  return h >= MARKETING_SMS_WINDOW.startHour && h < MARKETING_SMS_WINDOW.endHour;
};

export type SendBlock = 'not_opted_in' | 'suppressed' | 'quiet_hours' | 'frequency_cap' | 'no_address';

/** Whether one marketing message may go out now. `sentLast30d` counts marketing texts already sent to this person. */
export function marketingSendBlock(p: {
  channel: 'sms' | 'email'; status: ConsentStatus; suppressed: boolean; hasAddress: boolean; now: Date; timeZone: string; sentLast30d: number; maxPerMonth: number;
}): SendBlock | null {
  if (!p.hasAddress) return 'no_address';
  if (p.status !== 'opted_in') return 'not_opted_in';
  if (p.suppressed) return 'suppressed';
  if (p.channel === 'sms') {
    if (!inMarketingWindow(p.now, p.timeZone)) return 'quiet_hours';
    if (p.sentLast30d >= p.maxPerMonth) return 'frequency_cap';
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------
// Lead scoring
// ---------------------------------------------------------------------------------------------------

export function leadScore(l: {
  in_service_area: boolean | null; sms_marketing: ConsentStatus; email_marketing: ConsentStatus; verified: boolean; interests: string[]; has_ordered: boolean;
}): number {
  let s = 0;
  if (l.in_service_area) s += 30;
  if (l.sms_marketing === 'opted_in') s += 20;
  if (l.email_marketing === 'opted_in') s += 15;
  if (l.verified) s += 15;
  s += Math.min(30, 10 * new Set(l.interests).size);
  if (l.has_ordered) s += 20;
  return Math.min(100, s);
}

export function leadStatus(l: { has_ordered: boolean; in_service_area: boolean | null; engaged: boolean; all_opted_out: boolean }) {
  if (l.has_ordered) return 'customer' as const;
  if (l.all_opted_out) return 'unsubscribed' as const;
  if (l.engaged) return 'engaged' as const;
  if (l.in_service_area === false) return 'waitlist' as const;
  return 'new' as const;
}
