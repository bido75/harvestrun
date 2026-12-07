import { route, zId } from '@/server/http';
import { shift } from '@/server/schemas';
import * as shifts from '@/server/services/shifts';

export const GET = route({ roles: ['farmer'] }, ({ ctx, params }) => shifts.farmShifts(ctx.userId, zId.parse(params.id)));
export const POST = route({ roles: ['farmer'], body: shift, status: 201 }, async ({ ctx, params, body, ip }) => ({ id: await shifts.createShift(ctx.userId, zId.parse(params.id), body, ip) }));
