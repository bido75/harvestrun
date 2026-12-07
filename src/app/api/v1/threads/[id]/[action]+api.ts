import { notFound } from '@/server/errors';
import { route, z, zId } from '@/server/http';
import * as chat from '@/server/services/chat';

const id = (p: Record<string, string>) => zId.parse(p.id);

/** GET /api/v1/threads/:id/messages */
const views: Record<string, ReturnType<typeof route<any, any>>> = {
  messages: route({}, ({ ctx, params }) => chat.getThread(ctx.userId, id(params))),
};

/** POST /api/v1/threads/:id/messages {body?, upload_id?} | /call {to} */
const actions: Record<string, ReturnType<typeof route<any, any>>> = {
  messages: route({ body: z.object({ body: z.string().max(2000).nullish(), upload_id: zId.nullish() }) },
    ({ ctx, params, body }) => chat.sendMessage(ctx.userId, id(params), body)),
  call: route({ limit: 'auth', body: z.object({ to: z.enum(['customer', 'farm', 'driver', 'worker']) }) },
    ({ ctx, params, body, ip }) => chat.call(ctx.userId, id(params), body.to, ip)),
};

const miss = () => Response.json({ error: { code: 'not_found', message: notFound('Conversation action').message } }, { status: 404 });
export async function GET(request: Request, params: Record<string, string>) { return views[params.action]?.(request, params) ?? miss(); }
export async function POST(request: Request, params: Record<string, string>) { return actions[params.action]?.(request, params) ?? miss(); }
