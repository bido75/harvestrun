import { notFound } from '@/server/errors';
import { route } from '@/server/http';
import { marketing as S } from '@/server/schemas';
import * as mk from '@/server/services/marketing';

const ua = (request: Request) => request.headers.get('user-agent');

/**
 * Marketing opt-in, opt-out and lead capture.
 * GET  /api/marketing/program      public: disclosure texts, consent version, SMS terms details (no personal data)
 * GET  /api/marketing/me           signed in: my consent status and recent history
 * GET  /api/marketing/one-click    public: sends the browser to /unsubscribe (link scanners must not unsubscribe anyone)
 * POST /api/marketing/subscribe    public: lead capture form (rate limited, honeypot)
 * POST /api/marketing/me           signed in: change my consents (checkout, order delivered, profile)
 * POST /api/marketing/unsubscribe  public: by email/phone or signed token. Same answer whether or not we know the address.
 * POST /api/marketing/one-click    public: RFC 8058 List-Unsubscribe-Post target
 */
const getHandlers: Record<string, ReturnType<typeof route<any, any>>> = {
  program: route({ public: true, limit: 'read' }, () => mk.publicProgram()),
  me: route({}, ({ ctx }) => mk.mine(ctx.userId)),
  'one-click': route({ public: true, limit: 'read' }, ({ request }) => {
    const t = new URL(request.url).searchParams.get('t') ?? '';
    return new Response(null, { status: 302, headers: { location: `/unsubscribe?t=${encodeURIComponent(t)}` } });
  }),
};

const postHandlers: Record<string, ReturnType<typeof route<any, any>>> = {
  subscribe: route({ public: true, limit: 'auth', body: S.subscribe }, ({ body, request, ip }) => mk.subscribe(body, { ip, userAgent: ua(request) })),
  me: route({ body: S.me }, ({ ctx, body, request, ip }) => mk.updateMine(ctx.userId, body, { ip, userAgent: ua(request) })),
  unsubscribe: route({ public: true, limit: 'auth', body: S.unsubscribe }, ({ body, request, ip }) =>
    body.website ? { ok: true } : mk.unsubscribe(body, { ip, userAgent: ua(request) })),
  // Mail providers POST "List-Unsubscribe=One-Click" as a form; the token is in the URL.
  'one-click': route({ public: true, raw: true, limit: 'auth' }, async ({ request, ip }) => {
    const t = new URL(request.url).searchParams.get('t');
    if (!t) return new Response('Missing token', { status: 400 });
    await mk.unsubscribe({ token: t }, { ip, userAgent: ua(request), method: 'email_one_click' });
    return new Response('Unsubscribed', { status: 200, headers: { 'content-type': 'text/plain' } });
  }),
};

export async function GET(request: Request, params: Record<string, string>) {
  const h = getHandlers[params.action];
  if (!h) return Response.json({ error: { code: 'not_found', message: notFound('Marketing action').message } }, { status: 404 });
  return h(request, params);
}

export async function POST(request: Request, params: Record<string, string>) {
  const h = postHandlers[params.action];
  if (!h) return Response.json({ error: { code: 'not_found', message: notFound('Marketing action').message } }, { status: 404 });
  return h(request, params);
}
