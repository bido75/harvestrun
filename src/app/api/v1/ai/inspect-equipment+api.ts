import { route, z, zId } from '@/server/http';
import * as ai from '@/server/services/ai';

/**
 * POST /api/v1/ai/inspect-equipment {upload_id}: Gemma pre-screen of the onboarding cooler photo.
 * With device_result + model + latency_ms: log an on-device (LiteRT, Gemma 4 E2B) check instead.
 * Advisory only; an admin approves the cooler.
 */
export const POST = route({
  roles: ['gig_worker'], limit: 'auth',
  body: z.object({
    upload_id: zId, device_result: z.unknown().optional(),
    model: z.string().max(80).optional(), latency_ms: z.number().int().min(0).max(600_000).optional(),
  }),
}, ({ ctx, body }) => ai.inspectEquipment(ctx.userId, body.upload_id, body.device_result !== undefined
  ? { raw: body.device_result, model: body.model ?? 'gemma-4-e2b', latency_ms: body.latency_ms ?? 0 } : undefined));
