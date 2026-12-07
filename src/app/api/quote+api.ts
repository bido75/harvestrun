import { route } from '@/server/http';
import { checkout } from '@/server/schemas';
import * as orders from '@/server/services/orders';

/** POST /api/quote: priced with road miles; nothing is held or saved. */
export const POST = route({ roles: ['customer'], body: checkout, limit: 'read' }, async ({ ctx, body }) => {
  const { farm, dest, lines, ...q } = await orders.quote(ctx.userId, body);
  return { ...q, farm: { id: farm.id, name: farm.name }, delivery_address: dest.address, line_count: lines.length };
});
