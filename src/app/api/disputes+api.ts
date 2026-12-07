import { route } from '@/server/http';
import { dispute } from '@/server/schemas';
import * as money from '@/server/services/money';

export const GET = route({}, ({ ctx }) => money.myDisputes(ctx.userId));
export const POST = route({ body: dispute, status: 201 }, ({ ctx, body, ip }) => money.openDispute(ctx.userId, body, ip));
