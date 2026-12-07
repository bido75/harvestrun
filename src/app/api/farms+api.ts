import { route, z, zLat, zLng } from '@/server/http';
import { zCategory, zMode } from '@/server/schemas';
import * as catalog from '@/server/services/catalog';

/** GET /api/farms?lat&lng&radius_miles&category&mode: PostGIS ST_DWithin discovery. */
export const GET = route(
  { query: z.object({ lat: z.coerce.number().pipe(zLat), lng: z.coerce.number().pipe(zLng), radius_miles: z.coerce.number().min(1).max(100).default(25), category: zCategory.optional(), mode: zMode.optional() }) },
  ({ ctx, query }) => catalog.discover(ctx.userId, query),
);
