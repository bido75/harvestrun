import { HttpError } from '@/server/errors';
import { route, zId } from '@/server/http';
import { item, itemPatch } from '@/server/schemas';
import * as catalog from '@/server/services/catalog';
import { asUser, one } from '@/server/db';

/** PUT replaces a listing; PATCH toggles availability / stock / price / archive. */
export const PUT = route({ roles: ['farmer'], body: item }, async ({ ctx, params, body, ip }) => {
  const id = zId.parse(params.id);
  const row = await asUser(ctx.userId, (c) => one<{ farm_id: string }>(c, 'select farm_id from inventory_items where id = $1', [id]));
  if (!row) throw new HttpError(404, 'Item not found', 'not_found');
  return catalog.saveItem(ctx.userId, row.farm_id, body, id, ip);
});
export const PATCH = route({ roles: ['farmer'], body: itemPatch }, ({ ctx, params, body }) => catalog.patchItem(ctx.userId, zId.parse(params.id), body));
