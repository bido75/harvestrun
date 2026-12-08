// Signed Digital ID Pass QR tokens, built the same way as the pickup QR (src/server/pickup-qr.ts):
//   hid1.<base64url(JSON payload)>.<base64url(HMAC-SHA256)>
// with its own derived key, so a pickup token can never pass as an ID token or the other way round.
// The payload holds only the public badge ID, the pass role, the mint time, a 60 s expiry and a nonce:
// no name, SSN, phone, address or internal user id. Everything shown to the verifier is looked up live.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { PASS_TOKEN_TTL_S, type PassRole } from '@/domain/id-pass';
import { requireAuthSecret } from './env';

const PREFIX = 'hid1';
const ROLE_CODE: Record<PassRole, string> = { customer: 'c', farmer: 'f', gig_worker: 'w' };

interface Payload { v: 1; b: string; r: string; iat: number; exp: number; n: string }

const key = () => createHmac('sha256', requireAuthSecret()).update('harvestrun.id-pass.v1').digest();
const sign = (body: string) => createHmac('sha256', key()).update(`${PREFIX}.${body}`).digest('base64url');

export function mintPassToken(badge: string, role: PassRole, nowS = Math.floor(Date.now() / 1000)) {
  const payload: Payload = { v: 1, b: badge, r: ROLE_CODE[role], iat: nowS, exp: nowS + PASS_TOKEN_TTL_S, n: randomBytes(9).toString('base64url') };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return { token: `${PREFIX}.${body}.${sign(body)}`, expires_at: new Date(payload.exp * 1000).toISOString(), iat: payload.iat, exp: payload.exp };
}

/** Verifies the signature only (the caller checks the time window). Null for anything that isn't a valid hid1 token. */
export function readPassToken(token: string): { badge: string; role: PassRole; iat: number; exp: number; nonce: string } | null {
  const parts = token.trim().split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) return null;
  const [, body, sig] = parts;
  const want = Buffer.from(sign(body)), got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Payload;
    const role = (Object.entries(ROLE_CODE).find(([, c]) => c === p.r)?.[0]) as PassRole | undefined;
    if (p.v !== 1 || typeof p.b !== 'string' || !role || !Number.isInteger(p.iat) || !Number.isInteger(p.exp) || typeof p.n !== 'string') return null;
    return { badge: p.b, role, iat: p.iat, exp: p.exp, nonce: p.n };
  } catch {
    return null;
  }
}
