import { route, zId } from '@/server/http';
import { animal } from '@/server/schemas';
import * as catalog from '@/server/services/catalog';

/** POST /api/farms/:id/animals: list one live animal (ear tag, breed, live weight, price per head or per lb live). */
export const POST = route({ roles: ['farmer'], body: animal, status: 201 }, ({ ctx, params, body, ip }) => catalog.saveAnimal(ctx.userId, zId.parse(params.id), body, undefined, ip));
