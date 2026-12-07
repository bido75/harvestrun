import { route, z, zId } from '@/server/http';
import { zMode } from '@/server/schemas';
import * as orders from '@/server/services/orders';

/** GET /api/farm/orders?farm_id&status=a,b&mode&from&to */
export const GET = route(
  { roles: ['farmer'], query: z.object({ farm_id: zId.optional(), status: z.string().optional(), mode: zMode.optional(), from: z.string().datetime().optional(), to: z.string().datetime().optional() }) },
  ({ ctx, query }) => orders.listFarmOrders(ctx.userId, { ...query, status: query.status?.split(',').filter(Boolean) }),
);
