import { route, z } from '@/server/http';
import { optimizeBatches } from '@/server/services/batches';

/**
 * POST /api/v1/batches/optimize (admin; the watchdog also runs it every minute): re-plans unclaimed
 * scheduled_batch orders into multi-stop routes. Drop-offs are ordered meat first, then other chilled
 * goods, then hardy produce; cold-chain transit is capped at 90 minutes.
 */
export const POST = route({ roles: ['admin'], limit: 'auth', body: z.object({ replan: z.boolean().default(false) }) }, ({ ctx, body }) => optimizeBatches(ctx.userId, body));
