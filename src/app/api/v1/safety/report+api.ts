import { REPORTABLE_KINDS } from '@/domain/incidents';
import { route, z, zId } from '@/server/http';
import * as incidents from '@/server/services/incidents';

/**
 * POST /api/v1/safety/report: report someone you worked with on an order or shift (theft, tampering, threats,
 * fraud, unsafe conduct, damage). Evidence is snapshotted and held at once; severe kinds pause the reported
 * account pending a P1/P2 review. Emergencies use the SOS button instead.
 */
export const POST = route({
  limit: 'mutation',
  body: z.object({
    kind: z.enum(REPORTABLE_KINDS),
    subject: z.enum(['driver', 'customer', 'farmer', 'worker']),
    order_id: zId.optional(), shift_id: zId.optional(),
    notes: z.string().trim().min(10, 'Tell us what happened (at least a sentence)').max(2000),
  }).refine((b) => !!b.order_id !== !!b.shift_id, { message: 'Choose the order or the shift this is about' }),
  status: 201,
}, ({ ctx, body, ip }) => incidents.reportIncident(ctx.userId, body, ip));
