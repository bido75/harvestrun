import { route, z, zId } from '@/server/http';
import * as dispatch from '@/server/services/dispatch';

/**
 * POST /api/v1/orders/scan-qr {qr_token, order_id?}: the courier scans the farm's signed pickup QR and
 * gets the sealed manifest back read-only (order, ear tags, final weight, package count, holding temp,
 * cut sheet, drop-off notes) plus the cross-check rows Gemma or the courier must confirm.
 */
export const POST = route({
  roles: ['gig_worker'], limit: 'mutation',
  body: z.object({ qr_token: z.string().trim().min(10).max(600), order_id: zId.optional() }),
}, ({ ctx, body }) => dispatch.scanPickupQr(ctx.userId, body.qr_token, body.order_id));
