import { route, z } from '@/server/http';
import { subscribe } from '@/server/realtime';

/** GET /api/events?access_token=…: Server-Sent Events. Each event names a changed table+id; clients refetch. */
export const GET = route({ limit: 'none', query: z.object({ access_token: z.string().optional() }) },
  ({ ctx, request }) => subscribe(ctx.userId, ctx.roles.has('gig_worker'), request.signal));
