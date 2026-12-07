import { route, z, zLat, zLng } from '@/server/http';
import * as shifts from '@/server/services/shifts';

const here = z.object({ lat: z.coerce.number().pipe(zLat).optional(), lng: z.coerce.number().pipe(zLng).optional() });
export const GET = route({ roles: ['gig_worker'], query: here }, ({ ctx, query }) =>
  shifts.workerShifts(ctx.userId, query.lat != null && query.lng != null ? { lat: query.lat, lng: query.lng } : undefined));
