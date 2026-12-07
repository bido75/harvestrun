import { route, z, zId } from '@/server/http';
import * as ai from '@/server/services/ai';

/** GET /api/v1/ai/decisions: recent AI decisions (admin audit view). */
export const GET = route({ roles: ['admin'] }, () => ai.recentDecisions());

/** POST /api/v1/ai/decisions {decision_id, action, reason}: record a human accept / override / reject. */
export const POST = route({
  body: z.object({ decision_id: zId, action: z.enum(['accepted', 'overridden', 'rejected']), reason: z.string().trim().max(500).nullish() }),
}, ({ ctx, body }) => ai.overrideDecision(ctx.userId, ctx.roles.has('admin'), body.decision_id, body.action, body.reason ?? null));
