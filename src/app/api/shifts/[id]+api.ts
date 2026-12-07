import { route, zId } from '@/server/http';
import { shift } from '@/server/schemas';
import * as shifts from '@/server/services/shifts';

export const PUT = route({ roles: ['farmer'], body: shift }, async ({ ctx, params, body, ip }) => { await shifts.updateShift(ctx.userId, zId.parse(params.id), body, ip); return { ok: true }; });
