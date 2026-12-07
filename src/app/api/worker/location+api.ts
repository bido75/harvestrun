import { route, zId } from '@/server/http';
import { zFix } from '@/server/schemas';
import * as dispatch from '@/server/services/dispatch';

/** POST /api/worker/location: GPS ping (every ~15 s while on a trip). */
export const POST = route({ roles: ['gig_worker'], limit: 'read', body: zFix.partial({ accuracy_m: true }).extend({ order_id: zId.optional() }) },
  ({ ctx, body }) => dispatch.ping(ctx.userId, body));
