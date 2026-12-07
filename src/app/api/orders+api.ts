import { route } from '@/server/http';
import { checkout } from '@/server/schemas';
import * as orders from '@/server/services/orders';

export const GET = route({ roles: ['customer'] }, ({ ctx }) => orders.listCustomerOrders(ctx.userId));

/** POST /api/orders (Idempotency-Key required): authorize the hold and create the order atomically. */
export const POST = route({ roles: ['customer'], body: checkout, idempotent: 'required', status: 201 },
  ({ ctx, body, request, ip }) => orders.placeOrder(ctx.userId, body, request.headers.get('idempotency-key')!, ip));
