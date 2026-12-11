import { route, z } from '@/server/http';
import { reverseGeocode } from '@/server/providers/maps';

/** GET /api/v1/geo/reverse?lat&lng: the street address at a GPS fix (Mapbox; null without a token or a match). */
export const GET = route(
  { limit: 'mutation', query: z.object({ lat: z.coerce.number().min(-90).max(90), lng: z.coerce.number().min(-180).max(180) }) },
  async ({ query }) => ({ place: await reverseGeocode(query.lat, query.lng) }),
);
