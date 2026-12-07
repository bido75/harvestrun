import { route, z, zLat, zLng } from '@/server/http';
import * as dispatch from '@/server/services/dispatch';

const here = z.object({ lat: z.coerce.number().pipe(zLat).optional(), lng: z.coerce.number().pipe(zLng).optional() });

/** GET /api/worker/feed: available gigs near the worker, each with blocked_reason if they cannot take it. */
export const GET = route({ roles: ['gig_worker'], query: here }, ({ ctx, query }) =>
  dispatch.feed(ctx.userId, query.lat != null && query.lng != null ? { lat: query.lat, lng: query.lng } : undefined));
