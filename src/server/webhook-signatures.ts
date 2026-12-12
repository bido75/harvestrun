// Signature checks for inbound provider webhooks (Twilio SMS, Resend via Svix) and the signed
// unsubscribe tokens in marketing emails. All comparisons are constant time.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { requireAuthSecret } from './env';

const same = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** Case-sensitive, code-unit order (Twilio's "Unix-style" sort). */
const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Twilio: base64(HMAC-SHA1(authToken, url + each POST param name+value sorted by name)).
 * `url` must be the exact public URL Twilio called (build it from PUBLIC_APP_URL, never from Host).
 */
export function twilioSignature(authToken: string, url: string, params: Record<string, string>) {
  const data = url + Object.keys(params).sort(byCodeUnit).map((k) => k + params[k]).join('');
  return createHmac('sha1', authToken).update(Buffer.from(data, 'utf8')).digest('base64');
}

export function validTwilioSignature(authToken: string | undefined, url: string, params: Record<string, string>, header: string | null) {
  if (!authToken || !header) return false;
  return same(twilioSignature(authToken, url, params), header);
}

/**
 * Svix (Resend webhooks): HMAC-SHA256 with the base64 secret after "whsec_", over "id.timestamp.body".
 * The header holds space-separated "v1,<base64>" entries; any match passes. Older than 5 minutes fails.
 */
export function validSvixSignature(secret: string | undefined, headers: { id: string | null; timestamp: string | null; signature: string | null }, body: string, nowS = Math.floor(Date.now() / 1000)) {
  if (!secret || !headers.id || !headers.timestamp || !headers.signature) return false;
  const ts = Number(headers.timestamp);
  if (!Number.isFinite(ts) || Math.abs(nowS - ts) > 300) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const want = createHmac('sha256', key).update(`${headers.id}.${headers.timestamp}.${body}`).digest('base64');
  return headers.signature.split(' ').some((part) => {
    const [v, sig] = part.split(',');
    return v === 'v1' && !!sig && same(sig, want);
  });
}

// ---------------------------------------------------------------------------------------------------
// Unsubscribe tokens: hun1.<base64url(JSON)>.<base64url(HMAC)>, key derived from AUTH_SECRET.
// They carry the contact id and channel, never an address, and stay valid for 120 days.
// ---------------------------------------------------------------------------------------------------
const PREFIX = 'hun1';
const TOKEN_TTL_S = 120 * 24 * 3600;
const key = () => createHmac('sha256', requireAuthSecret()).update('harvestrun.unsubscribe.v1').digest();
const sign = (body: string) => createHmac('sha256', key()).update(`${PREFIX}.${body}`).digest('base64url');

export type UnsubChannel = 'email' | 'sms' | 'all';

export function mintUnsubscribeToken(contactId: string, channel: UnsubChannel, nowS = Math.floor(Date.now() / 1000)) {
  const body = Buffer.from(JSON.stringify({ c: contactId, ch: channel, exp: nowS + TOKEN_TTL_S })).toString('base64url');
  return `${PREFIX}.${body}.${sign(body)}`;
}

export function readUnsubscribeToken(token: string, nowS = Math.floor(Date.now() / 1000)): { contactId: string; channel: UnsubChannel } | null {
  const parts = token.trim().split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX || !same(sign(parts[1]), parts[2])) return null;
  try {
    const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { c?: unknown; ch?: unknown; exp?: unknown };
    if (typeof p.c !== 'string' || !/^[0-9a-f-]{36}$/.test(p.c) || !['email', 'sms', 'all'].includes(p.ch as string) || typeof p.exp !== 'number' || p.exp < nowS) return null;
    return { contactId: p.c, channel: p.ch as UnsubChannel };
  } catch {
    return null;
  }
}
