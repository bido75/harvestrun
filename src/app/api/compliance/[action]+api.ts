import { notFound } from '@/server/errors';
import { route, z, zId } from '@/server/http';
import { asService } from '@/server/db';
import * as gates from '@/server/services/worker-gates';

const zRole = z.enum(['customer', 'farmer', 'gig_worker']);
const zState = z.string().regex(/^[A-Za-z]{2}$/).transform((s) => s.toUpperCase());

/**
 * GET /api/compliance/agreements?role=&state=   documents this role must accept (current versions, with text and my acceptance)
 * GET /api/compliance/status                    3-tier status, badges and what is missing (gig workers)
 * GET /api/compliance/can-claim?order_id|shift_id  the same answer the claim guard gives, with the reason
 */
const views: Record<string, ReturnType<typeof route<any, any>>> = {
  agreements: route({ query: z.object({ role: zRole, state: zState.optional() }) },
    ({ ctx, query }) => gates.agreementsFor(ctx.userId, query.role, query.state ? [query.state] : [], true)),
  status: route({ roles: ['gig_worker'] }, async ({ ctx }) => {
    await gates.evaluateWorkerTierStatus(ctx.userId);
    return asService(async (c) => (await gates.tierSummaryIn(c, ctx.userId)) ?? { tier1: null, tier2: null, tier3: null, badges: [] });
  }),
  'can-claim': route({ roles: ['gig_worker'], query: z.object({ order_id: zId.optional(), shift_id: zId.optional() }).refine((q) => !!q.order_id !== !!q.shift_id, 'Pass order_id or shift_id') },
    ({ ctx, query }) => gates.canWorkerClaimGig(ctx.userId, query.order_id ? { type: 'order', id: query.order_id } : { type: 'shift', id: query.shift_id! })),
};

/** POST /api/compliance/accept-agreements {role, document_ids, agree: true}: explicit, timestamped, versioned acceptance. */
const actions: Record<string, ReturnType<typeof route<any, any>>> = {
  'accept-agreements': route({ body: z.object({ role: zRole, document_ids: z.array(zId).min(1).max(40), agree: z.literal(true, { message: 'Tick the box to confirm you agree' }) }) },
    ({ ctx, body, ip, request }) => gates.acceptAgreements(ctx.userId, body, { ip, userAgent: request.headers.get('user-agent') })),
};

const missing = () => Response.json({ error: { code: 'not_found', message: notFound('Compliance action').message } }, { status: 404 });

export async function GET(request: Request, params: Record<string, string>) {
  const h = views[params.action];
  return h ? h(request, params) : missing();
}

export async function POST(request: Request, params: Record<string, string>) {
  const h = actions[params.action];
  return h ? h(request, params) : missing();
}
