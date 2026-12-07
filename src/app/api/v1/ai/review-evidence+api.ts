import { route, z, zId } from '@/server/http';
import * as ai from '@/server/services/ai';

/** POST /api/v1/ai/review-evidence {dispute_id} | {compliance_doc_id}: advisory evidence summary for admins. */
export const POST = route({
  roles: ['admin'], limit: 'auth',
  body: z.object({ dispute_id: zId.optional(), compliance_doc_id: zId.optional() })
    .refine((b) => !!b.dispute_id !== !!b.compliance_doc_id, 'Send exactly one of dispute_id or compliance_doc_id'),
}, ({ ctx, body }) => ai.reviewEvidence(ctx.userId, body));
