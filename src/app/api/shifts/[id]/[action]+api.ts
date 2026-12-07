import { notFound } from '@/server/errors';
import { route, z, zId } from '@/server/http';
import { zFix } from '@/server/schemas';
import * as shifts from '@/server/services/shifts';

const id = (p: Record<string, string>) => zId.parse(p.id);

/** POST /api/shifts/:id/cancel | claim | clock-in | clock-out | approve */
const actions: Record<string, ReturnType<typeof route<any, any>>> = {
  cancel: route({ roles: ['farmer'], body: z.object({ reason: z.string().trim().min(3).max(300) }) },
    async ({ ctx, params, body, ip }) => { await shifts.cancelShift(ctx.userId, id(params), body.reason, ip); return { ok: true }; }),
  claim: route({ roles: ['gig_worker'] }, ({ ctx, params, ip }) => shifts.claimShift(ctx.userId, id(params), ip)),
  'clock-in': route({ roles: ['gig_worker'], body: zFix }, ({ ctx, params, body, ip }) => shifts.clockIn(ctx.userId, id(params), body, ip)),
  'clock-out': route({ roles: ['gig_worker'], body: zFix.extend({ crates: z.number().int().min(0).max(10000).nullish() }) },
    ({ ctx, params, body, ip }) => shifts.clockOut(ctx.userId, id(params), body, body.crates ?? null, ip)),
  approve: route({ roles: ['farmer'], idempotent: true, body: z.object({ hours: z.number().min(0).max(16).optional(), crates: z.number().int().min(0).optional(), note: z.string().max(500).nullish() }) },
    ({ ctx, params, body, ip }) => shifts.approveTimecard(ctx.userId, id(params), body, ip)),
};

export async function POST(request: Request, params: Record<string, string>) {
  const h = actions[params.action];
  if (!h) return Response.json({ error: { code: 'not_found', message: notFound('Shift action').message } }, { status: 404 });
  return h(request, params);
}
