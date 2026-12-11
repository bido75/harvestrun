// Backup phone verification (OTP fallback). The primary path is unchanged: accounts.requestPhoneCode / verifyPhone
// text a code from our own Twilio number. When that fails, times out or the code never arrives, the app switches
// to one of these providers (src/server/providers/otp-fallback.ts), and the user can also pick "Use backup OTP
// verification" directly (stuck, changing number, recovering the account, lost authenticator app).
//
// Purposes:
//   onboarding, phone_change  need a signed-in session; the verified number goes on that account.
//   recovery                  no session: the number must already be verified on exactly one active account
//                             without two-step sign-in or admin rights. Success signs that account in.
//   mfa_fallback              the password step is done (MFA ticket) and the authenticator is unavailable: the number
//                             must be the account's verified number. Not for admins. Success signs the account in.
//
// Guardrails: per-phone, per-user and per-IP limits counted in Postgres (otp_verification_events), a cooldown
// between sends, and every attempt (sent, verified, rejected, rate limited, provider error) is recorded.
// On success one transaction updates the phone fields, re-evaluates worker tiers, writes the audit rows and mints
// the platform's own tokens with the new phone_verified claim.
import { createSession, reissueAccessToken, type AuthContext } from '../auth';
import { asService, one, type Db } from '../db';
import { HttpError, conflict, unauthorized } from '../errors';
import { audit } from '../http';
import {
  assertProviderAvailable, otpProviders, type FallbackChannel, type FallbackProvider,
} from '../providers/otp-fallback';
import { readMfaTicket } from './mfa';
import { evaluateIn } from './worker-gates';

export const OTP_PURPOSES = ['onboarding', 'phone_change', 'recovery', 'mfa_fallback'] as const;
export type OtpPurpose = (typeof OTP_PURPOSES)[number];
const SESSION_PURPOSES: ReadonlySet<OtpPurpose> = new Set(['onboarding', 'phone_change']);

export const OTP_LIMITS = {
  startsPerPhonePerHour: 5,
  startCooldownS: 30,
  startsPerUserPerHour: 10,
  startsPerIpPerHour: 20,
  failuresPerPhonePerHour: 10,
  failuresPerIpPerHour: 30,
} as const;

export interface OtpMeta { ip: string; userAgent?: string; deviceId?: string }
interface Subject { userId: string | null; reason?: string }
type EventStatus = 'started' | 'verified' | 'rejected' | 'rate_limited' | 'provider_error';

const validIp = (ip: string) => (/^[0-9a-fA-F:.]+$/.test(ip) && ip.length <= 45 ? ip : null);

async function record(c: Db, e: { userId: string | null; phone: string; purpose: OtpPurpose; provider: string; channel?: string | null; status: EventStatus; reason?: string | null }, meta: OtpMeta) {
  await c.query(
    `insert into otp_verification_events (user_id, phone_e164, purpose, provider, channel, status, reason, ip_address, user_agent)
     values ($1, $2, $3, $4, $5, $6, $7, $8::inet, $9)`,
    [e.userId, e.phone, e.purpose, e.provider, e.channel ?? null, e.status, e.reason ?? null, validIp(meta.ip), meta.userAgent?.slice(0, 400) ?? null]);
}

/** Who this verification is for. Throws only for caller errors that write nothing. */
async function resolveSubject(c: Db, purpose: OtpPurpose, phone: string, ctx: AuthContext | null, mfaTicket?: string): Promise<Subject> {
  if (SESSION_PURPOSES.has(purpose)) {
    if (!ctx) throw unauthorized('Sign in to verify a phone number');
    return { userId: ctx.userId };
  }
  if (purpose === 'mfa_fallback') {
    const userId = mfaTicket ? readMfaTicket(mfaTicket) : null;
    if (!userId) throw unauthorized('Sign in again');
    const u = await one<{ phone: string | null; phone_verified: boolean; totp_on: boolean; admin: boolean }>(c,
      `select phone, phone_verified_at is not null as phone_verified, totp_enabled_at is not null as totp_on,
              exists (select 1 from user_roles r where r.user_id = users.id and r.role = 'admin') as admin
         from users where id = $1 and not is_suspended and deleted_at is null`, [userId]);
    if (!u || !u.totp_on) return { userId, reason: 'not_eligible' };
    // Admin tools need the authenticator app; a text message is not a substitute there.
    if (u.admin) return { userId, reason: 'admin_needs_authenticator' };
    if (!u.phone_verified || u.phone !== phone) return { userId, reason: 'phone_mismatch' };
    return { userId };
  }
  // recovery
  const rows = await c.query<{ id: string; totp_on: boolean; admin: boolean }>(
    `select id, totp_enabled_at is not null as totp_on,
            exists (select 1 from user_roles r where r.user_id = users.id and r.role = 'admin') as admin
       from users where phone = $1 and phone_verified_at is not null and not is_suspended and deleted_at is null`, [phone]);
  if (rows.rows.length !== 1) return { userId: null, reason: rows.rows.length ? 'ambiguous_number' : 'unknown_number' };
  const u = rows.rows[0];
  // Accounts with two-step sign-in recover through password + mfa_fallback, so a SIM swap alone can't take them over.
  if (u.totp_on || u.admin) return { userId: null, reason: 'not_eligible' };
  return { userId: u.id };
}

async function count(c: Db, sql: string, params: unknown[]) {
  return (await one<{ n: number }>(c, sql, params))?.n ?? 0;
}

/** Null when allowed, otherwise the reason (and seconds to wait). */
async function startLimit(c: Db, phone: string, userId: string | null, ip: string): Promise<{ reason: string; retryAfterS: number } | null> {
  const last = await one<{ age_s: number }>(c,
    `select extract(epoch from now() - max(created_at))::int as age_s from otp_verification_events where phone_e164 = $1 and status = 'started'`, [phone]);
  if (last?.age_s != null && last.age_s < OTP_LIMITS.startCooldownS) return { reason: 'cooldown', retryAfterS: OTP_LIMITS.startCooldownS - last.age_s };
  const hour = `created_at > now() - interval '1 hour' and status = 'started'`;
  if (await count(c, `select count(*)::int n from otp_verification_events where phone_e164 = $1 and ${hour}`, [phone]) >= OTP_LIMITS.startsPerPhonePerHour) {
    return { reason: 'phone_limit', retryAfterS: 3600 };
  }
  if (userId && await count(c, `select count(*)::int n from otp_verification_events where user_id = $1 and ${hour}`, [userId]) >= OTP_LIMITS.startsPerUserPerHour) {
    return { reason: 'user_limit', retryAfterS: 3600 };
  }
  const ipv = validIp(ip);
  if (ipv && await count(c, `select count(*)::int n from otp_verification_events where ip_address = $1::inet and ${hour}`, [ipv]) >= OTP_LIMITS.startsPerIpPerHour) {
    return { reason: 'ip_limit', retryAfterS: 3600 };
  }
  return null;
}

async function verifyLimit(c: Db, phone: string, ip: string): Promise<string | null> {
  const fails = `created_at > now() - interval '1 hour' and status = 'rejected'`;
  if (await count(c, `select count(*)::int n from otp_verification_events where phone_e164 = $1 and ${fails}`, [phone]) >= OTP_LIMITS.failuresPerPhonePerHour) return 'phone_failures';
  const ipv = validIp(ip);
  if (ipv && await count(c, `select count(*)::int n from otp_verification_events where ip_address = $1::inet and ${fails}`, [ipv]) >= OTP_LIMITS.failuresPerIpPerHour) return 'ip_failures';
  return null;
}

const rateLimited = (retryAfterS = 3600) =>
  new HttpError(429, retryAfterS < 120 ? `Wait ${retryAfterS} seconds before asking for another code` : 'Too many verification attempts. Try again in an hour.', 'rate_limited', { retry_after_s: retryAfterS });

/** Which backup providers this server offers (the app hides the option when the list is empty). */
export function fallbackOptions() {
  const providers = otpProviders().available();
  // Providers in order of preference (Firebase first). Voice calls come from Twilio Verify only.
  return { providers, channels: (providers.includes('twilio_verify') ? ['sms', 'call'] : providers.length ? ['sms'] : []) as FallbackChannel[] };
}

/**
 * Starts a backup verification. twilio_verify: the server sends the code. firebase_phone: the app sends it with
 * Firebase right after this call, so here we only check eligibility and rate limits and record the attempt.
 * Answers the same way for unknown numbers on recovery.
 */
export async function startFallback(
  input: { phone: string; purpose: OtpPurpose; provider?: FallbackProvider; channel: FallbackChannel; mfa_ticket?: string },
  ctx: AuthContext | null, meta: OtpMeta,
) {
  const provider: FallbackProvider = input.provider ?? 'twilio_verify';
  assertProviderAvailable(provider);
  // Decide and record limit hits in one committed transaction, then throw after commit.
  const decision = await asService(async (c) => {
    const subject = await resolveSubject(c, input.purpose, input.phone, ctx, input.mfa_ticket);
    const limit = await startLimit(c, input.phone, subject.userId, meta.ip);
    if (limit) {
      await record(c, { userId: subject.userId, phone: input.phone, purpose: input.purpose, provider, channel: input.channel, status: 'rate_limited', reason: limit.reason }, meta);
      return { limit };
    }
    if (subject.userId && SESSION_PURPOSES.has(input.purpose)) {
      const taken = await one(c, 'select 1 from users where phone = $1 and id <> $2 and phone_verified_at is not null', [input.phone, subject.userId]);
      if (taken) return { taken: true as const };
    }
    if (subject.reason) {
      await record(c, { userId: subject.userId, phone: input.phone, purpose: input.purpose, provider, channel: input.channel, status: 'rejected', reason: subject.reason }, meta);
    }
    return { subject };
  });
  if ('limit' in decision && decision.limit) throw rateLimited(decision.limit.retryAfterS);
  if ('taken' in decision) throw conflict('That phone number is already verified on another account');
  const subject = decision.subject!;
  const base = { provider, channel: input.channel, retry_after_s: OTP_LIMITS.startCooldownS };
  if (subject.reason) {
    if (input.purpose === 'mfa_fallback' && subject.reason === 'admin_needs_authenticator') {
      throw new HttpError(403, 'Admin accounts must use the authenticator app. Ask a super admin to reset two-step sign-in.', 'two_step_required');
    }
    if (input.purpose === 'mfa_fallback') throw unauthorized('Use the verified phone number on this account');
    // recovery: no account enumeration and no SMS pumping to unknown numbers (Twilio). For Firebase the app sends
    // anyway, so the answer looks the same; Firebase's own app checks and our per-IP limit cap that traffic.
    return { sent: true, ...base };
  }
  if (provider === 'firebase_phone') {
    await asService((c) => record(c, { userId: subject.userId, phone: input.phone, purpose: input.purpose, provider, channel: 'sms', status: 'started', reason: 'client_sends' }, meta));
    return { sent: true, ...base };
  }
  const sent = await otpProviders().start(provider, input.phone, input.channel);
  await asService((c) => record(c, { userId: subject.userId, phone: input.phone, purpose: input.purpose, provider, channel: input.channel,
    status: sent.ok ? 'started' : 'provider_error', reason: sent.reason }, meta));
  if (!sent.ok) {
    throw new HttpError(sent.reason === 'provider_rate_limited' ? 429 : 503,
      input.channel === 'sms' ? 'The backup text could not be sent. Try a voice call instead.' : 'The backup call could not be placed. Try again in a minute.',
      'otp_fallback_unavailable', { reason: sent.reason });
  }
  return { sent: true, ...base };
}

/**
 * Verifies a backup code or Firebase token for `phone` and, in one transaction, marks the phone verified,
 * re-evaluates worker tiers, writes the audit rows and returns fresh tokens carrying phone_verified: true.
 */
export async function verifyFallback(
  input: { phone: string; purpose: OtpPurpose; provider: FallbackProvider; code?: string; id_token?: string; mfa_ticket?: string },
  ctx: AuthContext | null, meta: OtpMeta,
) {
  assertProviderAvailable(input.provider);
  const pre = await asService(async (c) => {
    const subject = await resolveSubject(c, input.purpose, input.phone, ctx, input.mfa_ticket);
    const limit = await verifyLimit(c, input.phone, meta.ip);
    if (limit) {
      await record(c, { userId: subject.userId, phone: input.phone, purpose: input.purpose, provider: input.provider, status: 'rate_limited', reason: limit }, meta);
      return { limited: true as const };
    }
    if (subject.reason || !subject.userId) {
      await record(c, { userId: subject.userId, phone: input.phone, purpose: input.purpose, provider: input.provider, status: 'rejected', reason: subject.reason ?? 'unknown_number' }, meta);
      return { subject, refused: true as const };
    }
    return { subject };
  });
  if ('limited' in pre) throw rateLimited();
  if ('refused' in pre) {
    if (pre.subject.reason === 'admin_needs_authenticator') throw new HttpError(403, 'Admin accounts must use the authenticator app', 'two_step_required');
    throw unauthorized('That code is wrong or expired');
  }
  const userId = pre.subject.userId!;

  // The provider check happens outside any transaction (network call); its failure is recorded and committed.
  const check = await otpProviders().verify(input.provider, input.phone, { code: input.code, id_token: input.id_token });
  if (!check.ok) {
    const unavailable = check.reason === 'provider_unavailable';
    await asService((c) => record(c, { userId, phone: input.phone, purpose: input.purpose, provider: input.provider,
      status: unavailable ? 'provider_error' : 'rejected', reason: check.reason }, meta));
    if (unavailable) throw new HttpError(503, 'Backup verification is not answering. Try again in a minute.', 'otp_fallback_unavailable');
    if (check.reason === 'phone_mismatch') throw unauthorized('That verification was for a different phone number');
    if (check.reason === 'expired') throw unauthorized('That code expired. Ask for a new one.');
    throw unauthorized('That code is wrong or expired');
  }

  const out = await asService(async (c) => {
    // Serialize verifications of the same number so two accounts can't both claim it.
    await c.query('select pg_advisory_xact_lock(hashtext($1))', [`otp-phone:${input.phone}`]);
    const taken = await one(c, 'select 1 from users where phone = $1 and id <> $2 and phone_verified_at is not null', [input.phone, userId]);
    if (taken) {
      await record(c, { userId, phone: input.phone, purpose: input.purpose, provider: input.provider, status: 'rejected', reason: 'number_taken' }, meta);
      return 'taken' as const;
    }
    const before = await one<{ phone: string | null }>(c, 'select phone from users where id = $1 for update', [userId]);
    await c.query(
      `update users set phone = $2, phone_verified_at = now(), phone_verified_via = 'otp_fallback', updated_at = now() where id = $1`,
      [userId, input.phone]);
    const isWorker = !!(await one(c, "select 1 from user_roles where user_id = $1 and role = 'gig_worker'", [userId]));
    const tiers = isWorker ? await evaluateIn(c, userId) : null;
    await record(c, { userId, phone: input.phone, purpose: input.purpose, provider: input.provider, status: 'verified' }, meta);
    await audit(c, userId, 'user.phone_verified', 'user', userId,
      { via: 'otp_fallback', provider: input.provider, purpose: input.purpose, phone_changed: before?.phone !== input.phone }, meta.ip);
    if (input.purpose === 'recovery' || input.purpose === 'mfa_fallback') {
      await audit(c, userId, input.purpose === 'recovery' ? 'auth.recovered_by_phone' : 'auth.mfa_fallback_phone', 'user', userId, { provider: input.provider }, meta.ip);
    }
    const tokens = SESSION_PURPOSES.has(input.purpose)
      ? await reissueAccessToken(c, userId, ctx!.sessionId)
      : await createSession(c, userId, meta);
    return {
      verified: true as const, purpose: input.purpose, phone: input.phone, phone_verified: true as const, phone_verified_via: 'otp_fallback' as const,
      tier1_identity_verified: tiers ? tiers.tier1.met : null,
      ...tokens,
    };
  });
  if (out === 'taken') throw conflict('That phone number is already verified on another account');
  return out;
}
