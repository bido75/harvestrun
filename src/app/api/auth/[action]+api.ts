import { refreshSession, revokeSession } from '@/server/auth';
import { notFound } from '@/server/errors';
import { route, z } from '@/server/http';
import { auth as S } from '@/server/schemas';
import * as accounts from '@/server/services/accounts';
import * as mfa from '@/server/services/mfa';

const meta = (request: Request, ip: string) => ({ ip, userAgent: request.headers.get('user-agent') ?? undefined, deviceId: request.headers.get('x-device-id') ?? undefined });

/**
 * POST /api/auth/signup | login | request-code | verify-code | reset-password | refresh | logout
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
