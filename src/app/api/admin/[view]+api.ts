import { ADMIN_SUB_ROLES } from '@/domain/admin';
import { SEVERITIES } from '@/domain/incidents';
import { BACKGROUND_POLICIES } from '@/domain/worker-gates';
import { notFound } from '@/server/errors';
import { route, z, zId } from '@/server/http';
import * as admin from '@/server/services/admin';
import * as console_ from '@/server/services/admin-console';
import { optimizeBatches } from '@/server/services/batches';
import * as pricing from '@/server/services/delivery-pricing';
import { runComplianceWatchdog } from '@/server/services/compliance-watchdog';
import { runWatchdog } from '@/server/services/watchdog';
import * as incidents from '@/server/services/incidents';
import * as marketing from '@/server/services/marketing';
import * as gates from '@/server/services/worker-gates';

const note = z.string().trim().max(1000).nullish();
const reason = z.string().trim().min(2).max(60);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const consentChannel = z.enum(['sms_transactional', 'sms_marketing', 'email_marketing']);
const marketingFilter = z.object({
  channel: consentChannel.optional(), status: z.enum(['opted_in', 'opted_out', 'never']).optional(), source: z.string().regex(/^[a-z_]{2,40}$/).optional(),
  in_service_area: z.enum(['yes', 'no', 'unknown']).optional(), interested_as: z.enum(['customer', 'farmer', 'gig_worker']).optional(),
  interest: z.string().regex(/^[a-z_]{2,40}$/).optional(), lead_status: z.enum(['new', 'engaged', 'customer', 'waitlist', 'unsubscribed']).optional(),
  min_score: z.coerce.number().int().min(0).max(100).optional(), q: z.string().trim().max(100).optional(), since: date.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(), offset: z.coerce.number().int().min(0).max(100000).optional(),
});
const assessment = z.object({
  nature_gravity: z.string().trim().min(3).max(1000),
  time_elapsed: z.string().trim().min(1).max(300),
  job_relevance: z.string().trim().min(3).max(1000),
  mitigating_evidence: z.string().trim().max(2000).nullish(),
  notes: z.string().trim().max(2000).nullish(),
});

/**
 * GET /api/admin/:view. Every view is RBAC-gated by admin sub-role (super_admin, compliance_officer, dispatch_ops, support_agent).
 *   me | team | queues | live | users?q= | audit | farms?filter= | farm?id= | workers?status= | worker?id= | gear | dispatch | pricing
 *   disputes?status= | dispute?id= | claim-packet?id= | finance?days=
 */
const views: Record<string, ReturnType<typeof route<any, any>>> = {
  me: route({ roles: ['admin'] }, ({ ctx }) => console_.me(ctx)),
  team: route({ admin: 'team.manage', stepUp: false }, () => console_.team()),
  queues: route({ admin: 'console.view' }, () => admin.queues()),
  live: route({ admin: 'dispatch.view' }, () => admin.liveBoard()),
  users: route({ admin: 'users.view', query: z.object({ q: z.string().max(100).default('') }) }, ({ query }) => admin.users(query.q)),
  audit: route({ admin: 'audit.view', query: z.object({ target_type: z.string().max(40).optional(), target_id: z.string().max(80).optional(), admin_id: zId.optional(),
      action: z.string().max(60).optional(), before_id: z.coerce.number().int().positive().optional(), entity_type: z.string().max(40).optional(), entity_id: z.string().max(80).optional() }) },
    ({ query }) => console_.auditTrail({ ...query, target_type: query.target_type ?? query.entity_type, target_id: query.target_id ?? query.entity_id })),
  farms: route({ admin: 'farms.review', query: z.object({ filter: z.enum(['pending_review', 'meat_pending', 'expiring', 'active', 'suspended']).default('pending_review') }) },
    ({ query }) => console_.farmQueue(query.filter)),
  farm: route({ admin: 'farms.review', query: z.object({ id: zId }) }, ({ query }) => console_.farmDetail(query.id)),
  workers: route({ admin: 'workers.screen', query: z.object({ status: z.enum(console_.BG_STATUSES).optional() }) }, ({ query }) => console_.workerScreening(query.status)),
  worker: route({ admin: 'workers.screen', query: z.object({ id: zId }) }, ({ query }) => console_.workerDetail(query.id)),
  gear: route({ admin: 'workers.gear' }, () => console_.gearQueue()),
  dispatch: route({ admin: 'dispatch.view' }, () => console_.dispatchBoard()),
  pricing: route({ admin: 'dispatch.view' }, () => pricing.pricingStatus()),
  disputes: route({ admin: 'disputes.view', query: z.object({ status: z.enum(['open', 'closed', 'all']).default('open') }) }, ({ query }) => console_.disputeList(query.status)),
  dispute: route({ admin: 'disputes.view', query: z.object({ id: zId }) }, ({ query }) => console_.disputeDetail(query.id)),
  'claim-packet': route({ admin: 'disputes.resolve', query: z.object({ id: zId }) }, ({ ctx, query, ip }) => console_.claimPacket(ctx.userId, query.id, ip)),
  legal: route({ admin: 'workers.screen' }, async () => ({ documents: await gates.legalDocumentList(), background_check_policy: await gates.currentBackgroundPolicy(),
    background_check_after_gigs: await gates.currentBackgroundAfterGigs(), auto_suspend_severe_reports: await incidents.autoSuspendPolicy() })),
  'incident-detail': route({ admin: 'safety.respond', query: z.object({ id: zId }) }, ({ query }) => incidents.incidentDetail(query.id)),
  finance: route({ admin: 'finance.view', query: z.object({ days: z.coerce.number().int().min(1).max(366).default(30) }) }, ({ query }) => console_.finance(query.days)),
  // Marketing consent and qualified leads
  marketing: route({ admin: 'marketing.read' }, () => marketing.adminOverview()),
  'marketing-contacts': route({ admin: 'marketing.read', query: marketingFilter }, ({ query }) => marketing.adminContacts(query)),
  'marketing-contact': route({ admin: 'marketing.read', query: z.object({ id: zId }) }, ({ query }) => marketing.adminContactHistory(query.id)),
  'marketing-export': route({ admin: 'marketing.export', query: marketingFilter.extend({ channel: z.enum(['sms_marketing', 'email_marketing']) }) },
    ({ ctx, query, ip }) => marketing.adminExport(ctx.userId, query.channel, { ...query, channel: undefined, status: undefined }, ip)),
};

/** POST /api/admin/:action. Sensitive permissions (refunds, payout holds, FCRA notices, commission, suspensions, team) also need a fresh step-up. */
const actions: Record<string, ReturnType<typeof route<any, any>>> = {
  'step-up': route({ roles: ['admin'], limit: 'auth', body: z.object({ password: z.string().min(1).max(200).optional(), code: z.string().regex(/^\d{6}$/).optional() }).refine((b) => !!b.password !== !!b.code, 'Enter your password or a one-time code') },
    ({ ctx, body, ip }) => console_.stepUp(ctx, body, ip)),
  team: route({ admin: 'team.manage', body: z.object({ email: z.string().email(), sub_role: z.enum(ADMIN_SUB_ROLES), grant: z.boolean(), note }) },
    ({ ctx, body, ip }) => console_.setSubRole(ctx.userId, body, ip)),

  // Farms
  'farm-doc-review': route({ admin: 'farms.review', body: z.object({ doc_id: zId, decision: z.enum(['approve', 'reject', 'resubmit']), reason_code: reason.nullish(), note,
      inspection_number: z.string().trim().max(60).nullish(), expires_at: date.nullish() }) },
    ({ ctx, body, ip }) => console_.reviewFarmDoc(ctx.userId, body.doc_id, body, ip)),
  'farm-capabilities': route({ admin: 'farms.capabilities', body: z.object({ farm_id: zId, can_sell_produce: z.boolean().optional(), can_sell_meat: z.boolean().optional(),
      can_post_labor_shifts: z.boolean().optional(), reason_code: reason, note }) },
    ({ ctx, body, ip }) => console_.setFarmCapabilities(ctx.userId, body.farm_id, body, ip)),
  'farm-suspend': route({ admin: 'farms.suspend', body: z.object({ farm_id: zId, suspend: z.boolean(), reason_code: reason, note }) },
    ({ ctx, body, ip }) => console_.suspendFarm(ctx.userId, body.farm_id, body, ip)),
  'farm-review': route({ admin: 'farms.review', body: z.object({ farm_id: zId, decision: z.enum(['reject', 'reopen']), note: z.string().max(500).nullish() }) },
    async ({ ctx, body, ip }) => ({ ok: true, ...(await console_.reviewFarmApplication(ctx.userId, body.farm_id, body.decision, body.note ?? null, ip)) })),
  // First-console shape, kept for existing clients.
  'compliance-review': route({ admin: 'farms.review', body: z.object({ doc_id: zId, approve: z.boolean(), notes: z.string().max(500).nullish(), reason_code: reason.nullish() }) },
    async ({ ctx, body, ip }) => ({ ok: true, ...(await console_.reviewFarmDoc(ctx.userId, body.doc_id,
      { decision: body.approve ? 'approve' : 'reject', reason_code: body.approve ? null : body.reason_code ?? 'document_illegible', note: body.notes }, ip)) })),

  // Workers
  fcra: route({ admin: 'workers.fcra', body: z.object({ worker_id: zId, action: z.enum(['assess', 'pre_adverse', 'final_adverse', 'clear', 'cancel']), assessment: assessment.optional(), reason_code: reason, note }) },
    ({ ctx, body, ip }) => console_.fcraAction(ctx.userId, body.worker_id, body, ip)),
  'gear-review': route({ admin: 'workers.gear', body: z.object({ worker_id: zId, item: z.enum(['cooler', 'insurance', 'license', 'identity', 'equipment']), decision: z.enum(['approve', 'reject']), reason_code: reason.nullish(), note }) },
    ({ ctx, body, ip }) => console_.reviewGear(ctx.userId, body.worker_id, body, ip)),
  'gear-bulk-approve': route({ admin: 'workers.gear', body: z.object({ min_confidence: z.number().min(0.9).max(1).default(0.9) }) },
    ({ ctx, body, ip }) => console_.bulkApproveCoolers(ctx.userId, ip, body.min_confidence)),
  'worker-review': route({ admin: 'workers.gear', body: z.object({ worker_id: zId, field: z.enum(['cooler', 'labor', 'background']), decision: z.enum(['approved', 'rejected', 'clear', 'consider']) }) },
    async ({ ctx, body, ip, admin: a }) => {
      if (body.field === 'background' && !a.permissions.has('workers.fcra')) return Response.json({ error: { code: 'admin_forbidden', message: 'Background decisions need a compliance officer' } }, { status: 403 });
      await console_.reviewWorkerLegacy(ctx.userId, body.worker_id, body.field, body.decision, ip); return { ok: true };
    }),
  'selfie-review': route({ admin: 'workers.gear', body: z.object({ check_id: zId, approve: z.boolean(), note: z.string().max(300).nullish() }) },
    ({ ctx, body, ip }) => admin.reviewSelfieAudited(ctx.userId, body.check_id, body.approve, body.note ?? null, ip)),
  // Legal documents and the background check policy (counsel-approved versions, enforcement switch)
  'legal-publish': route({ admin: 'compliance.legal', body: z.object({ doc_key: z.string().regex(/^[a-z0-9_]{2,40}$/), version: z.string().trim().min(1).max(40),
      title: z.string().trim().min(2).max(120), body_markdown: z.string().min(20).max(200_000), state_code: z.string().regex(/^[A-Z]{2}$/).nullish(),
      applies_to: z.array(z.enum(['customer', 'farmer', 'gig_worker'])).min(1), enforced: z.boolean(), reason_code: reason, note }) },
    ({ ctx, body, ip }) => gates.publishLegalDocument(ctx.userId, body, ip)),
  'legal-enforce': route({ admin: 'compliance.legal', body: z.object({ document_id: zId, enforced: z.boolean(), reason_code: reason, note }) },
    ({ ctx, body, ip }) => gates.setLegalDocumentEnforced(ctx.userId, body.document_id, body.enforced, body, ip)),
  'background-policy': route({ admin: 'compliance.legal', body: z.object({ policy: z.enum(BACKGROUND_POLICIES), reason_code: reason, note }) },
    ({ ctx, body, ip }) => gates.setBackgroundPolicy(ctx.userId, body.policy, body, ip)),
  'background-after-gigs': route({ admin: 'compliance.legal', body: z.object({ gigs: z.number().int().min(0).max(1000), reason_code: reason, note }) },
    ({ ctx, body, ip }) => gates.setBackgroundAfterGigs(ctx.userId, body.gigs, body, ip)),
  'run-compliance-watchdog': route({ admin: 'compliance.run_watchdog' }, async () => (await runComplianceWatchdog()) ?? { skipped: 'another run is in progress' }),

  // Dispatch
  'order-assign': route({ admin: 'dispatch.override', body: z.object({ order_id: zId, worker_id: zId, reason_code: reason, note }) },
    ({ ctx, body, ip }) => console_.forceAssignOrder(ctx.userId, body.order_id, body.worker_id, body, ip)),
  'order-requeue': route({ admin: 'dispatch.override', body: z.object({ order_id: zId, reason_code: reason, note }) },
    ({ ctx, body, ip }) => console_.requeueOrder(ctx.userId, body.order_id, body, ip)),
  'order-cancel': route({ admin: 'dispatch.override', body: z.object({ order_id: zId, reason_code: reason, note }) },
    ({ ctx, body, ip }) => console_.cancelOrderAsAdmin(ctx.userId, body.order_id, body, ip)),
  'shift-assign': route({ admin: 'dispatch.override', body: z.object({ shift_id: zId, worker_id: zId.nullable(), reason_code: reason, note }) },
    ({ ctx, body, ip }) => console_.forceAssignShift(ctx.userId, body.shift_id, body.worker_id, body, ip)),
  'geofence-override': route({ admin: 'dispatch.override', body: z.object({ shift_id: zId, event: z.enum(['clock_in', 'clock_out']), crates: z.number().int().min(0).max(10000).nullish(), reason_code: reason, note: z.string().trim().min(5).max(1000) }) },
    ({ ctx, body, ip }) => console_.geofenceOverride(ctx.userId, body.shift_id, body, ip)),
  'incident-severity': route({ admin: 'safety.respond', body: z.object({ incident_id: zId, severity: z.enum(SEVERITIES), reason_code: reason, note }) },
    ({ ctx, body, ip }) => incidents.setIncidentSeverity(ctx.userId, body.incident_id, body.severity, body, ip)),
  'incident-hold': route({ admin: 'compliance.legal', body: z.object({ incident_id: zId, hold: z.boolean(), reason_code: reason, note }) },
    ({ ctx, body, ip }) => incidents.setIncidentHold(ctx.userId, body.incident_id, body.hold, body, ip)),
  'incident-snapshot': route({ admin: 'safety.respond', body: z.object({ incident_id: zId }) }, ({ ctx, body, ip }) => incidents.snapshotEvidence(ctx.userId, body.incident_id, ip)),
  'review-flag-clear': route({ admin: 'workers.screen', body: z.object({ worker_id: zId, reason_code: reason, note }) },
    ({ ctx, body, ip }) => incidents.clearReviewFlag(ctx.userId, body.worker_id, body, ip)),
  'auto-suspend-policy': route({ admin: 'compliance.legal', body: z.object({ on: z.boolean(), reason_code: reason, note }) },
    ({ ctx, body, ip }) => incidents.setAutoSuspendPolicy(ctx.userId, body.on, body, ip)),
  incident: route({ admin: 'safety.respond', body: z.object({ incident_id: zId, action: z.enum(['acknowledge', 'resolve']), note: z.string().max(1000).nullish() }) },
    ({ ctx, body, ip }) => console_.respondIncident(ctx.userId, body.incident_id, body.action, body.note ?? null, ip)),
  'pricing-weather': route({ admin: 'dispatch.override', body: z.object({ on: z.boolean(), hours: z.number().int().min(1).max(72).nullish(), reason_code: reason, note }) },
    ({ ctx, body, ip }) => pricing.setAdverseWeather(ctx.userId, body, ip)),
  'optimize-batches': route({ admin: 'dispatch.override', body: z.object({ replan: z.boolean().default(false) }) }, ({ ctx, body }) => optimizeBatches(ctx.userId, body)),
  'run-watchdog': route({ admin: 'dispatch.override' }, async () => (await runWatchdog()) ?? { skipped: 'another run is in progress' }),

  // Disputes & money
  'dispute-refund': route({ admin: 'refunds.issue', idempotent: 'required', body: z.object({ dispute_id: zId, amount_cents: z.number().int().positive().max(10_000_000), reason_code: reason, note }) },
    ({ ctx, body, ip }) => console_.disputeRefund(ctx.userId, body.dispute_id, body, ip)),
  'dispute-resolve': route({ admin: 'disputes.resolve', body: z.object({ dispute_id: zId, outcome: z.enum(['resolved_refund', 'resolved_no_action', 'rejected', 'investigating']), refund_cents: z.number().int().positive().optional(), note: z.string().trim().min(3).max(1000) }) },
    async ({ ctx, body, ip, admin: a }) => {
      if (body.outcome === 'resolved_refund' && !a.permissions.has('refunds.issue')) return Response.json({ error: { code: 'admin_forbidden', message: 'Refunds need a support agent or super admin' } }, { status: 403 });
      return console_.resolveDispute(ctx.userId, body.dispute_id, body, ip);
    }),
  refund: route({ admin: 'refunds.issue', idempotent: 'required', body: z.object({ order_id: zId, amount_cents: z.number().int().positive(), reason: z.string().trim().min(3).max(300) }) },
    ({ ctx, body, ip }) => admin.refundAudited(ctx.userId, body.order_id, body.amount_cents, body.reason, ip)),
  'payout-hold': route({ admin: 'payouts.hold', body: z.object({ order_id: zId.optional(), shift_id: zId.optional(), hold: z.boolean(), reason_code: reason, note }) },
    ({ ctx, body, ip }) => console_.setPayoutHold(ctx.userId, body, ip)),
  strike: route({ admin: 'strikes.manage', body: z.object({ worker_id: zId, delta: z.union([z.literal(1), z.literal(-1)]), reason_code: reason, note, dispute_id: zId.nullish() }) },
    ({ ctx, body, ip }) => console_.recordStrike(ctx.userId, body.worker_id, body, ip)),
  strikes: route({ admin: 'strikes.manage', body: z.object({ worker_id: zId, strike_count: z.number().int().min(0).max(100), note: z.string().max(300).nullish() }) },
    ({ ctx, body, ip }) => admin.setStrikesAudited(ctx.userId, body.worker_id, body.strike_count, body.note ?? null, ip)),
  commission: route({ admin: 'finance.commission', body: z.object({ farm_id: zId, rate: z.number().min(0).max(0.5), reason_code: reason, note }) },
    ({ ctx, body, ip }) => console_.setCommission(ctx.userId, body.farm_id, body, ip)),
  'w9-status': route({ admin: 'finance.commission', body: z.object({ user_id: zId, verified: z.boolean() }) },
    ({ ctx, body, ip }) => console_.setW9Verified(ctx.userId, body.user_id, body.verified, ip)),

  // Users
  suspend: route({ admin: 'users.suspend', body: z.object({ user_id: zId, suspended: z.boolean(), reason_code: reason.default('policy_violation'), note }) },
    async ({ ctx, body, ip }) => console_.setUserSuspended(ctx.userId, body.user_id, { ...body, reason_code: body.suspended ? body.reason_code : 'reinstated' }, ip)),

  // Marketing: confirms export rights (and asks for step-up) before the browser downloads the CSV.
  'marketing-export-check': route({ admin: 'marketing.export' }, () => ({ ok: true })),
  // Marketing: a support call asking us to stop texting or emailing someone.
  'marketing-opt-out': route({ admin: 'marketing.manage', body: z.object({ contact_id: zId, channels: z.array(consentChannel).min(1).max(3), reason: z.string().trim().min(3).max(300) }) },
    ({ ctx, body, ip }) => marketing.adminOptOut(ctx.userId, body.contact_id, body.channels, body.reason, ip)),
};

const miss = (what: string) => Response.json({ error: { code: 'not_found', message: notFound(what).message } }, { status: 404 });
export async function GET(request: Request, params: Record<string, string>) { return views[params.view]?.(request, params) ?? miss('Admin view'); }
export async function POST(request: Request, params: Record<string, string>) { return actions[params.view]?.(request, params) ?? miss('Admin action'); }
