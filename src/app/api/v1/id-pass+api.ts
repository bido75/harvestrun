import { route, z } from '@/server/http';
import * as idPass from '@/server/services/id-pass';

/**
 * GET /api/v1/id-pass?role=customer|farmer|gig_worker: the signed-in person's own Digital ID Pass and,
 * while it is unlocked, a QR token valid for 60 seconds. The app asks again every 30 seconds.
 */
export const GET = route({ query: z.object({ role: z.enum(['customer', 'farmer', 'gig_worker']) }) },
  ({ ctx, query }) => idPass.myPass(ctx.userId, query.role));
