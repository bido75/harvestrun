import { route, zId } from '@/server/http';
import { claimBatch } from '@/server/services/batches';

/** POST /api/v1/batches/:id/claim: take the whole route (atomic; one driver wins). */
export const POST = route({ roles: ['gig_worker'], limit: 'mutation' }, ({ ctx, params, ip }) => claimBatch(ctx.userId, zId.parse(params.id), ip));
