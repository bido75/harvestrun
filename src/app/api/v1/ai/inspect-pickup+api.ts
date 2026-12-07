import { route, z, zId } from '@/server/http';
import * as ai from '@/server/services/ai';

/**
 * POST /api/v1/ai/inspect-pickup {order_id, upload_id}: server vision check of the cooler photo.
 * With device_result + model + latency_ms: log an on-device (LiteRT) inspection instead.
 */
export const POST = route({
  roles: ['gig_worker'], limit: 'auth',
  body: z.object({
    order_id: zId, upload_id: zId, device_result: z.unknown().optional(),
    model: z.string().max(80).optional(), latency_ms: z.number().int().min(0).max(600_000).optional(),
  }),
}, ({ ctx, body }) => (body.device_result !== undefined
  ? ai.recordDeviceInspection(ctx.userId, body.order_id, body.upload_id, body.device_result, body.model ?? 'gemma-4-e2b', body.latency_ms ?? 0)
  : ai.inspectPickup(ctx.userId, body.order_id, body.upload_id)));
