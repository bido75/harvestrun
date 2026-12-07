import { MAX_PACKAGES, manualChecksSchema } from '@/domain/pickup';
import { notFound } from '@/server/errors';
import { route, z, zId } from '@/server/http';
import { dispute as zDispute } from '@/server/schemas';
import * as dispatch from '@/server/services/dispatch';
import * as money from '@/server/services/money';
import * as orders from '@/server/services/orders';
import * as subs from '@/server/services/substitutions';
import * as safety from '@/server/services/safety';

const id = (p: Record<string, string>) => zId.parse(p.id);

/**
 * POST /api/orders/:id/:action
 *  farmer:  start-prep | ready {weights[], package_count, farmer_verified_temp_f} | cancel {reason}
 *  worker:  claim | start-trip | release {reason} | pickup {qr_token, cooler_photo_upload_id, manual_checks?} | deliver {photo_upload_id}
 *  customer: cancel {reason} | review {target_type, rating, comment} | dispute {...} | reorder
 */
const actions: Record<string, ReturnType<typeof route<any, any>>> = {
  'start-prep': route({ roles: ['farmer'] }, ({ ctx, params }) => orders.startPrep(ctx.userId, id(params))),
  ready: route({ roles: ['farmer'], idempotent: true, body: z.object({
      weights: z.array(z.object({ order_item_id: zId, final_weight_lbs: z.number().positive().max(1000) })).default([]),
      package_count: z.number().int().min(1).max(MAX_PACKAGES).optional(),
      farmer_verified_temp_f: z.number().min(-40).max(120).optional(),
    }) },
    ({ ctx, params, body, ip }) => orders.finalizeAndReady(ctx.userId, id(params), body.weights, ip, { package_count: body.package_count, farmer_verified_temp_f: body.farmer_verified_temp_f })),
  cancel: route({ body: z.object({ reason: z.string().trim().min(3).max(300), accept_fee_cents: z.number().int().min(0).optional() }) },
    ({ ctx, params, body, ip }) => orders.cancelOrder(ctx.userId, id(params), body.reason, ctx.roles.has('admin'), ip, body.accept_fee_cents)),
  claim: route({ roles: ['gig_worker'], limit: 'mutation' }, ({ ctx, params, ip }) => dispatch.claim(ctx.userId, id(params), ip)),
  'start-trip': route({ roles: ['gig_worker'] }, ({ ctx, params }) => dispatch.startTrip(ctx.userId, id(params))),
  release: route({ roles: ['gig_worker'], body: z.object({ reason: z.string().trim().min(3).max(300) }) },
    async ({ ctx, params, body }) => { await dispatch.releaseClaim(ctx.userId, id(params), body.reason); return { ok: true }; }),
  // Zero-touch: no weights or temperatures from the courier. temperature_f is read only for orders made ready before the farm logged one.
  pickup: route({ roles: ['gig_worker'], body: z.object({
      qr_token: z.string().min(10).max(600), cooler_photo_upload_id: zId.optional(), manual_checks: manualChecksSchema.optional(),
      temperature_f: z.number().min(-40).max(120).optional(),
    }) },
    ({ ctx, params, body, ip }) => dispatch.pickup(ctx.userId, id(params), body, ip)),
  deliver: route({ roles: ['gig_worker'], body: z.object({ photo_upload_id: zId }) }, ({ ctx, params, body, ip }) => dispatch.deliver(ctx.userId, id(params), body, ip)),
  // Two-way ratings: customers rate farm + driver, drivers rate farm + customer, farms rate driver + customer.
  review: route({ roles: ['customer', 'gig_worker', 'farmer'], body: z.object({ target_type: z.enum(['farm', 'worker', 'customer']), rating: z.number().int().min(1).max(5), comment: z.string().max(1000).nullish(), tags: z.array(z.string().max(40)).max(8).optional() }) },
    ({ ctx, params, body }) => safety.rate(ctx.userId, id(params), body)),
  dispute: route({ roles: ['customer'], body: zDispute.omit({ order_id: true, shift_id: true }) },
    ({ ctx, params, body, ip }) => money.openDispute(ctx.userId, { ...body, order_id: id(params) }, ip)),
  reorder: route({ roles: ['customer'] }, ({ ctx, params }) => orders.reorder(ctx.userId, id(params))),
  // Out-of-stock flow: the farm (or the Pick & Deliver worker) proposes; the customer has 10 minutes to answer.
  'propose-substitution': route({ roles: ['farmer', 'gig_worker'], body: z.object({
      order_item_id: zId, kind: z.enum(['swap', 'adjust', 'remove']), substitute_item_id: zId.nullish(),
      quantity: z.number().int().min(1).max(100).nullish(), weight_lbs: z.number().positive().max(500).nullish(), note: z.string().trim().max(300).nullish(),
    }) },
    ({ ctx, params, body, ip }) => subs.propose(ctx.userId, id(params), body, ip)),
  substitution: route({ roles: ['customer'], body: z.object({ order_item_id: zId, approve: z.boolean() }) },
    ({ ctx, params, body, ip }) => subs.decide(ctx.userId, id(params), body.order_item_id, body.approve, ip)),
};

export async function POST(request: Request, params: Record<string, string>) {
  const h = actions[params.action];
  if (!h) return Response.json({ error: { code: 'not_found', message: notFound('Order action').message } }, { status: 404 });
  return h(request, params);
}
