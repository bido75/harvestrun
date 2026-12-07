import { notFound } from '@/server/errors';
import { route, z, zId } from '@/server/http';
import * as admin from '@/server/services/admin';
import * as money from '@/server/services/money';
import * as safety from '@/server/services/safety';
import { optimizeBatches } from '@/server/services/batches';
import { runWatchdog } from '@/server/services/watchdog';

/** GET /api/admin/queues | live | users?q= | audit?entity_type&entity_id */
const views: Record<string, ReturnType<typeof route<any, any>>> = {
  queues: route({ roles: ['admin'] }, () => admin.queues()),
  live: route({ roles: ['admin'] }, () => admin.liveBoard()),
  users: route({ roles: ['admin'], query: z.object({ q: z.string().max(100).default('') }) }, ({ query }) => admin.users(query.q)),
  audit: route({ roles: ['admin'], query: z.object({ entity_type: z.string().max(40).optional(), entity_id: z.string().max(80).optional() }) },
    ({ query }) => admin.auditLog(query.entity_type, query.entity_id)),
};

/** POST /api/admin/compliance-review | farm-review | worker-review | selfie-review | incident | strikes | optimize-batches | run-watchdog | refund | dispute-resolve | suspend */
const actions: Record<string, ReturnType<typeof route<any, any>>> = {
  'compliance-review': route({ roles: ['admin'], body: z.object({ doc_id: zId, approve: z.boolean(), notes: z.string().max(500).nullish() }) },
    async ({ ctx, body, ip }) => ({ ok: true, ...(await admin.reviewComplianceDoc(ctx.userId, body.doc_id, body.approve, body.notes ?? null, ip)) })),
  'farm-review': route({ roles: ['admin'], body: z.object({ farm_id: zId, decision: z.enum(['reject', 'reopen']), note: z.string().max(500).nullish() }) },
    async ({ ctx, body, ip }) => ({ ok: true, ...(await admin.reviewFarm(ctx.userId, body.farm_id, body.decision, body.note ?? null, ip)) })),
  'worker-review': route({ roles: ['admin'], body: z.object({ worker_id: zId, field: z.enum(['cooler', 'labor', 'background']), decision: z.enum(['approved', 'rejected', 'clear', 'consider']) }) },
    async ({ ctx, body, ip }) => { await admin.reviewWorker(ctx.userId, body.worker_id, body.field, body.decision, ip); return { ok: true }; }),
  refund: route({ roles: ['admin'], idempotent: 'required', body: z.object({ order_id: zId, amount_cents: z.number().int().positive(), reason: z.string().trim().min(3).max(300) }) },
    ({ ctx, body, ip }) => money.refundOrder(ctx.userId, body.order_id, body.amount_cents, body.reason, ip)),
  'dispute-resolve': route({ roles: ['admin'], body: z.object({ dispute_id: zId, outcome: z.enum(['resolved_refund', 'resolved_no_action', 'rejected', 'investigating']), refund_cents: z.number().int().positive().optional(), note: z.string().trim().min(3).max(1000) }) },
    async ({ ctx, body, ip }) => { await money.resolveDispute(ctx.userId, body.dispute_id, body, ip); return { ok: true }; }),
  'selfie-review': route({ roles: ['admin'], body: z.object({ check_id: zId, approve: z.boolean(), note: z.string().max(300).nullish() }) },
    ({ ctx, body, ip }) => safety.reviewSelfie(ctx.userId, body.check_id, body.approve, body.note ?? null, ip)),
  incident: route({ roles: ['admin'], body: z.object({ incident_id: zId, action: z.enum(['acknowledge', 'resolve']), note: z.string().max(1000).nullish() }) },
    ({ ctx, body, ip }) => safety.updateIncident(ctx.userId, body.incident_id, body.action, body.note ?? null, ip)),
  strikes: route({ roles: ['admin'], body: z.object({ worker_id: zId, strike_count: z.number().int().min(0).max(100), note: z.string().max(300).nullish() }) },
    ({ ctx, body, ip }) => safety.adjustStrikes(ctx.userId, body.worker_id, body.strike_count, body.note ?? null, ip)),
  'optimize-batches': route({ roles: ['admin'], body: z.object({ replan: z.boolean().default(false) }) }, ({ ctx, body }) => optimizeBatches(ctx.userId, body)),
  'run-watchdog': route({ roles: ['admin'] }, async () => (await runWatchdog()) ?? { skipped: 'another run is in progress' }),
  suspend: route({ roles: ['admin'], body: z.object({ user_id: zId, suspended: z.boolean() }) },
    async ({ ctx, body, ip }) => { await admin.setSuspended(ctx.userId, body.user_id, body.suspended, ip); return { ok: true }; }),
};

const miss = (what: string) => Response.json({ error: { code: 'not_found', message: notFound(what).message } }, { status: 404 });
export async function GET(request: Request, params: Record<string, string>) { return views[params.view]?.(request, params) ?? miss('Admin view'); }
export async function POST(request: Request, params: Record<string, string>) { return actions[params.view]?.(request, params) ?? miss('Admin action'); }
