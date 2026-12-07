import { route, z, zId, zLat, zLng } from '@/server/http';
import * as dispatch from '@/server/services/dispatch';

/**
 * POST /api/v1/telemetry: GPS every 5-10 s while on a gig. Stores speed/heading history, mirrors the
 * driver pin onto the order, acknowledges the claim once moving, refreshes the road ETA at most once a
 * minute and sends a single "3 minutes away" push. Background GPS needs a development build.
 */
export const POST = route({
  roles: ['gig_worker'], limit: 'read',
  body: z.object({
    lat: zLat, lng: zLng,
    accuracy_m: z.number().min(0).max(10_000).optional(),
    speed_mph: z.number().min(0).max(199).optional(),
    heading: z.number().min(0).lt(360).optional(),
    order_id: zId.optional(),
  }),
}, ({ ctx, body }) => dispatch.ping(ctx.userId, body));
