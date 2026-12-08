import { route, z, zLat, zLng } from '@/server/http';
import * as idPass from '@/server/services/id-pass';

/**
 * POST /api/v1/verify-id {token, location?}: check a scanned Digital ID Pass QR. Any signed-in member can
 * scan (farm gate, doorstep, self-pickup); the answer holds public pass details only and every scan is logged.
 * POST rather than GET /verify-id/:token so the short-lived token stays out of URLs and access logs.
 */
export const POST = route({
  body: z.object({ token: z.string().trim().min(10).max(600), location: z.object({ lat: zLat, lng: zLng }).optional() }),
}, ({ ctx, body }) => idPass.verifyPass(ctx.userId, body.token, body.location));
