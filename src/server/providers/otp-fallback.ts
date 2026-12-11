// Backup phone verification providers. The primary path stays the existing Twilio Programmable SMS code
// (accounts.requestPhoneCode / verifyPhone). These adapters take over when it fails, times out or never arrives:
//
//   twilio_verify   Twilio Verify (its own sender pool, SMS or a voice call), so it still works when our own
//                   SMS number is blocked, e.g. a toll-free number waiting for carrier verification. The server
//                   starts the verification and checks the code; the result is bound to the E.164 number.
//   firebase_phone  Firebase Authentication Phone Auth: the app sends and confirms the code with Firebase (React
//                   Native Firebase on iOS/Android, the Firebase JS SDK with invisible reCAPTCHA on web) and sends
//                   us the Firebase ID token. Firebase Admin verifyIdToken checks signature, expiry, issuer and
//                   audience (= project ID); we then require a fresh phone sign-in for the exact E.164 number.
//
// Nothing here trusts a client-side "verified" flag: a provider must vouch for the exact number.
import { createRequire } from 'node:module';
import { env } from '../env';
import { HttpError } from '../errors';
import { log } from '../http';

export type FallbackProvider = 'twilio_verify' | 'firebase_phone';
export type FallbackChannel = 'sms' | 'call';

export interface ProviderCheck { ok: boolean; reason?: string }

export interface OtpFallbackProviders {
  /** Which providers have keys. The app shows only these. */
  available(): FallbackProvider[];
  /** Server-driven providers send the code. Returns false when the provider refused (bad number, blocked, down). */
  start(provider: 'twilio_verify', phone: string, channel: FallbackChannel): Promise<ProviderCheck>;
  /** Code check (twilio_verify) or token verification (firebase_phone), always bound to `phone`. */
  verify(provider: FallbackProvider, phone: string, proof: { code?: string; id_token?: string }): Promise<ProviderCheck>;
}

// ---------------------------------------------------------------------------
// Twilio Verify
// ---------------------------------------------------------------------------
const twilioConfigured = () => !!(env.twilioSid && env.twilioToken && env.otpFallback.twilioVerifyServiceSid);

async function twilioVerify<T>(path: string, form: Record<string, string>): Promise<{ status: number; body: T | null }> {
  const sid = env.otpFallback.twilioVerifyServiceSid!;
  const res = await fetch(`https://verify.twilio.com/v2/Services/${encodeURIComponent(sid)}/${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${env.twilioSid}:${env.twilioToken}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(form),
    signal: AbortSignal.timeout(env.otpFallback.providerTimeoutMs),
  });
  const body = (await res.json().catch(() => null)) as T | null;
  return { status: res.status, body };
}

// ---------------------------------------------------------------------------
// Firebase Phone Auth: Firebase Admin verifyIdToken, then our own phone checks
// ---------------------------------------------------------------------------
/** The claims we read from a verified Firebase ID token (a subset of firebase-admin's DecodedIdToken). */
export interface FirebaseIdClaims {
  aud: string;
  iss: string;
  sub: string;
  exp: number;
  iat: number;
  auth_time: number;
  phone_number?: string;
  firebase: { sign_in_provider: string };
}
/** Verifies signature, expiry, issuer and audience. In production this is firebase-admin's verifyIdToken. */
export type FirebaseTokenVerifier = (idToken: string) => Promise<FirebaseIdClaims>;

/** A Firebase phone sign-in older than this can't verify a number here: the user must have just typed the code. */
export const FIREBASE_MAX_AUTH_AGE_S = 10 * 60;

/**
 * Checks a token Firebase Admin already verified: it must be a phone sign-in for this project, completed in the
 * last few minutes, for exactly `phone` (E.164, character for character).
 */
export function checkFirebasePhoneClaims(t: FirebaseIdClaims, phone: string, opts: { projectId: string; nowS?: number }): ProviderCheck {
  const now = opts.nowS ?? Math.floor(Date.now() / 1000);
  if (t.aud !== opts.projectId) return { ok: false, reason: 'wrong_audience' };
  if (t.iss !== `https://securetoken.google.com/${opts.projectId}`) return { ok: false, reason: 'wrong_issuer' };
  if (!(t.exp > now)) return { ok: false, reason: 'expired' };
  if (t.firebase?.sign_in_provider !== 'phone') return { ok: false, reason: 'not_a_phone_sign_in' };
  if (!(now - t.auth_time <= FIREBASE_MAX_AUTH_AGE_S)) return { ok: false, reason: 'stale_sign_in' };
  if (t.phone_number !== phone) return { ok: false, reason: 'phone_mismatch' };
  return { ok: true };
}

/** Maps a verifyIdToken rejection to our reasons. Key-fetch and network problems are "unavailable", not "wrong". */
export function firebaseErrorReason(e: unknown): string {
  const code = String((e as { code?: unknown })?.code ?? '');
  const message = String((e as { message?: unknown })?.message ?? '');
  if (code === 'auth/id-token-expired') return 'expired';
  if (code === 'auth/id-token-revoked' || code === 'auth/user-disabled') return 'revoked';
  if (/fetch|public keys|network|ECONN|ETIMEDOUT|socket/i.test(message) || code === 'app/network-error' || code === 'auth/internal-error') {
    return 'provider_unavailable';
  }
  return 'invalid_token';
}

/** Verifies a Firebase ID token for a phone sign-in and that it vouches for exactly `phone`. */
export async function verifyFirebasePhoneToken(
  token: string, phone: string, opts: { projectId: string; verifier: FirebaseTokenVerifier; nowS?: number },
): Promise<ProviderCheck> {
  let claims: FirebaseIdClaims;
  try {
    claims = await opts.verifier(token);
  } catch (e) {
    const reason = firebaseErrorReason(e);
    if (reason === 'provider_unavailable') log('warn', { msg: 'firebase token verification unavailable', error: String(e) });
    return { ok: false, reason };
  }
  return checkFirebasePhoneClaims(claims, phone, opts);
}

let adminVerifier: FirebaseTokenVerifier | null = null;

/**
 * firebase-admin, loaded on first use. With a service account (FIREBASE_SERVICE_ACCOUNT_JSON or
 * GOOGLE_APPLICATION_CREDENTIALS) it also checks that the Firebase session was not revoked; with only the
 * project ID it still verifies signature, expiry, issuer and audience against Google's public keys.
 */
async function firebaseAdminVerifier(): Promise<FirebaseTokenVerifier> {
  if (adminVerifier) return adminVerifier;
  // Loaded with Node's own require, not through the Metro server bundle: bundling firebase-admin breaks its
  // internal module cycles. The API server runs from the project root with node_modules installed (README).
  const nodeRequire = createRequire(`${process.cwd()}/package.json`);
  const { initializeApp, getApps, cert, applicationDefault } = nodeRequire('firebase-admin/app') as typeof import('firebase-admin/app');
  const { getAuth } = nodeRequire('firebase-admin/auth') as typeof import('firebase-admin/auth');
  const { firebaseProjectId: projectId, firebaseServiceAccountJson: saJson } = env.otpFallback;
  const name = 'harvestrun-otp-fallback';
  const withCredentials = !!(saJson || process.env.GOOGLE_APPLICATION_CREDENTIALS);
  const app = getApps().find((a) => a.name === name) ?? initializeApp({
    projectId: projectId!,
    ...(saJson ? { credential: cert(JSON.parse(saJson)) } : process.env.GOOGLE_APPLICATION_CREDENTIALS ? { credential: applicationDefault() } : {}),
  }, name);
  const auth = getAuth(app);
  adminVerifier = async (idToken) => (await auth.verifyIdToken(idToken, withCredentials)) as unknown as FirebaseIdClaims;
  return adminVerifier;
}

// ---------------------------------------------------------------------------
// Default (real) providers, swappable in tests
// ---------------------------------------------------------------------------
const realProviders: OtpFallbackProviders = {
  available() {
    const out: FallbackProvider[] = [];
    // Order is preference: Firebase Phone Auth first, Twilio Verify (text or voice call) second.
    if (env.otpFallback.firebaseProjectId) out.push('firebase_phone');
    if (twilioConfigured()) out.push('twilio_verify');
    return out;
  },
  async start(_provider, phone, channel) {
    if (!twilioConfigured()) return { ok: false, reason: 'not_configured' };
    try {
      const r = await twilioVerify<{ status?: string; message?: string }>('Verifications', { To: phone, Channel: channel });
      if (r.status >= 200 && r.status < 300 && r.body?.status === 'pending') return { ok: true };
      log('warn', { msg: 'twilio verify start refused', status: r.status, error: r.body?.message });
      return { ok: false, reason: r.status === 429 ? 'provider_rate_limited' : 'provider_refused' };
    } catch (e) {
      log('warn', { msg: 'twilio verify start failed', error: String(e) });
      return { ok: false, reason: 'provider_unavailable' };
    }
  },
  async verify(provider, phone, proof) {
    if (provider === 'firebase_phone') {
      if (!env.otpFallback.firebaseProjectId) return { ok: false, reason: 'not_configured' };
      if (!proof.id_token) return { ok: false, reason: 'missing_token' };
      let verifier: FirebaseTokenVerifier;
      try {
        verifier = await firebaseAdminVerifier();
      } catch (e) {
        log('error', { msg: 'firebase admin init failed', error: String(e) });
        return { ok: false, reason: 'provider_unavailable' };
      }
      return verifyFirebasePhoneToken(proof.id_token, phone, { projectId: env.otpFallback.firebaseProjectId, verifier });
    }
    if (!twilioConfigured()) return { ok: false, reason: 'not_configured' };
    if (!proof.code) return { ok: false, reason: 'missing_code' };
    try {
      // Twilio answers 404 when there is no pending verification (expired, already approved or too many tries).
      const r = await twilioVerify<{ status?: string; to?: string; valid?: boolean }>('VerificationCheck', { To: phone, Code: proof.code });
      if (r.status === 404) return { ok: false, reason: 'expired' };
      if (r.status >= 500) return { ok: false, reason: 'provider_unavailable' };
      if (r.body?.status === 'approved' && r.body.to === phone) return { ok: true };
      return { ok: false, reason: r.body?.to && r.body.to !== phone ? 'phone_mismatch' : 'wrong_code' };
    } catch (e) {
      log('warn', { msg: 'twilio verify check failed', error: String(e) });
      return { ok: false, reason: 'provider_unavailable' };
    }
  },
};

let active: OtpFallbackProviders = realProviders;
export const otpProviders = () => active;

/** Test seam: swap the providers (pass null to restore the real ones). */
export function setOtpFallbackProvidersForTests(p: OtpFallbackProviders | null) {
  active = p ?? realProviders;
}

export function assertProviderAvailable(provider: FallbackProvider) {
  if (!active.available().includes(provider)) {
    throw new HttpError(503, 'Backup verification is not set up on this server yet', 'otp_fallback_unconfigured');
  }
}
