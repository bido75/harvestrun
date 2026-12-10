// Backup phone verification providers. The primary path stays the existing Twilio Programmable SMS code
// (accounts.requestPhoneCode / verifyPhone). These adapters take over when it fails, times out or never arrives:
//
//   twilio_verify   Twilio Verify (its own sender pool, SMS or a voice call), so it still works when our own
//                   SMS number is blocked, e.g. a toll-free number waiting for carrier verification. The server
//                   starts the verification and checks the code; the result is bound to the E.164 number.
//   firebase_phone  Firebase Phone Auth: the app completes the SMS step with Firebase and sends us the Firebase
//                   ID token. We verify it here (RS256 signature against Google's published keys, issuer,
//                   audience, expiry, issue time, auth time, sign-in provider and the exact phone_number).
//
// Nothing here trusts a client-side "verified" flag: a provider must vouch for the exact number.
import { createPublicKey, createVerify, type KeyObject } from 'node:crypto';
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
// Firebase ID token verification (no firebase-admin dependency)
// ---------------------------------------------------------------------------
const GOOGLE_CERTS_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const CLOCK_SKEW_S = 60;

export type CertFetcher = () => Promise<{ certs: Record<string, string>; maxAgeS: number }>;

const fetchGoogleCerts: CertFetcher = async () => {
  const res = await fetch(GOOGLE_CERTS_URL, { signal: AbortSignal.timeout(env.otpFallback.providerTimeoutMs) });
  if (!res.ok) throw new Error(`google certs ${res.status}`);
  const maxAge = /max-age=(\d+)/.exec(res.headers.get('cache-control') ?? '')?.[1];
  return { certs: (await res.json()) as Record<string, string>, maxAgeS: maxAge ? Number(maxAge) : 3600 };
};

let certCache: { keys: Map<string, KeyObject>; until: number } | null = null;

async function publicKeyFor(kid: string, fetcher: CertFetcher, nowMs: number): Promise<KeyObject | null> {
  if (!certCache || certCache.until < nowMs || !certCache.keys.has(kid)) {
    const { certs, maxAgeS } = await fetcher();
    certCache = { keys: new Map(Object.entries(certs).map(([k, pem]) => [k, createPublicKey(pem)])), until: nowMs + maxAgeS * 1000 };
  }
  return certCache.keys.get(kid) ?? null;
}

/** Test seam: forget cached Google keys. */
export function resetFirebaseKeyCache() {
  certCache = null;
}

/**
 * Verifies a Firebase Auth ID token for a phone sign-in and that it vouches for exactly `phone` (E.164).
 * Follows Firebase's "verify ID tokens using a third-party JWT library" rules.
 */
export async function verifyFirebasePhoneToken(
  token: string, phone: string, opts: { projectId: string; fetchCerts?: CertFetcher; nowMs?: number },
): Promise<ProviderCheck> {
  const nowMs = opts.nowMs ?? Date.now();
  const now = Math.floor(nowMs / 1000);
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'malformed_token' };
  let header: { alg?: string; kid?: string };
  let p: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed_token' };
  }
  if (header.alg !== 'RS256' || !header.kid) return { ok: false, reason: 'bad_algorithm' };
  let key: KeyObject | null;
  try {
    key = await publicKeyFor(header.kid, opts.fetchCerts ?? fetchGoogleCerts, nowMs);
  } catch (e) {
    log('warn', { msg: 'firebase certs unavailable', error: String(e) });
    return { ok: false, reason: 'provider_unavailable' };
  }
  if (!key) return { ok: false, reason: 'unknown_key' };
  const v = createVerify('RSA-SHA256');
  v.update(`${parts[0]}.${parts[1]}`);
  if (!v.verify(key, Buffer.from(parts[2], 'base64url'))) return { ok: false, reason: 'bad_signature' };

  const num = (k: string) => (typeof p[k] === 'number' ? (p[k] as number) : NaN);
  if (p.aud !== opts.projectId) return { ok: false, reason: 'wrong_audience' };
  if (p.iss !== `https://securetoken.google.com/${opts.projectId}`) return { ok: false, reason: 'wrong_issuer' };
  if (!(num('exp') > now - CLOCK_SKEW_S)) return { ok: false, reason: 'expired' };
  if (!(num('iat') <= now + CLOCK_SKEW_S)) return { ok: false, reason: 'issued_in_future' };
  if (!(num('auth_time') <= now + CLOCK_SKEW_S)) return { ok: false, reason: 'auth_time_in_future' };
  if (typeof p.sub !== 'string' || !p.sub || p.sub.length > 128) return { ok: false, reason: 'missing_subject' };
  const provider = (p.firebase as { sign_in_provider?: string } | undefined)?.sign_in_provider;
  if (provider !== 'phone') return { ok: false, reason: 'not_a_phone_sign_in' };
  if (p.phone_number !== phone) return { ok: false, reason: 'phone_mismatch' };
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Default (real) providers, swappable in tests
// ---------------------------------------------------------------------------
const realProviders: OtpFallbackProviders = {
  available() {
    const out: FallbackProvider[] = [];
    if (twilioConfigured()) out.push('twilio_verify');
    if (env.otpFallback.firebaseProjectId) out.push('firebase_phone');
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
      return verifyFirebasePhoneToken(proof.id_token, phone, { projectId: env.otpFallback.firebaseProjectId });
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
