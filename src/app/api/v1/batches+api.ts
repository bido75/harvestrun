import { route } from '@/server/http';
import * as batches from '@/server/services/batches';

/** GET /api/v1/batches: open routes (with why a route is blocked for this driver) and the driver's own routes. Admins see all active routes. */
export const GET = route({ roles: ['gig_worker'] }, async ({ ctx }) =>
  ctx.roles.has('admin') && !ctx.roles.has('gig_worker') ? { open: await batches.listAllBatches(), mine: [] } : batches.listBatches(ctx.userId));
