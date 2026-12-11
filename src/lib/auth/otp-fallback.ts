// Primary-first phone verification with a runtime fallback. No React Native imports, so it runs in unit tests.
//
// Attempt 1 is always the existing path: POST /api/auth/request-phone-code (our own Twilio SMS number).
// The backup takes over automatically when:
//   - the primary call throws a network or server error (status 0 or 5xx),
//   - it takes longer than `timeoutMs` (default 6 s),
//   - or it answers but the text did not go out (`sent: false`, e.g. a toll-free number awaiting verification).
// Caller errors are not provider failures and are shown as they are: an invalid number (422), a number already
// verified on another account (409) or too many codes (429) would fail the backup the same way.
// The user can also pick "Use backup OTP verification" directly (stuck, changing number, recovery, lost authenticator).
//
// Backup order:
//   1. firebase_phone  Firebase Authentication Phone Auth. The app sends and confirms the code with Firebase
//                      (React Native Firebase on iOS/Android, the Firebase JS SDK with invisible reCAPTCHA on web)
//                      and hands the Firebase ID token to POST /api/auth/verify-otp-fallback, which verifies it with
//                      Firebase Admin. The server is told first (otp-fallback-start) so its rate limits still apply.
//   2. twilio_verify   Twilio Verify, server-driven (text or voice call). Used when Firebase is not set up on this
//                      device or server, or Firebase refuses to send (reCAPTCHA blocked, quota, network).
// When neither is usable, web users are pointed to email (sign-in by email code) and phone verification moves to
// the mobile app.

export type OtpPurpose = 'onboarding' | 'phone_change' | 'recovery' | 'mfa_fallback';
export type BackupProvider = 'firebase_phone' | 'twilio_verify';
export type BackupChannel = 'sms' | 'call';
export type FallbackReason = 'primary_error' | 'primary_timeout' | 'primary_not_delivered' | 'user_requested';

/** A code Firebase sent. `confirm` checks it with Firebase and returns a fresh Firebase ID token. */
export interface FirebasePhoneConfirmation {
  confirm(code: string): Promise<string>;
}

/** The platform's Firebase Phone Auth client (src/lib/auth/firebase-phone.{native,web}.ts). */
export interface FirebasePhoneClient {
  /** Firebase is configured in this build (config files or web config present, native module linked). */
  available(): boolean;
  /** Sends the SMS through Firebase (web: after the invisible reCAPTCHA check). */
  send(phone: string): Promise<FirebasePhoneConfirmation>;
}

export type VerifyPath =
  | { kind: 'primary'; devCode: string | null }
  | { kind: 'fallback'; provider: 'firebase_phone'; channel: 'sms'; reason: FallbackReason; retryAfterS: number; confirmation: FirebasePhoneConfirmation }
  | { kind: 'fallback'; provider: 'twilio_verify'; channel: BackupChannel; reason: FallbackReason; retryAfterS: number };

export interface FallbackOptions { providers: BackupProvider[]; channels: BackupChannel[] }

export interface OtpDeps {
  post<T>(path: string, body?: unknown): Promise<T>;
  /** Primary attempt timeout. 5-8 s is a good range on mobile networks. */
  timeoutMs?: number;
  /** From GET /api/auth/otp-fallback-options; null when unknown (treated as unavailable). */
  options: FallbackOptions | null;
  /** This platform's Firebase client; null or unavailable skips straight to Twilio Verify. */
  firebase?: FirebasePhoneClient | null;
}

export const DEFAULT_PRIMARY_TIMEOUT_MS = 6000;
/** Firebase may show a reCAPTCHA challenge on web, so it gets longer than the primary attempt. */
export const FIREBASE_SEND_TIMEOUT_MS = 30000;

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

const firebaseUsable = (o: FallbackOptions | null, fb?: FirebasePhoneClient | null) =>
  !!o?.providers.includes('firebase_phone') && !!fb?.available();
const twilioUsable = (o: FallbackOptions | null) => !!o?.providers.includes('twilio_verify');

export const backupAvailable = (o: FallbackOptions | null, fb?: FirebasePhoneClient | null) => firebaseUsable(o, fb) || twilioUsable(o);
/** Voice calls come from Twilio Verify only. */
export const callAvailable = (o: FallbackOptions | null) => twilioUsable(o) && !!o?.channels.includes('call');

/** What a platform should offer when the primary path fails. */
export function backupPlan(platform: string, o: FallbackOptions | null, fb?: FirebasePhoneClient | null): 'phone_otp' | 'email_on_web' | 'none' {
  if (backupAvailable(o, fb)) return 'phone_otp';
  return platform === 'web' ? 'email_on_web' : 'none';
}

/** Plain-language messages for Firebase client errors (codes are the same in React Native Firebase and the JS SDK). */
export function firebaseErrorMessage(e: unknown): string {
  const code = String((e as { code?: unknown })?.code ?? '');
  const m: Record<string, string> = {
    'auth/invalid-verification-code': 'That code is wrong. Check the text and try again.',
    'auth/code-expired': 'That code expired. Ask for a new one.',
    'auth/session-expired': 'That code expired. Ask for a new one.',
    'auth/too-many-requests': 'Too many attempts from this device. Try again later.',
    'auth/quota-exceeded': 'The backup text service is busy. Try again later.',
    'auth/invalid-phone-number': 'Enter the number with country code, like +15555550123.',
    'auth/captcha-check-failed': 'The security check did not pass. Reload the page and try again.',
    'auth/network-request-failed': 'No connection to the backup service. Check your connection.',
  };
  return m[code] ?? ((e as Error)?.message || 'Backup verification failed. Try again.');
}

async function startTwilio(deps: OtpDeps, phone: string, purpose: OtpPurpose, channel: BackupChannel, reason: FallbackReason, mfaTicket?: string): Promise<VerifyPath> {
  const r = await deps.post<{ sent: boolean; retry_after_s?: number }>('/api/auth/otp-fallback-start',
    { phone, purpose, provider: 'twilio_verify', channel, mfa_ticket: mfaTicket });
  return { kind: 'fallback', provider: 'twilio_verify', channel, reason, retryAfterS: r.retry_after_s ?? 30 };
}

/**
 * User-triggered backup ("Use backup OTP verification"), also used by the automatic failover.
 * Texts go through Firebase when it is usable here, and through Twilio Verify otherwise or when Firebase refuses.
 * A voice call always uses Twilio Verify.
 */
export async function startBackup(deps: OtpDeps, phone: string, purpose: OtpPurpose, channel: BackupChannel = 'sms', reason: FallbackReason = 'user_requested', mfaTicket?: string): Promise<VerifyPath> {
  if (channel === 'sms' && firebaseUsable(deps.options, deps.firebase)) {
    // The server checks eligibility and rate limits and records the attempt; Firebase sends the text.
    // Caller errors here (429, 401, 409) stop the flow: Twilio would refuse the same way.
    const r = await deps.post<{ sent: boolean; retry_after_s?: number }>('/api/auth/otp-fallback-start',
      { phone, purpose, provider: 'firebase_phone', channel: 'sms', mfa_ticket: mfaTicket });
    try {
      const confirmation = await withTimeout(deps.firebase!.send(phone), FIREBASE_SEND_TIMEOUT_MS);
      return { kind: 'fallback', provider: 'firebase_phone', channel: 'sms', reason, retryAfterS: r.retry_after_s ?? 30, confirmation };
    } catch (e) {
      if (!twilioUsable(deps.options)) throw Object.assign(new Error(firebaseErrorMessage(e)), { status: 503, cause: e });
    }
  }
  if (!twilioUsable(deps.options)) {
    throw Object.assign(new Error('Backup verification is not set up on this device yet.'), { status: 503 });
  }
  return startTwilio(deps, phone, purpose, channel, reason, mfaTicket);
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
  if (!backupAvailable(deps.options, deps.firebase)) {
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
    return { path: 'primary' as const, access_token: null as string | null, refresh_token: null as string | null, expires_in: 0 };
  }
  let proof: { code: string } | { id_token: string };
  if (path.provider === 'firebase_phone') {
    try {
      proof = { id_token: await path.confirmation.confirm(code) };
    } catch (e) {
      throw Object.assign(new Error(firebaseErrorMessage(e)), { status: 401, cause: e });
    }
  } else {
    proof = { code };
  }
  const r = await deps.post<{ access_token: string; refresh_token?: string; expires_in: number }>('/api/auth/verify-otp-fallback',
    { phone, purpose, provider: path.provider, ...proof, mfa_ticket: mfaTicket });
  return { path: 'fallback' as const, access_token: r.access_token, refresh_token: r.refresh_token ?? null, expires_in: r.expires_in };
}

export function describePath(p: VerifyPath) {
  if (p.kind === 'primary') return 'We texted you a code.';
  const how = p.channel === 'call' ? 'We are calling you with a code' : 'We sent a code through our backup service';
  const why = { primary_error: ' because the first text failed', primary_timeout: ' because the first text took too long', primary_not_delivered: ' because the first text did not go out', user_requested: '' }[p.reason];
  return `${how}${why}.`;
}
