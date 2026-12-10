// Email/password + one-time-code auth with rotating refresh sessions.
// Access tokens: HS256 JWT (15 min) carrying the session id; every request re-checks the session.
import { createHash, createHmac, randomBytes, randomInt, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { UserRole } from '@/domain/types';
import { asService, one, many, type Db } from './db';
import { env, requireAuthSecret } from './env';
import { HttpError, unauthorized, forbidden } from './errors';

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number, opts: object) => Promise<Buffer>;
const ACCESS_TTL_S = 15 * 60;
const REFRESH_TTL_DAYS = 30;
const CODE_TTL_MIN = 10;

// ---------------------------------------------------------------------------
// Passwords
// ---------------------------------------------------------------------------
export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(pw: string, stored: string | null): Promise<boolean> {
  if (!stored) return false;
  const [algo, N, r, p, salt, key] = stored.split('$');
  if (algo !== 'scrypt') return false;
  const expected = Buffer.from(key, 'base64');
  const got = await scrypt(pw, Buffer.from(salt, 'base64'), expected.length, { N: Number(N), r: Number(r), p: Number(p) });
  return got.length === expected.length && timingSafeEqual(got, expected);
}

export function validatePasswordStrength(pw: string): string | null {
  if (pw.length < 10) return 'Use at least 10 characters';
  if (!/[a-zA-Z]/.test(pw) || !/[0-9]/.test(pw)) return 'Use letters and numbers';
  return null;
}

// ---------------------------------------------------------------------------
// JWT (HS256)
// ---------------------------------------------------------------------------
const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/**
 * Informational claims carried in the access token so the app can render state without a round trip.
 * They never authorize anything on the server: authenticate() re-reads the session and user row on every request.
 */
export interface AccessClaims { phone_verified?: boolean }

export function signAccessToken(userId: string, sessionId: string, now = Math.floor(Date.now() / 1000), claims: AccessClaims = {}) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ sub: userId, sid: sessionId, iat: now, exp: now + ACCESS_TTL_S, iss: 'harvestrun', ...claims }));
  const sig = createHmac('sha256', requireAuthSecret()).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}

export function verifyAccessToken(token: string): ({ sub: string; sid: string; exp: number } & AccessClaims) | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const expected = createHmac('sha256', requireAuthSecret()).update(`${parts[0]}.${parts[1]}`).digest();
  const given = Buffer.from(parts[2], 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
    if (p.iss !== 'harvestrun' || typeof p.exp !== 'number' || p.exp < Date.now() / 1000) return null;
    return p;
  } catch {
    return null;
  }
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Current claims for a user, read inside the caller's transaction so a just-committed change is included. */
export async function claimsFor(c: Db, userId: string): Promise<AccessClaims> {
  const r = await one<{ phone_verified: boolean }>(c, 'select phone_verified_at is not null as phone_verified from users where id = $1', [userId]);
  return { phone_verified: !!r?.phone_verified };
}

/** A fresh access token for an existing session (after a verification changed the user's claims). */
export async function reissueAccessToken(c: Db, userId: string, sessionId: string): Promise<{ access_token: string; expires_in: number }> {
  return { access_token: signAccessToken(userId, sessionId, undefined, await claimsFor(c, userId)), expires_in: ACCESS_TTL_S };
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------
export interface SessionTokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

export async function createSession(c: Db, userId: string, meta: { ip?: string; userAgent?: string; deviceId?: string }): Promise<SessionTokens> {
  const refresh = randomBytes(32).toString('base64url');
  const deviceId = meta.deviceId && /^[A-Za-z0-9._-]{8,100}$/.test(meta.deviceId) ? meta.deviceId : null;
  if (deviceId) {
    // Spec: a gig worker signing in on a device we have not seen before must pass a selfie check
    // before going online. The very first device on an account is the enrolment, not a new device.
    const seen = await one<{ known: boolean; any: boolean }>(c,
      `select bool_or(device_id = $2) as known, count(*) filter (where device_id is not null) > 0 as any from sessions where user_id = $1`, [userId, deviceId]);
    if (seen?.any && !seen.known) {
      await c.query('update worker_profiles set next_selfie_required = true, is_online = false where user_id = $1', [userId]);
    }
  }
  const s = await one<{ id: string }>(
    c,
    `insert into sessions (user_id, refresh_hash, ip, user_agent, device_id, expires_at)
     values ($1, $2, $3, $4, $5, now() + make_interval(days => $6)) returning id`,
    [userId, sha256(refresh), meta.ip ?? null, meta.userAgent?.slice(0, 300) ?? null, deviceId, REFRESH_TTL_DAYS],
  );
  return { access_token: signAccessToken(userId, s!.id, undefined, await claimsFor(c, userId)), refresh_token: `${s!.id}.${refresh}`, expires_in: ACCESS_TTL_S };
}

/** Rotate a refresh token. Reuse of an old token revokes the whole session (theft detection). */
export async function refreshSession(refreshToken: string): Promise<SessionTokens> {
  const [sid, secret] = refreshToken.split('.');
  if (!sid || !secret) throw unauthorized('Session expired, sign in again');
  if (!/^[0-9a-f-]{36}$/i.test(sid)) throw unauthorized('Session expired, sign in again');
  const out = await asService(async (c) => {
    const s = await one<{ id: string; user_id: string; refresh_hash: string; revoked_at: string | null; expires_at: Date }>(
      c, 'select * from sessions where id = $1 for update', [sid],
    );
    if (!s || s.revoked_at || new Date(s.expires_at) < new Date()) return null;
    if (s.refresh_hash !== sha256(secret)) {
      // Reuse of a rotated token: revoke the session (committed, so the thief's token dies too).
      await c.query('update sessions set revoked_at = now() where id = $1', [sid]);
      return null;
    }
    const next = randomBytes(32).toString('base64url');
    await c.query('update sessions set refresh_hash = $2, last_used_at = now() where id = $1', [sid, sha256(next)]);
    return { access_token: signAccessToken(s.user_id, sid, undefined, await claimsFor(c, s.user_id)), refresh_token: `${sid}.${next}`, expires_in: ACCESS_TTL_S };
  });
  if (!out) throw unauthorized('Session expired, sign in again');
  return out;
}

export async function revokeSession(sessionId: string) {
  await asService((c) => c.query('update sessions set revoked_at = now() where id = $1 and revoked_at is null', [sessionId]));
}

// ---------------------------------------------------------------------------
// One-time codes (sign-in by code, email verification, password reset)
// ---------------------------------------------------------------------------
export type CodePurpose = 'login' | 'verify_email' | 'reset_password' | 'verify_phone';

export async function issueCode(c: Db, target: { email?: string; phone?: string }, purpose: CodePurpose): Promise<string> {
  const recent = await one<{ n: number }>(
    c,
    `select count(*)::int as n from auth_codes
      where (lower(email) = lower($1) or phone = $2) and created_at > now() - interval '1 hour'`,
    [target.email ?? null, target.phone ?? null],
  );
  if ((recent?.n ?? 0) >= 5) throw new HttpError(429, 'Too many codes requested. Try again in an hour.', 'rate_limited');
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  await c.query(
    `insert into auth_codes (email, phone, purpose, code_hash, expires_at)
     values ($1, $2, $3, $4, now() + make_interval(mins => $5))`,
    [target.email?.toLowerCase() ?? null, target.phone ?? null, purpose, sha256(code), CODE_TTL_MIN],
  );
  return code;
}

export async function consumeCode(c: Db, target: { email?: string; phone?: string }, purpose: CodePurpose, code: string): Promise<boolean> {
  const row = await one<{ id: string; code_hash: string; attempts: number }>(
    c,
    `select id, code_hash, attempts from auth_codes
      where (lower(email) = lower($1) or phone = $2) and purpose = $3 and consumed_at is null and expires_at > now()
      order by created_at desc limit 1 for update`,
    [target.email ?? null, target.phone ?? null, purpose],
  );
  if (!row || row.attempts >= 5) return false;
  if (row.code_hash !== sha256(code.trim())) {
    await c.query('update auth_codes set attempts = attempts + 1 where id = $1', [row.id]);
    return false;
  }
  await c.query('update auth_codes set consumed_at = now() where id = $1', [row.id]);
  return true;
}

// ---------------------------------------------------------------------------
// Request authentication
// ---------------------------------------------------------------------------
export interface AuthContext {
  userId: string;
  sessionId: string;
  email: string;
  fullName: string;
  roles: Set<UserRole>;
  /** Read from the database on every request (the token claim is only a hint for the app). */
  phoneVerified: boolean;
}

export async function authenticate(request: Request): Promise<AuthContext | null> {
  const header = request.headers.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : new URL(request.url).searchParams.get('access_token');
  if (!token) return null;
  const claims = verifyAccessToken(token);
  if (!claims) throw unauthorized('Session expired, sign in again');
  return asService(async (c) => {
    const rows = await many<{ email: string; full_name: string; is_suspended: boolean; phone_verified: boolean; role: UserRole | null; revoked_at: string | null }>(
      c,
      `select u.email, u.full_name, u.is_suspended, u.phone_verified_at is not null as phone_verified, r.role, s.revoked_at
         from sessions s join users u on u.id = s.user_id
         left join user_roles r on r.user_id = u.id
        where s.id = $1 and s.user_id = $2`,
      [claims.sid, claims.sub],
    );
    if (!rows.length || rows[0].revoked_at) throw unauthorized('Session expired, sign in again');
    if (rows[0].is_suspended) throw forbidden('This account is suspended');
    return {
      userId: claims.sub,
      sessionId: claims.sid,
      email: rows[0].email,
      fullName: rows[0].full_name,
      roles: new Set(rows.map((r) => r.role).filter(Boolean) as UserRole[]),
      phoneVerified: rows[0].phone_verified,
    };
  });
}

export function assertRole(ctx: AuthContext, allowed: UserRole[]) {
  if (allowed.some((r) => ctx.roles.has(r)) || ctx.roles.has('admin')) return;
  throw forbidden(`This needs a ${allowed.map((r) => r.replace('_', ' ')).join(' or ')} account`);
}

export const devCodesEnabled = () => env.devAuthCodes;
