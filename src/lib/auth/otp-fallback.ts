// Primary-first phone verification with a runtime fallback. No React Native imports, so it runs in unit tests.
//
// Attempt 1 is always the existing path: POST /api/auth/request-phone-code (our own Twilio SMS number).
// The backup (POST /api/auth/otp-fallback-start, Twilio Verify on the server) takes over automatically when:
//   - the primary call throws a network or server error (status 0 or 5xx),
//   - it takes longer than `timeoutMs` (default 6 s),
//   - or it answers but the text did not go out (`sent: false`, e.g. a toll-free number awaiting verification).
// Caller errors are not provider failures and are shown as they are: an invalid number (422), a number already
// verified on another account (409) or too many codes (429) would fail the backup the same way.
// The user can also pick "Use backup OTP verification" directly (stuck, changing number, recovery, lost authenticator).
//
// Platforms: the backup runs on the server, so it works the same on iOS, Android and web (no reCAPTCHA or browser
// checks). Where the server has no backup provider, web users are pointed to email (sign-in by email code) and
// phone verification moves to the mobile app.

export type OtpPurpose = 'onboarding' | 'phone_change' | 'recovery' | 'mfa_fallback';
export type BackupChannel = 'sms' | 'call';
export type FallbackReason = 'primary_error' | 'primary_timeout' | 'primary_not_delivered' | 'user_requested';

export type VerifyPath =
  | { kind: 'primary'; devCode: string | null }
  | { kind: 'fallback'; provider: 'twilio_verify'; channel: BackupChannel; reason: FallbackReason; retryAfterS: number };

export interface FallbackOptions { providers: ('twilio_verify' | 'firebase_phone')[]; channels: BackupChannel[] }

export interface OtpDeps {
  post<T>(path: string, body?: unknown): Promise<T>;
  /** Primary attempt timeout. 5-8 s is a good range on mobile networks. */
  timeoutMs?: number;
  /** From GET /api/auth/otp-fallback-options; null when unknown (treated as unavailable). */
  options: FallbackOptions | null;
}

export const DEFAULT_PRIMARY_TIMEOUT_MS = 6000;

export class OtpTimeoutError extends Error {
  constructor(ms: number) {
    super(`No answer after ${Math.round(ms / 1000)} s`);
  }
}

export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new OtpTimeoutError(ms)), ms); });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

const statusOf = (e: unknown) => (typeof (e as { status?: unknown })?.status === 'number' ? (e as { status: number }).status : null);

/** True for failures a different provider could fix; false for caller errors that would fail the backup too. */
export function isProviderFailure(e: unknown) {
  if (e instanceof OtpTimeoutError) return true;
  const s = statusOf(e);
  return s === null || s === 0 || s >= 500;
}

export const backupAvailable = (o: FallbackOptions | null) => !!o?.providers.includes('twilio_verify');

/** What a platform should offer when the primary path fails. */
export function backupPlan(platform: string, o: FallbackOptions | null): 'phone_otp' | 'email_on_web' | 'none' {
  if (backupAvailable(o)) return 'phone_otp';
  return platform === 'web' ? 'email_on_web' : 'none';
}

/** User-triggered backup ("Use backup OTP verification"), also used by the automatic failover. */
export async function startBackup(deps: OtpDeps, phone: string, purpose: OtpPurpose, channel: BackupChannel = 'sms', reason: FallbackReason = 'user_requested', mfaTicket?: string): Promise<VerifyPath> {
  const r = await deps.post<{ sent: boolean; retry_after_s?: number }>('/api/auth/otp-fallback-start', { phone, purpose, channel, mfa_ticket: mfaTicket });
  return { kind: 'fallback', provider: 'twilio_verify', channel, reason, retryAfterS: r.retry_after_s ?? 30 };
}

/**
 * Sends the code: primary first, backup on failure, timeout or non-delivery. Only for signed-in purposes
 * (onboarding, phone_change); recovery and mfa_fallback start on the backup directly.
 */
export async function sendPhoneCode(deps: OtpDeps, phone: string, purpose: 'onboarding' | 'phone_change'): Promise<VerifyPath> {
  let reason: FallbackReason;
  let primaryError: unknown = null;
  try {
    const r = await withTimeout(deps.post<{ sent?: boolean; dev_code?: string }>('/api/auth/request-phone-code', { phone }), deps.timeoutMs ?? DEFAULT_PRIMARY_TIMEOUT_MS);
    // Development servers echo the code when the text did not go out; that still counts as the primary path.
    if (r.sent || r.dev_code) return { kind: 'primary', devCode: r.dev_code ?? null };
    reason = 'primary_not_delivered';
  } catch (e) {
    if (!isProviderFailure(e)) throw e;
    primaryError = e;
    reason = e instanceof OtpTimeoutError ? 'primary_timeout' : 'primary_error';
  }
  if (!backupAvailable(deps.options)) {
    if (primaryError) throw primaryError;
    throw Object.assign(new Error('The text could not be sent and no backup verification is set up. Try again later.'), { status: 503 });
  }
  return startBackup(deps, phone, purpose, 'sms', reason);
}

/**
 * Confirms the code on whichever path sent it. The backup answers with a fresh access token carrying
 * phone_verified: true; the caller hands it to the session (auth.setAccess) so every later call uses it.
 */
export async function confirmPhoneCode(deps: OtpDeps, path: VerifyPath, phone: string, purpose: OtpPurpose, code: string, mfaTicket?: string) {
  if (path.kind === 'primary') {
    await deps.post('/api/auth/verify-phone', { code });
    return { path: 'primary' as const, access_token: null as string | null, refresh_token: null as string | null };
  }
  const r = await deps.post<{ access_token: string; refresh_token?: string; expires_in: number }>('/api/auth/verify-otp-fallback',
    { phone, purpose, provider: path.provider, code, mfa_ticket: mfaTicket });
  return { path: 'fallback' as const, access_token: r.access_token, refresh_token: r.refresh_token ?? null };
}

export function describePath(p: VerifyPath) {
  if (p.kind === 'primary') return 'We texted you a code.';
  const how = p.channel === 'call' ? 'We are calling you with a code' : 'We sent a code through our backup service';
  const why = { primary_error: ' because the first text failed', primary_timeout: ' because the first text took too long', primary_not_delivered: ' because the first text did not go out', user_requested: '' }[p.reason];
  return `${how}${why}.`;
}
