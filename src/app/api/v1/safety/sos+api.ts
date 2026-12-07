import { route, z, zId, zLat, zLng } from '@/server/http';
import * as safety from '@/server/services/safety';

/**
 * POST /api/v1/safety/sos: records the incident, alerts safety ops (in-app + SMS to SAFETY_OPS_PHONE)
 * and texts the worker's emergency contact with GPS and the farm address. The app dials 911 itself.
 * No rate limit beyond 'mutation': an emergency button must never be throttled away.
 */
export const POST = route({
  limit: 'mutation',
  body: z.object({
    lat: zLat.optional(), lng: zLng.optional(), accuracy_m: z.number().min(0).max(100_000).optional(),
    order_id: zId.optional(), shift_id: zId.optional(),
    kind: z.enum(['sos', 'injury', 'harassment', 'vehicle', 'animal', 'weather', 'other']).optional(),
    notes: z.string().max(1000).nullish(),
  }),
}, ({ ctx, body, ip }) => safety.sos(ctx.userId, body, ip));
