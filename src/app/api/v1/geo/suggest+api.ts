import { env } from '@/server/env';
import { route, z } from '@/server/http';
import { suggestAddresses } from '@/server/providers/maps';

const coord = (min: number, max: number) => z.coerce.number().min(min).max(max).optional();

/** GET /api/v1/geo/suggest?q&lat&lng: address suggestions while typing (Mapbox; empty without a token). */
export const GET = route(
  { limit: 'mutation', query: z.object({ q: z.string().trim().min(3).max(200), lat: coord(-90, 90), lng: coord(-180, 180) }) },
  async ({ query }) => {
    const near = query.lat !== undefined && query.lng !== undefined ? { lat: query.lat, lng: query.lng } : undefined;
    return { configured: !!env.mapboxToken, suggestions: await suggestAddresses(query.q, near) };
  },
);
