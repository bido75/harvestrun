import { route, z, zId } from '@/server/http';
import * as ai from '@/server/services/ai';

/** GET /api/v1/ai/farm-insights?farm_id=: shift headcount, pay, prep lead time and yield variance advice. */
export const GET = route({ roles: ['farmer'], limit: 'auth', query: z.object({ farm_id: zId }) }, ({ ctx, query }) => ai.farmInsights(ctx.userId, query.farm_id));
