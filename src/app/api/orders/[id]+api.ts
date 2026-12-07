import { route, zId } from '@/server/http';
import * as orders from '@/server/services/orders';

/** Visible to the customer, the farm, the assigned driver (and admins); RLS enforces it. */
export const GET = route({}, ({ ctx, params }) => orders.getOrder(ctx.userId, zId.parse(params.id)));
