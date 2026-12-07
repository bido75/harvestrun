import { route, z, zId, zLat, zLng } from '@/server/http';
import * as catalog from '@/server/services/catalog';

export const GET = route(
  { query: z.object({ lat: z.coerce.number().pipe(zLat).optional(), lng: z.coerce.number().pipe(zLng).optional() }) },
  ({ ctx, params, query }) => catalog.farmDetail(ctx.userId, zId.parse(params.id), query.lat != null && query.lng != null ? { lat: query.lat, lng: query.lng } : undefined),
);
