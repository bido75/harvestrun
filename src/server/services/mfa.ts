// Two-step sign-in with an authenticator app (TOTP). Optional for everyone; admins are told to set it up
// at sign-in (see accounts.signIn). Secrets are encrypted at rest and never returned after enrolment.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { base32Encode, otpauthUri, verifyTotp } from '@/domain/totp';
import { createSession, type SessionTokens } from '../auth';
import { asService, one } from '../db';
import { requireAuthSecret } from '../env';
import { conflict, invalid, unauthorized } from '../errors';
import { audit } from '../http';

const TICKET_TTL_S = 300;
const key = (label: string) => createHash('sha256').update(`harvestrun:${label}:${requireAuthSecret()}`).digest();

function encryptSecret(secret: Buffer): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key('totp'), iv);
  const ct = Buffer.concat([c.update(secret), c.final()]);
  return `v1.${Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64url')}`;
}

function decryptSecret(stored: string): Buffer {
  const [v, body] = stored.split('.');
  if (v !== 'v1' || !body) throw new Error('unknown totp secret format');
  const raw = Buffer.from(body, 'base64url');
  const d = createDecipheriv('aes-256-gcm', key('totp'), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]);
}

type Row = { email: string; totp_secret_enc: string | null; totp_enabled_at: Date | null; totp_last_step: string | null };

async function loadRow(userId: string) {
  return asService((c) => one<Row>(c, 'select email, totp_secret_enc, totp_enabled_at, totp_last_step from users where id = $1', [userId]));
}

/** Starts enrolment. Returns the secret once so the app can show it; nothing changes sign-in until confirmed. */
export async function enrollTotp(userId: string) {
  const row = await loadRow(userId);
  if (!row) throw unauthorized();
  if (row.totp_enabled_at) throw conflict('Two-step sign-in is already on. Turn it off first to set a new app.');
  const secret = randomBytes(20);
  await asService((c) => c.query('update users set totp_secret_enc = $2, totp_last_step = null where id = $1', [userId, encryptSecret(secret)]));
  const b32 = base32Encode(secret);
  return { secret: b32, otpauth_uri: otpauthUri(b32, row.email) };
}

/** Confirms the first code, which turns two-step sign-in on. */
export async function confirmTotp(userId: string, code: string, ip: string) {
  const row = await loadRow(userId);
  if (!row?.totp_secret_enc) throw invalid('Start the setup first');
  if (row.totp_enabled_at) throw conflict('Two-step sign-in is already on');
  const step = verifyTotp(decryptSecret(row.totp_secret_enc), code, Date.now());
  if (step === null) throw invalid('That code did not match. Check the time on your phone and try again.');
  await asService(async (c) => {
    await c.query('update users set totp_enabled_at = now(), totp_last_step = $2 where id = $1', [userId, step]);
    await audit(c, userId, 'user.mfa_enabled', 'user', userId, {}, ip);
  });
  return { enabled: true };
}

/** Turns two-step sign-in off. Needs a current code so a stolen session can't switch it off. */
export async function disableTotp(userId: string, code: string, ip: string) {
  const row = await loadRow(userId);
  if (!row?.totp_enabled_at || !row.totp_secret_enc) throw invalid('Two-step sign-in is not on');
  const step = verifyTotp(decryptSecret(row.totp_secret_enc), code, Date.now(), row.totp_last_step === null ? null : Number(row.totp_last_step));
  if (step === null) throw invalid('That code did not match');
  await asService(async (c) => {
    await c.query('update users set totp_secret_enc = null, totp_enabled_at = null, totp_last_step = null where id = $1', [userId]);
    await audit(c, userId, 'user.mfa_disabled', 'user', userId, {}, ip);
  });
  return { enabled: false };
}

/** Short-lived ticket issued after the password is right and before the code is checked. */
export function mfaTicket(userId: string, nowS = Math.floor(Date.now() / 1000)) {
  const body = Buffer.from(JSON.stringify({ u: userId, exp: nowS + TICKET_TTL_S, n: randomBytes(9).toString('base64url') })).toString('base64url');
  return `mfa.${body}.${createHmac('sha256', key('mfa-ticket')).update(body).digest('base64url')}`;
}

export function readMfaTicket(ticket: string): string | null {
  const [p, body, sig] = ticket.split('.');
  if (p !== 'mfa' || !body || !sig) return null;
  const want = Buffer.from(createHmac('sha256', key('mfa-ticket')).update(body).digest('base64url'));
  const got = Buffer.from(sig);
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { u: string; exp: number };
  return payload.exp > Math.floor(Date.now() / 1000) ? payload.u : null;
}

/** Second step of sign-in: ticket plus a current code. Creates the session on success. */
export async function completeMfaLogin(ticket: string, code: string, meta: { ip: string; userAgent?: string; deviceId?: string }): Promise<SessionTokens> {
  const userId = readMfaTicket(ticket);
  if (!userId) throw unauthorized('Sign in again');
  const row = await loadRow(userId);
  if (!row?.totp_enabled_at || !row.totp_secret_enc) throw unauthorized('Sign in again');
  const last = row.totp_last_step === null ? null : Number(row.totp_last_step);
  const step = verifyTotp(decryptSecret(row.totp_secret_enc), code, Date.now(), last);
  if (step === null) {
    await asService((c) => audit(c, userId, 'auth.mfa_failed', 'user', userId, {}, meta.ip));
    throw unauthorized('That code did not match');
  }
  // Atomic: only one request can take a given step, so a code can't be used twice.
  const won = await asService((c) => one<{ id: string }>(c,
    'update users set totp_last_step = $2 where id = $1 and (totp_last_step is null or totp_last_step < $2) returning id', [userId, step]));
  if (!won) throw unauthorized('That code was already used. Wait for the next one.');
  return asService((c) => createSession(c, userId, meta));
}

