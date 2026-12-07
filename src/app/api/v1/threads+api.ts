import { invalid } from '@/server/errors';
import { route, z, zId } from '@/server/http';
import * as chat from '@/server/services/chat';

/** GET /api/v1/threads?order_id= | ?shift_id=: open (or create) the masked conversation for an order or shift. */
export const GET = route({ query: z.object({ order_id: zId.optional(), shift_id: zId.optional() }) }, ({ ctx, query }) => {
  if (query.order_id) return chat.openThread(ctx.userId, { order_id: query.order_id });
  if (query.shift_id) return chat.openThread(ctx.userId, { shift_id: query.shift_id });
  throw invalid('Pass order_id or shift_id');
});
