import { route, zId } from '@/server/http';
import { item } from '@/server/schemas';
import * as catalog from '@/server/services/catalog';

/** POST /api/farms/:id/items: create a listing (meat requires a verified inspection; enforced in the DB too). */
export const POST = route({ roles: ['farmer'], body: item, status: 201 }, ({ ctx, params, body, ip }) => catalog.saveItem(ctx.userId, zId.parse(params.id), body, undefined, ip));
