import { HttpError } from '@/server/errors';
import { route, zId } from '@/server/http';
import { animal, animalStatus } from '@/server/schemas';
import * as catalog from '@/server/services/catalog';
import { asUser, one } from '@/server/db';

/** PUT edits an available animal; PATCH sets Available / Reserved / In processing by hand. */
export const PUT = route({ roles: ['farmer'], body: animal }, async ({ ctx, params, body, ip }) => {
  const id = zId.parse(params.id);
  const row = await asUser(ctx.userId, (c) => one<{ farm_id: string }>(c, 'select farm_id from livestock_animals where item_id = $1', [id]));
  if (!row) throw new HttpError(404, 'Animal not found', 'not_found');
  return catalog.saveAnimal(ctx.userId, row.farm_id, body, id, ip);
});
export const PATCH = route({ roles: ['farmer'], body: animalStatus }, ({ ctx, params, body, ip }) => catalog.setAnimalStatus(ctx.userId, zId.parse(params.id), body.status, ip));
