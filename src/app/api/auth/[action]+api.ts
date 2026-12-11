import { authenticate, refreshSession, revokeSession } from '@/server/auth';
import { notFound } from '@/server/errors';
import { route, z } from '@/server/http';
import { auth as S } from '@/server/schemas';
import * as accounts from '@/server/services/accounts';
import * as mfa from '@/server/services/mfa';
import * as otp from '@/server/services/otp-fallback';

const meta = (request: Request, ip: string) => ({ ip, userAgent: request.headers.get('user-agent') ?? undefined, deviceId: request.headers.get('x-device-id') ?? undefined });
/** The session when the caller sent one (an expired or revoked token is still a 401). */
const optionalAuth = (request: Request) => (request.headers.get('authorization') ? authenticate(request) : Promise.resolve(null));

/**
 * POST /api/auth/signup | login | request-code | verify-code | reset-password | refresh | logout
 *      | otp-fallback-start | verify-otp-fallback
 * GET  /api/auth/otp-fallback-options
 * Tokens: short-lived access JWT + rotating refresh token (reuse revokes the session).
 */
const handlers: Record<string, ReturnType<typeof route<any, any>>> = {
  signup: route({ public: true, limit: 'auth', body: S.signup, status: 201 }, ({ body, request, ip }) => accounts.signUp(body, meta(request, ip))),
  login: route({ public: true, limit: 'auth', body: S.login }, ({ body, request, ip }) => accounts.signIn(body.email, body.password, meta(request, ip))),
  'request-code': route({ public: true, limit: 'auth', body: S.requestCode }, ({ body }) => accounts.requestCode(body.email, body.purpose)),
  'verify-code': route({ public: true, limit: 'auth', body: S.verifyCode }, ({ body, request, ip }) => accounts.verifyCode(body.email, body.code, body.purpose, meta(request, ip))),
  'reset-password': route({ public: true, limit: 'auth', body: S.reset }, ({ body, ip }) => accounts.resetPassword(body.email, body.code, body.password, ip)),
  refresh: route({ public: true, limit: 'mutation', body: S.refresh }, ({ body }) => refreshSession(body.refresh_token)),
  // Signed in: phone OTP over Twilio SMS.
  'request-phone-code': route({ limit: 'auth', body: S.requestPhoneCode }, ({ ctx, body }) => accounts.requestPhoneCode(ctx.userId, body.phone)),
  'verify-phone': route({ limit: 'auth', body: S.verifyPhone }, ({ ctx, body }) => accounts.verifyPhone(ctx.userId, body.code)),
  // Backup phone verification (OTP fallback). Public so recovery and lost-authenticator flows work without a
  // session; onboarding and phone_change still require one (checked in the service from the Authorization header).
  'otp-fallback-start': route({ public: true, limit: 'auth', body: S.otpFallbackStart },
    async ({ body, request, ip }) => otp.startFallback(body, await optionalAuth(request), meta(request, ip))),
  'verify-otp-fallback': route({ public: true, limit: 'auth', body: S.otpFallbackVerify },
    async ({ body, request, ip }) => otp.verifyFallback(body, await optionalAuth(request), meta(request, ip))),
  'mfa-verify': route({ public: true, limit: 'auth', body: z.object({ ticket: z.string().min(10).max(2000), code: z.string().regex(/^\d{6}$/) }) },
    ({ body, request, ip }) => mfa.completeMfaLogin(body.ticket, body.code, meta(request, ip))),
  'mfa-enroll': route({ limit: 'auth' }, ({ ctx }) => mfa.enrollTotp(ctx.userId)),
  'mfa-confirm': route({ limit: 'auth', body: z.object({ code: z.string().regex(/^\d{6}$/) }) }, ({ ctx, body, ip }) => mfa.confirmTotp(ctx.userId, body.code, ip)),
  'mfa-disable': route({ limit: 'auth', body: z.object({ code: z.string().regex(/^\d{6}$/) }) }, ({ ctx, body, ip }) => mfa.disableTotp(ctx.userId, body.code, ip)),
  logout: route({}, async ({ ctx }) => { await revokeSession(ctx.sessionId); return { ok: true }; }),
};

export async function POST(request: Request, params: Record<string, string>) {
  const h = handlers[params.action];
  if (!h) return Response.json({ error: { code: 'not_found', message: notFound('Auth action').message } }, { status: 404 });
  return h(request, params);
}

const getHandlers: Record<string, ReturnType<typeof route<any, any>>> = {
  'otp-fallback-options': route({ public: true, limit: 'read' }, () => otp.fallbackOptions()),
};

export async function GET(request: Request, params: Record<string, string>) {
  const h = getHandlers[params.action];
  if (!h) return Response.json({ error: { code: 'not_found', message: notFound('Auth action').message } }, { status: 404 });
  return h(request, params);
}
