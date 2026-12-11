// Admin & Compliance Operations Console (Module 7): step-up, team RBAC, farm compliance queue,
// worker screening + FCRA adjudication, gear/vehicle/ID verification, dispatch overrides, dispute
// workbench and the finance ledger. Every state change writes admin_audit_logs in the same transaction.
import { createHash } from 'node:crypto';
import {
  ADMIN_SUB_ROLES, BULK_APPROVE_CONFIDENCE, capabilitiesForDoc, FARM_CAPABILITIES, fcraNext, FCRA_WAITING_DAYS, isReason,
  RESUBMIT_TEMPLATES, RETAKE_TEMPLATES, SLA, slaWarnings, STEP_UP_TTL_MINUTES, type AdminSubRole, type Assessment, type FarmCapability, type FcraStage, type ReasonGroup,
} from '@/domain/admin';
import { consumeCode, verifyPassword, type AuthContext } from '../auth';
import { asService, geoJson, many, one, point, type Db } from '../db';
import { conflict, forbidden, HttpError, invalid, notFound } from '../errors';
import { audit } from '../http';
import * as checkr from '../providers/checkr';
import { adminAudit, listAdminAudit, verifyAdminAuditChain } from './admin-audit';
import * as money from './money';
import { notify } from './notify';
import { recomputeFarmOnboarding } from './onboarding';
import { cancelOrder } from './orders';
import * as safety from './safety';
import { agreementsIn, evaluateIn, evaluateWorkerTierStatus, tierSummaryIn } from './worker-gates';

const requireReason = (group: ReasonGroup, code: string | null | undefined) => {
  if (!code || !isReason(group, code)) throw invalid('Choose a reason code', { group });
  return code;
};

// ---------------------------------------------------------------------------
// Step-up authentication and the admin's own profile
// ---------------------------------------------------------------------------
export async function me(ctx: AuthContext) {
  return asService(async (c) => {
    const r = await one<{ sub_roles: string[]; step_up_at: Date | null; two_step_on: boolean }>(c,
      `select coalesce((select array_agg(sub_role order by sub_role) from admin_roles where user_id = $1), '{}') as sub_roles,
              (select step_up_at from sessions where id = $2) as step_up_at,
              coalesce((select totp_enabled_at is not null from users where id = $1), false) as two_step_on`, [ctx.userId, ctx.sessionId]);
    const until = r?.step_up_at ? new Date(new Date(r.step_up_at).getTime() + STEP_UP_TTL_MINUTES * 60_000) : null;
    return { user_id: ctx.userId, full_name: ctx.fullName, email: ctx.email, sub_roles: r?.sub_roles ?? [], step_up_until: until && until > new Date() ? until.toISOString() : null,
      // Every other admin endpoint refuses until this is on (authorizeAdmin), so the console checks it up front.
      two_step_on: !!r?.two_step_on };
  });
}

/** Re-authenticate this session for sensitive actions: the account password, or a one-time code sent to the admin's email. */
export async function stepUp(ctx: AuthContext, p: { password?: string; code?: string }, ip: string) {
  const ok = await asService(async (c) => {
    if (p.password) {
      const u = await one<{ password_hash: string | null }>(c, 'select password_hash from users where id = $1', [ctx.userId]);
      return verifyPassword(p.password, u?.password_hash ?? null);
    }
    if (p.code) return consumeCode(c, { email: ctx.email }, 'login', p.code);
    return false;
  });
  await asService(async (c) => {
    if (ok) await c.query('update sessions set step_up_at = now() where id = $1', [ctx.sessionId]);
    await adminAudit(c, { adminId: ctx.userId, action: ok ? 'admin.step_up' : 'admin.step_up_failed', targetType: 'session', targetId: ctx.sessionId, ip });
  });
  if (!ok) throw new HttpError(401, p.password ? 'That password is not right' : 'That code is not right or has expired', 'step_up_failed');
  return { step_up_until: new Date(Date.now() + STEP_UP_TTL_MINUTES * 60_000).toISOString() };
}

export async function team() {
  return asService((c) => many(c,
    `select u.id, u.email, u.full_name, u.is_suspended,
            coalesce((select array_agg(sub_role order by sub_role) from admin_roles a where a.user_id = u.id), '{}') as sub_roles
       from users u join user_roles r on r.user_id = u.id and r.role = 'admin' order by u.full_name`));
}

export async function setSubRole(adminId: string, p: { email: string; sub_role: AdminSubRole; grant: boolean; note?: string | null }, ip: string) {
  return asService(async (c) => {
    const u = await one<{ id: string }>(c, 'select id from users where lower(email) = lower($1)', [p.email]);
    if (!u) throw notFound('User');
    const before = await many<{ sub_role: string }>(c, 'select sub_role from admin_roles where user_id = $1 order by sub_role', [u.id]);
    if (p.grant) {
      await c.query("insert into user_roles (user_id, role) values ($1, 'admin') on conflict do nothing", [u.id]);
      await c.query('insert into admin_roles (user_id, sub_role, granted_by) values ($1, $2, $3) on conflict do nothing', [u.id, p.sub_role, adminId]);
    } else {
      if (p.sub_role === 'super_admin') {
        const n = await one<{ n: number }>(c, "select count(*)::int n from admin_roles where sub_role = 'super_admin' and user_id <> $1", [u.id]);
        if (!n?.n) throw conflict('Keep at least one super admin');
      }
      await c.query('delete from admin_roles where user_id = $1 and sub_role = $2', [u.id, p.sub_role]);
      const left = await one<{ n: number }>(c, 'select count(*)::int n from admin_roles where user_id = $1', [u.id]);
      if (!left?.n) {
        await c.query("delete from user_roles where user_id = $1 and role = 'admin'", [u.id]);
        await c.query('update sessions set step_up_at = null where user_id = $1', [u.id]);
      }
    }
    const after = await many<{ sub_role: string }>(c, 'select sub_role from admin_roles where user_id = $1 order by sub_role', [u.id]);
    await adminAudit(c, { adminId, action: p.grant ? 'team.grant' : 'team.revoke', targetType: 'user', targetId: u.id, note: p.note,
      prev: before.map((r) => r.sub_role), next: after.map((r) => r.sub_role), ip });
    return { user_id: u.id, sub_roles: after.map((r) => r.sub_role) };
  }, adminId);
}

// ---------------------------------------------------------------------------
// 1. Farm compliance & onboarding queue
// ---------------------------------------------------------------------------
export type FarmFilter = 'pending_review' | 'meat_pending' | 'expiring' | 'active' | 'suspended';
const FARM_FILTER_SQL: Record<FarmFilter, string> = {
  pending_review: `f.onboarding_status in ('pending_docs', 'under_review') and f.suspended_at is null`,
  meat_pending: `f.suspended_at is null and (exists (select 1 from farm_compliance_docs d where d.farm_id = f.id and d.status = 'pending' and d.doc_type in ('usda_grant_of_inspection', 'state_meat_inspection'))
                   or (exists (select 1 from inventory_items i where i.farm_id = f.id and i.category = 'meat' and i.archived_at is null) and not app.farm_meat_verified(f.id)))`,
  expiring: `exists (select 1 from farm_compliance_docs d where d.farm_id = f.id and d.status = 'approved' and d.expires_at between current_date and current_date + 30)`,
  active: `f.onboarding_status = 'approved' and f.suspended_at is null`,
  suspended: `(f.suspended_at is not null or f.onboarding_status = 'rejected')`,
};

export async function farmQueue(filter: FarmFilter) {
  return asService(async (c) => {
    const counts = await one<Record<FarmFilter, number>>(c,
      `select ${Object.entries(FARM_FILTER_SQL).map(([k, w]) => `count(*) filter (where ${w})::int as ${k}`).join(', ')} from farms f`);
    const farms = await many(c,
      `select f.id, f.name, f.address, f.onboarding_status, f.onboarding_note, f.usda_inspection_number, f.inspection_verified_at,
              f.fsma_compliant, f.wps_attested, f.can_sell_produce, f.can_sell_meat, f.can_post_labor_shifts, f.suspended_at, f.suspension_reason,
              app.farm_meat_verified(f.id) as meat_verified, f.payout_commission_rate::float8 as commission_rate, u.full_name as owner_name, u.email as owner_email,
              (select count(*)::int from farm_compliance_docs d where d.farm_id = f.id and d.status = 'pending') as pending_docs,
              (select min(d.expires_at) from farm_compliance_docs d where d.farm_id = f.id and d.status = 'approved' and d.expires_at >= current_date) as next_expiry,
              f.created_at
         from farms f join users u on u.id = f.owner_id
        where ${FARM_FILTER_SQL[filter]} order by f.created_at limit 200`);
    return { counts, farms };
  });
}

export async function farmDetail(farmId: string) {
  return asService(async (c) => {
    const farm = await one(c,
      `select f.*, ${geoJson('f.location')} as location, app.farm_meat_verified(f.id) as meat_verified, f.payout_commission_rate::float8 as commission_rate,
              u.full_name as owner_name, u.email as owner_email, u.phone as owner_phone, u.w9_status
         from farms f join users u on u.id = f.owner_id where f.id = $1`, [farmId]);
    if (!farm) throw notFound('Farm');
    const docs = await many(c,
      `select d.*, up.mime_type, rv.full_name as reviewer_name, (d.expires_at - current_date) as days_left
         from farm_compliance_docs d left join uploads up on up.id = d.upload_id left join users rv on rv.id = d.reviewer_id
        where d.farm_id = $1 order by d.created_at desc`, [farmId]);
    const items = await one(c, `select count(*) filter (where category = 'meat')::int as meat, count(*) filter (where category <> 'meat')::int as other
                                  from inventory_items where farm_id = $1 and archived_at is null`, [farmId]);
    const history = await listAdminAudit(c, { target_type: 'farm', target_id: farmId, limit: 50 });
    return { farm, docs, items, history };
  });
}

const farmCaps = (c: Db, farmId: string) => one<Record<FarmCapability, boolean> & { owner_id: string; name: string; suspended_at: string | null; onboarding_status: string }>(c,
  'select can_sell_produce, can_sell_meat, can_post_labor_shifts, owner_id, name, suspended_at, onboarding_status from farms where id = $1 for update', [farmId]);

/** Turn a capability back on only if the compliance watchdog (not a person) switched it off. */
async function restoreAutoRevoked(c: Db, farmId: string, caps: FarmCapability[], adminId: string, ip: string) {
  const restored: FarmCapability[] = [];
  for (const cap of caps) {
    const last = await one<{ admin_id: string | null; reason_code: string | null; new_state: Record<string, boolean> | null }>(c,
      `select admin_id, reason_code, new_state from admin_audit_logs
        where target_type = 'farm' and target_id = $1 and new_state ? $2 order by id desc limit 1`, [farmId, cap]);
    if (last && last.admin_id === null && last.reason_code === 'document_expired' && last.new_state?.[cap] === false) restored.push(cap);
  }
  if (!restored.length) return restored;
  const before = await farmCaps(c, farmId);
  await c.query(`update farms set ${restored.map((k) => `${k} = true`).join(', ')}, updated_at = now() where id = $1`, [farmId]);
  await adminAudit(c, { adminId, action: 'farm.capabilities_restored', targetType: 'farm', targetId: farmId, reasonCode: 'document_renewed',
    prev: Object.fromEntries(restored.map((k) => [k, before![k]])), next: Object.fromEntries(restored.map((k) => [k, true])), ip });
  return restored;
}

export interface DocReview {
  decision: 'approve' | 'reject' | 'resubmit';
  reason_code?: string | null;
  note?: string | null;
  inspection_number?: string | null;
  expires_at?: string | null;
}

export async function reviewFarmDoc(adminId: string, docId: string, r: DocReview, ip: string) {
  return asService(async (c) => {
    const d = await one<{ id: string; farm_id: string; doc_type: string; inspection_number: string | null; expires_at: string | null; status: string; resubmission_requested: boolean }>(c,
      'select * from farm_compliance_docs where id = $1 for update', [docId]);
    if (!d) throw notFound('Document');
    if (d.status !== 'pending') throw conflict('Already reviewed');
    const isMeat = ['usda_grant_of_inspection', 'state_meat_inspection'].includes(d.doc_type);
    const inspection = r.inspection_number?.trim() || d.inspection_number;
    const expires = r.expires_at ?? d.expires_at;
    let reason: string | null = null;
    let note = r.note?.trim() || null;
    if (r.decision === 'approve') {
      if (isMeat && !inspection) throw invalid('Verify the establishment / inspection number before approving');
      if (d.doc_type === 'liability_insurance' && !expires) throw invalid('Verify the policy expiry date before approving');
      if (expires && Date.parse(`${String(expires).slice(0, 10)}T23:59:59Z`) < Date.now()) throw invalid('That document has already expired');
    } else if (r.decision === 'reject') {
      reason = requireReason('farm_doc_reject', r.reason_code);
    } else {
      reason = requireReason('farm_doc_resubmit', r.reason_code);
      note = [RESUBMIT_TEMPLATES[reason], note].filter(Boolean).join(' ');
    }
    await c.query(`update farm_compliance_docs set status = $2, reviewer_id = $3, reviewed_at = now(), review_notes = $4, reason_code = $5,
                     resubmission_requested = $6, inspection_number = $7, expires_at = $8 where id = $1`,
      [docId, r.decision === 'approve' ? 'approved' : 'rejected', adminId, note, reason, r.decision === 'resubmit', inspection, expires]);
    if (r.decision === 'approve') {
      if (isMeat) await c.query('update farms set usda_inspection_number = $2, inspection_verified_at = now(), updated_at = now() where id = $1', [d.farm_id, inspection]);
      if (d.doc_type === 'cold_storage') await c.query('update farms set cold_storage_attested_at = coalesce(cold_storage_attested_at, now()) where id = $1', [d.farm_id]);
      if (d.doc_type === 'fsma_attestation') await c.query('update farms set fsma_attested_at = coalesce(fsma_attested_at, now()) where id = $1', [d.farm_id]);
      if (d.doc_type === 'wps_attestation') await c.query('update farms set wps_attested_at = coalesce(wps_attested_at, now()) where id = $1', [d.farm_id]);
      await restoreAutoRevoked(c, d.farm_id, capabilitiesForDoc(d.doc_type), adminId, ip);
    }
    const f = await one<{ owner_id: string }>(c, 'select owner_id from farms where id = $1', [d.farm_id]);
    const label = d.doc_type.replace(/_/g, ' ');
    const title = r.decision === 'approve' ? 'Document approved' : r.decision === 'resubmit' ? 'Please resubmit a document' : 'Document rejected';
    await notify(c, f!.owner_id, 'compliance', title, `${label}${note ? `: ${note}` : ''}`, { farm_id: d.farm_id, doc_id: docId });
    await audit(c, adminId, `compliance.${r.decision}`, 'farm_compliance_doc', docId, { notes: note, reason_code: reason }, ip);
    await adminAudit(c, { adminId, action: `farm_doc.${r.decision}`, targetType: 'farm_compliance_doc', targetId: docId, reasonCode: reason, note,
      prev: { status: d.status, inspection_number: d.inspection_number, expires_at: d.expires_at },
      next: { status: r.decision === 'approve' ? 'approved' : 'rejected', resubmission_requested: r.decision === 'resubmit', inspection_number: inspection, expires_at: expires, farm_id: d.farm_id }, ip });
    return { onboarding_status: await recomputeFarmOnboarding(c, d.farm_id) };
  }, adminId);
}

export async function setFarmCapabilities(adminId: string, farmId: string, p: Partial<Record<FarmCapability, boolean>> & { reason_code: string; note?: string | null }, ip: string) {
  const reason = requireReason('farm_capability', p.reason_code);
  return asService(async (c) => {
    const before = await farmCaps(c, farmId);
    if (!before) throw notFound('Farm');
    const changes = FARM_CAPABILITIES.filter((k) => typeof p[k] === 'boolean' && p[k] !== before[k]);
    if (!changes.length) return { changed: [] };
    await c.query(`update farms set ${changes.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() where id = $1`, [farmId, ...changes.map((k) => p[k])]);
    const unpublished = await unpublishForCapabilities(c, farmId, changes.filter((k) => p[k] === false));
    await adminAudit(c, { adminId, action: 'farm.capabilities', targetType: 'farm', targetId: farmId, reasonCode: reason, note: p.note,
      prev: Object.fromEntries(changes.map((k) => [k, before[k]])), next: Object.fromEntries(changes.map((k) => [k, p[k]])), ip });
    const on = changes.filter((k) => p[k]).map((k) => k.replace('can_', '').replace(/_/g, ' '));
    const off = changes.filter((k) => !p[k]).map((k) => k.replace('can_', '').replace(/_/g, ' '));
    await notify(c, before.owner_id, 'compliance', 'Farm permissions updated',
      [on.length ? `Enabled: ${on.join(', ')}.` : '', off.length ? `Paused: ${off.join(', ')}.` : '', p.note ?? ''].filter(Boolean).join(' '), { farm_id: farmId });
    return { changed: changes, unpublished };
  }, adminId);
}

/** Take down listings a revoked capability no longer covers (the farmer re-publishes once restored). */
export async function unpublishForCapabilities(c: Db, farmId: string, revoked: FarmCapability[]) {
  let n = 0;
  if (revoked.includes('can_sell_meat')) n += (await c.query("update inventory_items set is_available = false where farm_id = $1 and category = 'meat' and is_available", [farmId])).rowCount ?? 0;
  if (revoked.includes('can_sell_produce')) n += (await c.query("update inventory_items set is_available = false where farm_id = $1 and category <> 'meat' and is_available", [farmId])).rowCount ?? 0;
  if (revoked.includes('can_post_labor_shifts')) {
    n += (await c.query("update farm_shifts set status = 'cancelled', updated_at = now() where farm_id = $1 and status = 'open' and worker_id is null", [farmId])).rowCount ?? 0;
  }
  return n;
}

export async function suspendFarm(adminId: string, farmId: string, p: { suspend: boolean; reason_code: string; note?: string | null }, ip: string) {
  const reason = requireReason('farm_suspend', p.reason_code);
  return asService(async (c) => {
    const f = await farmCaps(c, farmId);
    if (!f) throw notFound('Farm');
    if (!!f.suspended_at === p.suspend) throw conflict(p.suspend ? 'Farm is already suspended' : 'Farm is not suspended');
    await c.query('update farms set suspended_at = $2, suspension_reason = $3, updated_at = now() where id = $1',
      [farmId, p.suspend ? new Date() : null, p.suspend ? `${reason}${p.note ? `: ${p.note}` : ''}` : null]);
    await adminAudit(c, { adminId, action: p.suspend ? 'farm.suspend' : 'farm.reinstate', targetType: 'farm', targetId: farmId, reasonCode: reason, note: p.note,
      prev: { suspended_at: f.suspended_at }, next: { suspended: p.suspend }, ip });
    await notify(c, f.owner_id, 'compliance', p.suspend ? 'Farm suspended' : 'Farm reinstated',
      p.suspend ? `${f.name} is hidden from customers while HarvestRun reviews it. ${p.note ?? ''}`.trim() : `${f.name} is visible to customers again.`, { farm_id: farmId });
    return { suspended: p.suspend };
  }, adminId);
}

/** Outright reject or reopen a farm application (kept from the first console, now audited). */
export async function reviewFarmApplication(adminId: string, farmId: string, decision: 'reject' | 'reopen', note: string | null, ip: string) {
  return asService(async (c) => {
    const f = await one<{ owner_id: string; onboarding_status: string }>(c, 'select owner_id, onboarding_status from farms where id = $1 for update', [farmId]);
    if (!f) throw notFound('Farm');
    if (decision === 'reject') {
      await c.query("update farms set onboarding_status = 'rejected', onboarding_note = $2, updated_at = now() where id = $1", [farmId, note]);
      await notify(c, f.owner_id, 'compliance', 'Farm application declined', note ?? 'Contact HarvestRun support for details.', { farm_id: farmId });
    } else {
      await c.query("update farms set onboarding_status = 'pending_docs', onboarding_note = $2, updated_at = now() where id = $1", [farmId, note]);
    }
    await audit(c, adminId, `farm.${decision}`, 'farm', farmId, { note }, ip);
    const next = decision === 'reject' ? 'rejected' : await recomputeFarmOnboarding(c, farmId);
    await adminAudit(c, { adminId, action: `farm.${decision}`, targetType: 'farm', targetId: farmId, note, prev: { onboarding_status: f.onboarding_status }, next: { onboarding_status: next }, ip });
    return { onboarding_status: next };
  }, adminId);
}

// ---------------------------------------------------------------------------
// 2a. Background checks & FCRA adjudication
// ---------------------------------------------------------------------------
export const BG_STATUSES = ['invitation_sent', 'pending', 'clear', 'consider', 'suspended'] as const;

export async function workerScreening(status?: string) {
  return asService(async (c) => ({
    counts: await one(c, `select ${BG_STATUSES.map((s) => `count(*) filter (where bg_check_status = '${s}')::int as ${s}`).join(', ')} from worker_profiles`),
    workers: await many(c,
      `select w.user_id, u.full_name, u.email, w.vehicle_type, w.bg_check_status, w.checkr_report_id, w.checkr_result, w.checkr_adjudication,
              w.background_updated_at, w.fcra_stage, w.fcra_pre_adverse_at, w.fcra_post_notice_at, w.fcra_adverse_at, w.is_online, w.strike_count,
              w.tier1_identity_verified, w.tier2_active_worker, w.tier3_trusted_worker
         from worker_profiles w join users u on u.id = w.user_id
        where ($1::text is null or w.bg_check_status = $1) order by w.background_updated_at desc nulls last, u.full_name limit 200`, [status ?? null]),
  }));
}

export async function workerDetail(workerId: string) {
  const data = await asService(async (c) => {
    const worker = await one<Record<string, unknown> & { checkr_report_id: string | null }>(c,
      `select w.*, u.full_name, u.email, u.phone, u.w9_status, u.is_suspended, u.suspended_at, u.suspension_reason, u.state_code,
              u.date_of_birth is not null as has_date_of_birth,
              (w.insurance_expires_at - current_date) as insurance_days_left, (w.license_expires_at - current_date) as license_days_left
         from worker_profiles w join users u on u.id = w.user_id where w.user_id = $1`, [workerId]);
    if (!worker) throw notFound('Worker');
    const history = await listAdminAudit(c, { target_type: 'worker', target_id: workerId, limit: 50 });
    // 3-tier status and which agreement versions this worker accepted (with timestamps) for the review screen.
    const tiers = await tierSummaryIn(c, workerId);
    const agreements = await agreementsIn(c, workerId, 'gig_worker');
    return { worker, history, tiers, agreements };
  });
  // Report summary straight from Checkr when it is configured (staging in development). Seeded ids are placeholders.
  let report: checkr.Report | null = null;
  let report_error: string | null = null;
  const reportId = data.worker.checkr_report_id;
  if (reportId && checkr.configured() && !reportId.startsWith('seed_')) {
    try { report = await checkr.getReport(reportId); } catch (e) { report_error = (e as Error).message; }
  }
  return { ...data, report, report_error, checkr_mode: checkr.configured() ? 'checkr' : 'unconfigured' };
}

export type FcraAction = 'assess' | 'pre_adverse' | 'final_adverse' | 'clear' | 'cancel';

export async function fcraAction(adminId: string, workerId: string, p: { action: FcraAction; assessment?: Assessment; reason_code: string; note?: string | null }, ip: string) {
  const reason = requireReason('fcra', p.reason_code);
  const w = await asService((c) => one<{ fcra_stage: FcraStage; background_status: string; checkr_report_id: string | null; fcra_adverse_action_id: string | null; fcra_pre_adverse_at: Date | null; fcra_assessment: Assessment | null }>(c,
    'select fcra_stage, background_status, checkr_report_id, fcra_adverse_action_id, fcra_pre_adverse_at, fcra_assessment from worker_profiles where user_id = $1', [workerId]));
  if (!w) throw notFound('Worker');
  if (w.background_status !== 'consider' || !w.checkr_report_id) throw conflict('FCRA adjudication applies to a Checkr report marked "consider"');
  const stage = w.fcra_stage === 'none' && p.action !== 'assess' && w.fcra_assessment ? 'assessment' : w.fcra_stage;
  const blocked = fcraNext(stage, p.action, { preAdverseAt: w.fcra_pre_adverse_at });
  if (blocked) throw conflict(blocked);
  if (p.action === 'assess' && !p.assessment) throw invalid('Record the nature and gravity, the time elapsed and the job relevance');

  // Checkr calls happen before the database write; if the write then fails, the action is re-runnable.
  let adverse: checkr.AdverseAction | null = null;
  const postNoticeAt = new Date(Date.now() + FCRA_WAITING_DAYS * 86_400_000);
  if (p.action === 'pre_adverse') {
    const items = await checkr.listAdverseItems(w.checkr_report_id);
    if (!items.length) throw conflict('Checkr lists no adverse items on this report; clear the candidate or review the report in Checkr');
    adverse = await checkr.createAdverseAction(w.checkr_report_id, items.map((i) => i.id), postNoticeAt);
  }
  if (p.action === 'final_adverse' && w.fcra_adverse_action_id) adverse = await checkr.getAdverseAction(w.fcra_adverse_action_id);
  if ((p.action === 'clear' || p.action === 'cancel') && w.fcra_adverse_action_id && stage === 'pre_adverse_sent') {
    adverse = await checkr.cancelAdverseAction(w.fcra_adverse_action_id);
  }

  return asService(async (c) => {
    const prev = { fcra_stage: stage, background_status: w.background_status };
    let next: Record<string, unknown>;
    let title: string;
    let body: string;
    switch (p.action) {
      case 'assess':
        await c.query("update worker_profiles set fcra_assessment = $2, fcra_stage = case when fcra_stage = 'none' then 'assessment' else fcra_stage end where user_id = $1",
          [workerId, JSON.stringify({ ...p.assessment, recorded_by: adminId, recorded_at: new Date().toISOString() })]);
        next = { fcra_stage: stage === 'none' ? 'assessment' : stage, assessment: p.assessment };
        title = ''; body = '';
        break;
      case 'pre_adverse':
        await c.query(`update worker_profiles set fcra_stage = 'pre_adverse_sent', fcra_adverse_action_id = $2, fcra_pre_adverse_at = now(), fcra_post_notice_at = $3,
                         checkr_adjudication = 'pre_adverse_action', is_online = false where user_id = $1`, [workerId, adverse!.id, adverse!.post_notice_scheduled_at ?? postNoticeAt]);
        next = { fcra_stage: 'pre_adverse_sent', adverse_action_id: adverse!.id, post_notice_scheduled_at: adverse!.post_notice_scheduled_at ?? postNoticeAt.toISOString() };
        title = 'Background check: pre-adverse action notice';
        body = `Checkr has emailed you a copy of your report and a summary of your rights. You have ${FCRA_WAITING_DAYS} days to respond or dispute anything inaccurate with Checkr before a final decision.`;
        break;
      case 'final_adverse':
        await c.query(`update worker_profiles set fcra_stage = 'adverse_sent', fcra_adverse_at = now(), checkr_adjudication = 'post_adverse_action', is_online = false where user_id = $1`, [workerId]);
        next = { fcra_stage: 'adverse_sent', checkr_status: adverse?.status ?? null };
        title = 'Background check decision';
        body = 'After reviewing your report and any response, HarvestRun cannot engage you at this time. Checkr will send the final adverse action notice with your rights.';
        break;
      case 'clear':
        await c.query(`update worker_profiles set background_status = 'clear', checkr_adjudication = 'engaged', fcra_stage = 'cleared', background_updated_at = now() where user_id = $1`, [workerId]);
        next = { fcra_stage: 'cleared', background_status: 'clear' };
        title = 'Background check: cleared';
        body = 'You are all set to go online.';
        break;
      case 'cancel':
        await c.query(`update worker_profiles set fcra_stage = 'assessment', fcra_adverse_action_id = null, fcra_pre_adverse_at = null, fcra_post_notice_at = null, checkr_adjudication = null where user_id = $1`, [workerId]);
        next = { fcra_stage: 'assessment' };
        title = ''; body = '';
        break;
    }
    if (title) await notify(c, workerId, 'verification', title, body, {});
    await audit(c, adminId, `worker.fcra.${p.action}`, 'user', workerId, { reason_code: reason }, ip);
    await adminAudit(c, { adminId, action: `worker.fcra.${p.action}`, targetType: 'worker', targetId: workerId, reasonCode: reason, note: p.note, prev, next, ip });
    return next;
  }, adminId);
}

// ---------------------------------------------------------------------------
// 2b. Gear, vehicle & identity verification
// ---------------------------------------------------------------------------
export async function gearQueue() {
  return asService((c) => many(c,
    `select w.user_id, u.full_name, w.vehicle_type, w.vehicle_description, w.vin, w.vehicle_make, w.vehicle_model, w.vehicle_year, w.vehicle_body_class,
            w.vehicle_verified, w.vehicle_verify_note, w.license_last4,
            w.cooler_status, w.cooler_upload_id, w.cooler_verified_at,
            w.insurance_status, w.insurance_policy_number, w.insurance_expires_at, w.insurance_upload_id,
            w.license_status, w.license_expires_at, w.license_upload_id, w.driving_suspended_at, w.driving_suspended_reason,
            w.identity_status, w.identity_upload_id, w.identity_doc_type, w.equipment_status, w.equipment_experience,
            w.tier1_identity_verified, w.tier2_active_worker, w.tier3_trusted_worker,
            ai.verdict as ai_verdict, ai.source as ai_source, ai.confidence as ai_confidence, ai.detected_items as ai_tags, ai.warnings as ai_warnings, ai.approved as ai_approved
       from worker_profiles w join users u on u.id = w.user_id
       left join lateral (
         select l.output->>'verdict' as verdict, l.source, (l.output->'result'->>'confidence')::float8 as confidence,
                (l.output->'result'->>'approved')::boolean as approved,
                array(select jsonb_array_elements_text(coalesce(l.output->'result'->'detected_items', '[]'))) as detected_items,
                array(select jsonb_array_elements_text(coalesce(l.output->'result'->'warnings', '[]'))) as warnings
           from ai_decision_logs l
          where l.feature = 'equipment_inspection' and l.input_summary->>'upload_id' = w.cooler_upload_id::text
          order by l.created_at desc limit 1) ai on true
      where w.cooler_status = 'pending' or w.insurance_status = 'pending' or w.license_status = 'pending' or w.identity_status = 'pending' or w.equipment_status = 'pending'
      order by ai.confidence desc nulls last, u.full_name limit 200`));
}

/** Worker side: auto insurance card and driver's licence for the gear/ID queue. */
export async function submitDriverDocs(userId: string, d: { insurance_policy_number: string; insurance_expires_at: string; insurance_upload_id: string; license_expires_at: string; license_upload_id: string }) {
  for (const k of ['insurance_expires_at', 'license_expires_at'] as const) {
    if (Date.parse(`${d[k]}T23:59:59Z`) < Date.now()) throw invalid(k === 'insurance_expires_at' ? 'That insurance policy has already expired' : 'That driver\'s licence has already expired');
  }
  return asService(async (c) => {
    const ups = await many<{ id: string }>(c, "select id from uploads where id = any($1::uuid[]) and owner_id = $2 and kind in ('other', 'compliance_doc')", [[d.insurance_upload_id, d.license_upload_id], userId]);
    if (ups.length !== new Set([d.insurance_upload_id, d.license_upload_id]).size) throw forbidden('Upload the insurance card and licence photos from this account first');
    const r = await c.query(`update worker_profiles set insurance_policy_number = $2, insurance_expires_at = $3, insurance_upload_id = $4, insurance_status = 'pending',
                               license_expires_at = $5, license_upload_id = $6, license_status = 'pending' where user_id = $1`,
      [userId, d.insurance_policy_number.trim(), d.insurance_expires_at, d.insurance_upload_id, d.license_expires_at, d.license_upload_id]);
    if (!r.rowCount) throw invalid('Add your vehicle details first');
    await audit(c, userId, 'worker.driver_docs_submitted', 'user', userId, {}, undefined);
    return { insurance_status: 'pending', license_status: 'pending' };
  });
}

type GearItem = 'cooler' | 'insurance' | 'license' | 'identity' | 'equipment';

async function refreshDrivingLock(c: Db, workerId: string, adminId: string | null, ip?: string) {
  const w = await one<{ insurance_expires_at: string | null; license_expires_at: string | null; insurance_status: string; license_status: string; driving_suspended_at: string | null }>(c,
    `select insurance_expires_at::text, license_expires_at::text, insurance_status, license_status, driving_suspended_at from worker_profiles where user_id = $1`, [workerId]);
  if (!w?.driving_suspended_at) return false;
  const valid = (s: string, e: string | null) => s === 'approved' && (!e || e >= new Date().toISOString().slice(0, 10));
  if (valid(w.insurance_status, w.insurance_expires_at) && valid(w.license_status, w.license_expires_at)) {
    await c.query('update worker_profiles set driving_suspended_at = null, driving_suspended_reason = null where user_id = $1', [workerId]);
    await adminAudit(c, { adminId, action: 'worker.driving_restored', targetType: 'worker', targetId: workerId, reasonCode: 'document_renewed',
      prev: { driving_suspended_at: w.driving_suspended_at }, next: { driving_suspended_at: null }, ip });
    await notify(c, workerId, 'verification', 'Driving gigs unlocked', 'Your renewed documents were approved. You can claim deliveries again.', {});
    return true;
  }
  return false;
}

export async function reviewGear(adminId: string, workerId: string, p: { item: GearItem; decision: 'approve' | 'reject'; reason_code?: string | null; note?: string | null }, ip: string) {
  return asService(async (c) => {
    const w = await one<{ cooler_status: string; insurance_status: string; license_status: string; identity_status: string; equipment_status: string;
      insurance_expires_at: string | null; license_expires_at: string | null; license_upload_id: string | null }>(c,
      `select cooler_status, insurance_status, license_status, identity_status, equipment_status, insurance_expires_at::text, license_expires_at::text, license_upload_id
         from worker_profiles where user_id = $1 for update`, [workerId]);
    if (!w) throw notFound('Worker');
    const col = `${p.item}_status` as const;
    if (w[col] !== 'pending') throw conflict('Nothing pending to review');
    const reason = p.decision === 'reject' ? requireReason('gear_reject', p.reason_code) : null;
    const approve = p.decision === 'approve';
    if (approve && (p.item === 'insurance' || p.item === 'license')) {
      const exp = p.item === 'insurance' ? w.insurance_expires_at : w.license_expires_at;
      if (!exp || exp < new Date().toISOString().slice(0, 10)) throw invalid('The expiry date on file has passed; reject and ask for the current document');
    }
    if (p.item === 'cooler') {
      await c.query('update worker_profiles set cooler_status = $2, has_insulated_cooler = $3, cooler_verified_at = case when $3 then now() else null end where user_id = $1',
        [workerId, approve ? 'approved' : 'rejected', approve]);
    } else if (p.item === 'equipment') {
      await c.query('update worker_profiles set equipment_status = $2, equipment_operator_approved = $3 where user_id = $1', [workerId, approve ? 'approved' : 'rejected', approve]);
    } else {
      await c.query(`update worker_profiles set ${col} = $2 where user_id = $1`, [workerId, approve ? 'approved' : 'rejected']);
    }
    // An approved driver's licence is also the Tier 1 government ID (it stays verified identity after the licence expires).
    if (approve && p.item === 'license' && w.identity_status !== 'approved') {
      await c.query("update worker_profiles set identity_status = 'approved', identity_doc_type = 'drivers_license', identity_upload_id = coalesce(identity_upload_id, license_upload_id) where user_id = $1", [workerId]);
    }
    const instructions = reason ? [RETAKE_TEMPLATES[reason], p.note].filter(Boolean).join(' ') : null;
    const label = { cooler: 'Cooler verification', insurance: 'Auto insurance', license: 'Driver\'s licence', identity: 'Government ID', equipment: 'Equipment operator' }[p.item];
    await notify(c, workerId, 'verification', `${label}: ${approve ? 'approved' : 'retake needed'}`, approve ? 'Thanks, this is verified.' : instructions ?? 'Upload a new photo.', {});
    await audit(c, adminId, `worker.${p.item}.${p.decision}`, 'user', workerId, { reason_code: reason }, ip);
    await adminAudit(c, { adminId, action: `worker.gear.${p.item}.${p.decision}`, targetType: 'worker', targetId: workerId, reasonCode: reason, note: instructions ?? p.note,
      prev: { [col]: w[col] }, next: { [col]: approve ? 'approved' : 'rejected' }, ip });
    if (approve) await refreshDrivingLock(c, workerId, adminId, ip);
    await evaluateIn(c, workerId);
    return { [col]: approve ? 'approved' : 'rejected' };
  }, adminId);
}

/** Approve every pending cooler whose Gemma check approved it with confidence >= 0.90. */
export async function bulkApproveCoolers(adminId: string, ip: string, minConfidence = BULK_APPROVE_CONFIDENCE) {
  if (minConfidence < BULK_APPROVE_CONFIDENCE) throw invalid(`Bulk approval needs a confidence of at least ${BULK_APPROVE_CONFIDENCE}`);
  const queue = await gearQueue();
  const eligible = queue.filter((w) => w.cooler_status === 'pending' && w.ai_approved === true && typeof w.ai_confidence === 'number' && (w.ai_confidence as number) >= minConfidence);
  return asService(async (c) => {
    const approved: string[] = [];
    for (const w of eligible) {
      const r = await c.query(`update worker_profiles set cooler_status = 'approved', has_insulated_cooler = true, cooler_verified_at = now()
                                where user_id = $1 and cooler_status = 'pending'`, [w.user_id]);
      if (!r.rowCount) continue;
      approved.push(w.user_id as string);
      await notify(c, w.user_id as string, 'verification', 'Cooler verification: approved', 'Thanks, this is verified.', {});
      await adminAudit(c, { adminId, action: 'worker.gear.cooler.bulk_approve', targetType: 'worker', targetId: w.user_id as string, reasonCode: 'ai_high_confidence',
        prev: { cooler_status: 'pending' }, next: { cooler_status: 'approved', ai_confidence: w.ai_confidence, ai_source: w.ai_source }, ip });
    }
    return { approved: approved.length, worker_ids: approved, min_confidence: minConfidence };
  }, adminId);
}

/** Kept from the first console: farm-labor readiness and the legacy cooler/background buttons, now audited. */
export async function reviewWorkerLegacy(adminId: string, workerId: string, field: 'cooler' | 'labor' | 'background', decision: string, ip: string) {
  if (field === 'cooler') return reviewGear(adminId, workerId, { item: 'cooler', decision: decision === 'approved' ? 'approve' : 'reject', reason_code: decision === 'approved' ? null : 'photo_unclear' }, ip);
  if (field === 'background') {
    if (decision === 'clear') return fcraAction(adminId, workerId, { action: 'clear', reason_code: 'individualized_assessment_clear' }, ip);
    if (decision !== 'consider') throw invalid('Use clear or consider');
    return { ok: true };
  }
  if (!['approved', 'rejected'].includes(decision)) throw invalid('Approve or reject');
  return asService(async (c) => {
    const w = await one<{ labor_status: string }>(c, 'select labor_status from worker_profiles where user_id = $1 for update', [workerId]);
    if (!w) throw notFound('Worker');
    await c.query('update worker_profiles set labor_status = $2, farm_labor_approved = $3 where user_id = $1', [workerId, decision, decision === 'approved']);
    await notify(c, workerId, 'verification', `Farm Labor: ${decision}`, decision === 'approved' ? 'You are all set.' : 'Contact support for details.', {});
    await audit(c, adminId, `worker.labor.${decision}`, 'user', workerId, {}, ip);
    await adminAudit(c, { adminId, action: `worker.labor.${decision}`, targetType: 'worker', targetId: workerId, prev: { labor_status: w.labor_status }, next: { labor_status: decision }, ip });
    await evaluateIn(c, workerId);
    return { ok: true };
  }, adminId);
}

// ---------------------------------------------------------------------------
// 4. Live dispatch command center
// ---------------------------------------------------------------------------
export async function dispatchBoard() {
  const data = await asService(async (c) => ({
    orders: await many<Record<string, unknown> & { mode: string; status: string; prep_alerted_at: string | null; driver_id: string | null; location_updated_at: string | null }>(c,
      `select o.id, o.order_number, o.status, o.mode, o.created_at, o.claim_expires_at, o.eta_minutes, o.prep_alerted_at, o.redispatch_count, o.dispatch_priority,
              o.requires_cold_chain, o.batch_route_id, o.driver_id, f.name as farm_name, ${geoJson('f.location')} as farm_location,
              cu.full_name as customer_name, dr.full_name as driver_name, w.location_updated_at,
              case when w.current_location is null then null else ${geoJson('w.current_location')} end as driver_location
         from orders o join farms f on f.id = o.farm_id join users cu on cu.id = o.customer_id
         left join users dr on dr.id = o.driver_id left join worker_profiles w on w.user_id = o.driver_id
        where o.status in ('pending', 'preparing', 'ready_for_pickup', 'in_transit')
        order by o.dispatch_priority desc, o.created_at limit 300`),
    shifts: await many<Record<string, unknown> & { status: string; start_time: Date; worker_id: string | null }>(c,
      `select s.id, s.title, s.status, s.task_type, s.start_time, s.end_time, s.worker_id, f.name as farm_name, ${geoJson('f.location')} as farm_location,
              u.full_name as worker_name, t.clock_in_at, t.clock_in_distance_m, t.geofence_override_reason
         from farm_shifts s join farms f on f.id = s.farm_id left join users u on u.id = s.worker_id left join shift_timecards t on t.shift_id = s.id
        where s.status in ('open', 'claimed', 'in_progress') and s.end_time > now() - interval '2 hours'
        order by s.start_time limit 300`),
    drivers: await many(c,
      `select w.user_id, u.full_name, w.vehicle_type, w.has_insulated_cooler, w.location_updated_at, ${geoJson('w.current_location')} as location,
              w.driving_suspended_at is not null as driving_suspended
         from worker_profiles w join users u on u.id = w.user_id where w.is_online and w.current_location is not null limit 300`),
    incidents: await many(c,
      `select i.id, i.kind, i.severity, i.response_due_at, i.status, i.order_id, i.shift_id, i.farm_address, i.notes, i.created_at, i.acknowledged_at,
              i.litigation_hold, i.subject_user_id, i.subject_suspended, su.full_name as subject_name, u.full_name as reporter_name, u.phone as reporter_phone,
              case when i.location is null then null else ${geoJson('i.location')} end as location
         from safety_incidents i join users u on u.id = i.reporter_id left join users su on su.id = i.subject_user_id
        where i.status <> 'resolved' order by i.severity, i.response_due_at, i.created_at desc`),
  }));
  const now = Date.now();
  const orders = data.orders.map((o) => ({ ...o, sla: slaWarnings(o, now) }));
  const shifts = data.shifts.map((s) => ({
    ...s,
    sla: s.status === 'open' && !s.worker_id && new Date(s.start_time).getTime() - now <= SLA.urgentShiftHours * 3600_000 ? ['unclaimed_urgent'] : [],
  }));
  const summary = {
    express: orders.filter((o) => o.mode === 'express_delivery').length,
    batch: orders.filter((o) => o.mode === 'scheduled_batch').length,
    hybrid: orders.filter((o) => o.mode === 'hybrid_pick_deliver').length,
    shifts_live: shifts.length,
    warnings: orders.filter((o) => o.sla.length).length + shifts.filter((s) => s.sla.length).length,
    sos_open: data.incidents.filter((i) => i.status === 'open').length,
  };
  return { ...data, orders, shifts, summary };
}

export interface Override { reason_code: string; note?: string | null }

export async function forceAssignOrder(adminId: string, orderId: string, workerId: string, p: Override, ip: string) {
  const reason = requireReason('dispatch_override', p.reason_code);
  return asService(async (c) => {
    const o = await one<{ status: string; driver_id: string | null; order_number: number }>(c, 'select status, driver_id, order_number from orders where id = $1 for update', [orderId]);
    if (!o) throw notFound('Order');
    if (!['pending', 'preparing', 'ready_for_pickup'].includes(o.status)) throw conflict('Only orders not yet picked up can be reassigned');
    // The orders trigger re-checks eligibility (background, cooler, vehicle, driving lockout) for the new driver.
    await c.query(`update orders set driver_id = $2, assigned_at = now(), claim_expires_at = now() + interval '10 minutes', claim_acknowledged_at = null,
                     batch_route_id = null where id = $1`, [orderId, workerId]);
    await c.query("insert into order_events (order_id, type, actor_id, data) values ($1, 'admin_force_assigned', $2, $3)", [orderId, adminId, JSON.stringify({ previous_driver: o.driver_id, driver: workerId, reason })]);
    await notify(c, workerId, 'order_claimed', 'Delivery assigned to you', `Order #${o.order_number} was assigned by HarvestRun dispatch. Start moving within 10 minutes.`, { order_id: orderId });
    if (o.driver_id && o.driver_id !== workerId) await notify(c, o.driver_id, 'redispatch', 'Gig reassigned', `Order #${o.order_number} was reassigned by dispatch (no strike).`, { order_id: orderId });
    await adminAudit(c, { adminId, action: 'dispatch.order_force_assign', targetType: 'order', targetId: orderId, reasonCode: reason, note: p.note, prev: { driver_id: o.driver_id }, next: { driver_id: workerId }, ip });
    return { ok: true };
  }, adminId);
}

/** Unassign (and re-queue with priority). No strike: an operator made the call. */
export async function requeueOrder(adminId: string, orderId: string, p: Override, ip: string) {
  const reason = requireReason('dispatch_override', p.reason_code);
  return asService(async (c) => {
    const o = await one<{ status: string; driver_id: string | null; order_number: number }>(c, 'select status, driver_id, order_number from orders where id = $1 for update', [orderId]);
    if (!o) throw notFound('Order');
    if (!['pending', 'preparing', 'ready_for_pickup'].includes(o.status)) throw conflict('Only orders not yet picked up can be re-queued');
    await c.query(`update orders set driver_id = null, assigned_at = null, claim_expires_at = null, claim_acknowledged_at = null, eta_minutes = null, batch_route_id = null,
                     dispatch_priority = dispatch_priority + 1, redispatch_count = redispatch_count + 1 where id = $1`, [orderId]);
    await c.query("insert into order_events (order_id, type, actor_id, data) values ($1, 'admin_requeued', $2, $3)", [orderId, adminId, JSON.stringify({ previous_driver: o.driver_id, reason })]);
    if (o.driver_id) await notify(c, o.driver_id, 'redispatch', 'Gig released by dispatch', `Order #${o.order_number} was taken off your list by HarvestRun dispatch (no strike).`, { order_id: orderId });
    await adminAudit(c, { adminId, action: 'dispatch.order_requeue', targetType: 'order', targetId: orderId, reasonCode: reason, note: p.note, prev: { driver_id: o.driver_id }, next: { driver_id: null }, ip });
    return { ok: true };
  }, adminId);
}

export async function cancelOrderAsAdmin(adminId: string, orderId: string, p: Override, ip: string) {
  const reason = requireReason('dispatch_override', p.reason_code);
  const before = await asService((c) => one<{ status: string }>(c, 'select status from orders where id = $1', [orderId]));
  if (!before) throw notFound('Order');
  await cancelOrder(adminId, orderId, `HarvestRun dispatch: ${reason}${p.note ? ` (${p.note})` : ''}`, true, ip);
  await asService((c) => adminAudit(c, { adminId, action: 'dispatch.order_cancel', targetType: 'order', targetId: orderId, reasonCode: reason, note: p.note, prev: before, next: { status: 'cancelled' }, ip }));
  return { ok: true };
}

export async function forceAssignShift(adminId: string, shiftId: string, workerId: string | null, p: Override, ip: string) {
  const reason = requireReason('dispatch_override', p.reason_code);
  return asService(async (c) => {
    const s = await one<{ status: string; worker_id: string | null; title: string; requires_cooler_vehicle: boolean }>(c, 'select * from farm_shifts where id = $1 for update', [shiftId]);
    if (!s) throw notFound('Shift');
    if (!['open', 'claimed'].includes(s.status)) throw conflict('Only shifts not yet started can be reassigned');
    if (workerId) {
      // Same compliance gate a self-claim runs (tiers, agreements, progressive background check), not a blanket Checkr rule.
      const w = await one<{ block: string | null; farm_labor_approved: boolean; contractor_agreement_at: string | null; has_insulated_cooler: boolean }>(c,
        `select app.worker_tier_block_reason(w.user_id,
                  case when s.requires_equipment then 'equipment' when s.task_type = 'hybrid_pick_deliver' then 'hybrid_pick_deliver' else 'farm_shift' end,
                  array[(select state_code::text from farms where id = s.farm_id)]) as block,
                w.farm_labor_approved, w.contractor_agreement_at, w.has_insulated_cooler
           from worker_profiles w, farm_shifts s where w.user_id = $1 and s.id = $2`, [workerId, shiftId]);
      if (!w || !w.contractor_agreement_at) throw conflict('That worker has not finished onboarding');
      if (w.block) throw conflict(`That worker cannot take this shift: ${w.block}`);
      if (!w.farm_labor_approved) throw conflict('That worker is not approved for Farm Labor');
      if (s.requires_cooler_vehicle && !w.has_insulated_cooler) throw conflict('This shift needs a verified cooler vehicle');
      await c.query("update farm_shifts set worker_id = $2, status = 'claimed', claim_expires_at = greatest(start_time, now()) + interval '20 minutes', updated_at = now() where id = $1", [shiftId, workerId]);
      await notify(c, workerId, 'shift_posted', 'Shift assigned to you', `${s.title} was assigned by HarvestRun dispatch.`, { shift_id: shiftId });
    } else {
      await c.query("update farm_shifts set worker_id = null, status = 'open', claim_expires_at = null, updated_at = now() where id = $1", [shiftId]);
    }
    if (s.worker_id && s.worker_id !== workerId) await notify(c, s.worker_id, 'redispatch', 'Shift reassigned', `${s.title} was reassigned by HarvestRun dispatch.`, { shift_id: shiftId });
    await adminAudit(c, { adminId, action: workerId ? 'dispatch.shift_force_assign' : 'dispatch.shift_unassign', targetType: 'farm_shift', targetId: shiftId, reasonCode: reason, note: p.note,
      prev: { worker_id: s.worker_id, status: s.status }, next: { worker_id: workerId, status: workerId ? 'claimed' : 'open' }, ip });
    return { ok: true };
  }, adminId);
}

/** Record a clock-in / clock-out the 200 m geofence refused because of rural GPS drift. */
export async function geofenceOverride(adminId: string, shiftId: string, p: Override & { event: 'clock_in' | 'clock_out'; crates?: number | null }, ip: string) {
  const reason = requireReason('dispatch_override', p.reason_code);
  if (!p.note || p.note.trim().length < 5) throw invalid('Describe what you confirmed (e.g. called the farm, worker is on site)');
  return asService(async (c) => {
    const s = await one<{ worker_id: string | null; status: string; pay_type: string; farm_id: string; title: string }>(c, 'select * from farm_shifts where id = $1 for update', [shiftId]);
    if (!s) throw notFound('Shift');
    if (!s.worker_id) throw conflict('No worker on this shift');
    const loc = await one<{ lng: number; lat: number }>(c,
      `select st_x(coalesce(w.current_location, f.location)::geometry) as lng, st_y(coalesce(w.current_location, f.location)::geometry) as lat
         from farm_shifts s join farms f on f.id = s.farm_id left join worker_profiles w on w.user_id = s.worker_id where s.id = $1`, [shiftId]);
    let distance: number | null;
    if (p.event === 'clock_in') {
      if (s.status !== 'claimed') throw conflict('The worker is already clocked in, or the shift is closed');
      const t = await one<{ clock_in_distance_m: number }>(c,
        `insert into shift_timecards (shift_id, worker_id, clock_in_at, clock_in_location, clock_in_accuracy_m, clock_in_distance_m, geofence_override_by, geofence_override_reason)
         values ($1, $2, now(), $3, null, 0, $4, $5) returning clock_in_distance_m`, [shiftId, s.worker_id, point(loc!.lng, loc!.lat), adminId, `${reason}: ${p.note}`]);
      await c.query("update farm_shifts set status = 'in_progress', claim_expires_at = null, updated_at = now() where id = $1", [shiftId]);
      distance = t!.clock_in_distance_m;
    } else {
      if (s.status !== 'in_progress') throw conflict('The worker has not clocked in');
      if (s.pay_type === 'per_crate' && (p.crates == null || p.crates < 0)) throw invalid('Enter the crates the farm confirmed');
      const t = await one<{ clock_out_distance_m: number }>(c,
        `update shift_timecards set clock_out_at = now(), clock_out_location = $2, crates_logged = $3, geofence_override_by = $4,
                geofence_override_reason = concat_ws(' / ', geofence_override_reason, $5::text) where shift_id = $1 returning clock_out_distance_m`,
        [shiftId, point(loc!.lng, loc!.lat), p.crates ?? null, adminId, `${reason}: ${p.note}`]);
      await c.query("update farm_shifts set status = 'pending_approval', updated_at = now() where id = $1", [shiftId]);
      distance = t!.clock_out_distance_m;
    }
    const f = await one<{ owner_id: string }>(c, 'select owner_id from farms where id = $1', [s.farm_id]);
    await notify(c, f!.owner_id, 'clock_event', p.event === 'clock_in' ? 'Worker clocked in (dispatch override)' : 'Timecard ready (dispatch override)', `${s.title}: ${p.note}`, { shift_id: shiftId });
    await notify(c, s.worker_id, 'clock_event', p.event === 'clock_in' ? 'Clocked in by dispatch' : 'Clocked out by dispatch', s.title, { shift_id: shiftId });
    await adminAudit(c, { adminId, action: `dispatch.geofence_override.${p.event}`, targetType: 'farm_shift', targetId: shiftId, reasonCode: reason, note: p.note,
      prev: { status: s.status }, next: { status: p.event === 'clock_in' ? 'in_progress' : 'pending_approval', distance_m: distance }, ip });
    return { distance_m: distance };
  }, adminId);
}

export async function respondIncident(adminId: string, incidentId: string, action: 'acknowledge' | 'resolve', note: string | null, ip: string) {
  const before = await asService((c) => one<{ status: string }>(c, 'select status from safety_incidents where id = $1', [incidentId]));
  if (!before) throw notFound('Incident');
  const out = await safety.updateIncident(adminId, incidentId, action, note, ip);
  await asService((c) => adminAudit(c, { adminId, action: `safety.${action}`, targetType: 'safety_incident', targetId: incidentId, note, prev: before, next: { status: action === 'acknowledge' ? 'acknowledged' : 'resolved' }, ip }));
  return out;
}

// ---------------------------------------------------------------------------
// 5. Disputes workbench
// ---------------------------------------------------------------------------
export async function disputeList(status: 'open' | 'closed' | 'all') {
  return asService((c) => many(c,
    `select d.id, d.category, d.status, d.description, d.requested_refund_cents, d.created_at, d.order_id, d.shift_id, u.full_name as reporter_name,
            o.order_number, o.captured_amount_cents, o.refunded_amount_cents, f.name as farm_name,
            exists (select 1 from payout_ledger l where l.order_id = d.order_id and l.status = 'held') as payouts_held
       from disputes d join users u on u.id = d.reporter_id left join orders o on o.id = d.order_id left join farms f on f.id = o.farm_id
      where $1 = 'all' or ($1 = 'open' and d.status in ('open', 'investigating')) or ($1 = 'closed' and d.status not in ('open', 'investigating'))
      order by d.created_at desc limit 200`, [status]));
}

export async function disputeDetail(disputeId: string) {
  return asService(async (c) => {
    const dispute = await one<{ order_id: string | null; shift_id: string | null } & Record<string, unknown>>(c,
      `select d.*, u.full_name as reporter_name, u.email as reporter_email from disputes d join users u on u.id = d.reporter_id where d.id = $1`, [disputeId]);
    if (!dispute) throw notFound('Dispute');
    const orderId = dispute.order_id;
    const order = orderId ? await one<Record<string, unknown> & { driver_id: string | null }>(c,
      `select o.id, o.order_number, o.status, o.mode, o.requires_cold_chain, o.pickup_temperature_f, o.cooler_photo_upload_id, o.delivery_photo_upload_id,
              o.subtotal_cents, o.delivery_fee_cents, o.tip_cents, o.authorized_amount_cents, o.captured_amount_cents, o.refunded_amount_cents,
              o.picked_up_at, o.delivered_at, o.driver_id, f.name as farm_name, f.owner_id, dr.full_name as driver_name, cu.full_name as customer_name,
              w.strike_count as driver_strikes
         from orders o join farms f on f.id = o.farm_id join users cu on cu.id = o.customer_id
         left join users dr on dr.id = o.driver_id left join worker_profiles w on w.user_id = o.driver_id where o.id = $1`, [orderId]) : null;
    const items = orderId ? await many(c,
      `select oi.id, i.name, i.category, oi.quantity, oi.unit_price_cents, oi.is_variable_weight, oi.estimated_weight_lbs, oi.final_weight_lbs, oi.final_line_total_cents, oi.substitution_status
         from order_items oi join inventory_items i on i.id = oi.item_id where oi.order_id = $1`, [orderId]) : [];
    const ai = orderId ? await many(c,
      `select id, feature, source, model, output, status, created_at from ai_decision_logs
        where (subject_type = 'order' and subject_id = $1::uuid) or (subject_type = 'dispute' and subject_id = $2::uuid)
           or input_summary->>'order_id' = $1 or input_summary->>'dispute_id' = $2 order by created_at`, [orderId, disputeId]) : [];
    const chat = await many(c,
      `select m.id, m.body, m.created_at, m.sender_id, u.full_name as sender_name, m.upload_id
         from masked_threads t join masked_messages m on m.thread_id = t.id left join users u on u.id = m.sender_id
        where ($1::uuid is not null and t.order_id = $1) or ($2::uuid is not null and t.shift_id = $2) order by m.created_at`, [orderId, dispute.shift_id]);
    const events = orderId ? await many(c, 'select type, data, created_at from order_events where order_id = $1 order by created_at', [orderId]) : [];
    const ledger = await many(c,
      `select l.id, l.kind, l.amount_cents, l.status, l.user_id, u.full_name, l.hold_reason, l.last_error, l.created_at
         from payout_ledger l left join users u on u.id = l.user_id
        where ($1::uuid is not null and l.order_id = $1) or ($2::uuid is not null and l.shift_id = $2) order by l.created_at`, [orderId, dispute.shift_id]);
    const refunds = orderId ? await many(c, 'select r.amount_cents, r.reason, r.status, r.created_at from refunds r join payments p on p.id = r.payment_id where p.order_id = $1', [orderId]) : [];
    const photos = [
      ...(order?.cooler_photo_upload_id ? [{ label: 'Pickup cooler photo', upload_id: order.cooler_photo_upload_id }] : []),
      ...(order?.delivery_photo_upload_id ? [{ label: 'Delivery proof photo', upload_id: order.delivery_photo_upload_id }] : []),
      ...(((dispute.evidence_upload_ids as string[]) ?? []).map((id, i) => ({ label: `Customer evidence ${i + 1}`, upload_id: id }))),
    ];
    const history = await listAdminAudit(c, { target_type: 'dispute', target_id: disputeId, limit: 50 });
    return { dispute, order, items, ai, chat, events, ledger, refunds, photos, history };
  });
}

export async function disputeRefund(adminId: string, disputeId: string, p: { amount_cents: number; reason_code: string; note?: string | null }, ip: string) {
  const reason = requireReason('refund', p.reason_code);
  const d = await asService((c) => one<{ order_id: string | null }>(c, 'select order_id from disputes where id = $1', [disputeId]));
  if (!d?.order_id) throw notFound('Order for this dispute');
  const r = await money.refundOrder(adminId, d.order_id, p.amount_cents, `dispute (${reason})${p.note ? `: ${p.note}` : ''}`, ip);
  await asService((c) => adminAudit(c, { adminId, action: r.full ? 'finance.refund_full' : 'finance.refund_partial', targetType: 'dispute', targetId: disputeId, reasonCode: reason, note: p.note,
    next: { order_id: d.order_id, amount_cents: p.amount_cents, full: r.full }, ip }));
  return r;
}

export async function resolveDispute(adminId: string, disputeId: string, p: { outcome: 'resolved_refund' | 'resolved_no_action' | 'rejected' | 'investigating'; refund_cents?: number; note: string }, ip: string) {
  const before = await asService((c) => one<{ status: string }>(c, 'select status from disputes where id = $1', [disputeId]));
  if (!before) throw notFound('Dispute');
  if (p.outcome === 'resolved_refund' && !p.refund_cents) {
    // Refund already issued from the workbench: close the case without refunding again.
    await asService(async (c) => {
      const d = await one<{ order_id: string | null; reporter_id: string; refunded: number }>(c,
        'select d.order_id, d.reporter_id, coalesce(o.refunded_amount_cents, 0) as refunded from disputes d left join orders o on o.id = d.order_id where d.id = $1 for update of d', [disputeId]);
      if (!['open', 'investigating'].includes(before.status)) throw conflict('Dispute already resolved');
      if (!d?.refunded) throw invalid('Issue the refund first, or enter the refund amount');
      await c.query("update disputes set status = 'resolved_refund', resolution_note = $2, resolved_by = $3, resolved_at = now() where id = $1", [disputeId, p.note, adminId]);
      await c.query("update orders set status = 'delivered' where id = $1 and status = 'disputed'", [d.order_id]);
      await notify(c, d.reporter_id, 'dispute', 'Dispute update', `resolved refund: ${p.note}`, { dispute_id: disputeId, order_id: d.order_id });
      await adminAudit(c, { adminId, action: 'dispute.resolved_refund', targetType: 'dispute', targetId: disputeId, note: p.note, prev: before, next: { status: 'resolved_refund' }, ip });
    }, adminId);
    return { ok: true };
  }
  await money.resolveDispute(adminId, disputeId, p, ip);
  await asService((c) => adminAudit(c, { adminId, action: `dispute.${p.outcome}`, targetType: 'dispute', targetId: disputeId, note: p.note, prev: before, next: { status: p.outcome, refund_cents: p.refund_cents ?? null }, ip }));
  return { ok: true };
}

/** Hold or release the farmer / worker Stripe Connect transfers tied to an order or shift. */
export async function setPayoutHold(adminId: string, p: { order_id?: string; shift_id?: string; hold: boolean; reason_code: string; note?: string | null }, ip: string) {
  const reason = requireReason('payout_hold', p.reason_code);
  if (!p.order_id === !p.shift_id) throw invalid('Give an order or a shift');
  return asService(async (c) => {
    const rows = await many<{ id: string; status: string; kind: string; amount_cents: number; user_id: string }>(c,
      p.hold
        ? `update payout_ledger set status = 'held', hold_reason = $3, held_by = $4, held_at = now()
            where (order_id = $1 or shift_id = $2) and status = 'pending' and user_id is not null and amount_cents > 0 returning id, 'pending' as status, kind, amount_cents, user_id`
        : `update payout_ledger set status = 'pending', hold_reason = null, held_by = null, held_at = null
            where (order_id = $1 or shift_id = $2) and status = 'held' returning id, 'held' as status, kind, amount_cents, user_id`,
      p.hold ? [p.order_id ?? null, p.shift_id ?? null, `${reason}${p.note ? `: ${p.note}` : ''}`, adminId] : [p.order_id ?? null, p.shift_id ?? null]);
    if (!rows.length) throw conflict(p.hold ? 'No unsent payouts to hold (they may already be paid out)' : 'Nothing is on hold');
    for (const uid of new Set(rows.map((r) => r.user_id))) {
      await notify(c, uid, 'payout', p.hold ? 'Payout on hold' : 'Payout released', p.hold ? 'A payout is paused while HarvestRun reviews an issue on this job.' : 'Your held payout is on its way.', { order_id: p.order_id, shift_id: p.shift_id });
    }
    await adminAudit(c, { adminId, action: p.hold ? 'finance.payout_hold' : 'finance.payout_release', targetType: p.order_id ? 'order' : 'farm_shift', targetId: (p.order_id ?? p.shift_id)!,
      reasonCode: reason, note: p.note, prev: rows.map((r) => ({ id: r.id, status: r.status })), next: rows.map((r) => ({ id: r.id, status: p.hold ? 'held' : 'pending', kind: r.kind, amount_cents: r.amount_cents })), ip });
    return { rows: rows.length };
  }, adminId);
}

export async function recordStrike(adminId: string, workerId: string, p: { delta: 1 | -1; reason_code: string; note?: string | null; dispute_id?: string | null }, ip: string) {
  const reason = requireReason('strike', p.reason_code);
  const w = await asService((c) => one<{ strike_count: number }>(c, 'select strike_count from worker_profiles where user_id = $1', [workerId]));
  if (!w) throw notFound('Worker');
  const next = Math.max(0, w.strike_count + p.delta);
  await safety.adjustStrikes(adminId, workerId, next, `${reason}${p.note ? `: ${p.note}` : ''}`, ip);
  await asService((c) => adminAudit(c, { adminId, action: p.delta > 0 ? 'worker.strike_added' : 'worker.strike_removed', targetType: 'worker', targetId: workerId, reasonCode: reason,
    note: p.note, prev: { strike_count: w.strike_count }, next: { strike_count: next, dispute_id: p.dispute_id ?? null }, ip }));
  await evaluateWorkerTierStatus(workerId);
  return { strike_count: next };
}

/** Cold-chain insurance claim packet: all evidence in one JSON document with a content hash. */
export async function claimPacket(adminId: string, disputeId: string, ip: string) {
  const d = await disputeDetail(disputeId);
  const packet = {
    generated_at: new Date().toISOString(),
    generated_by: adminId,
    kind: 'harvestrun.cold_chain_claim.v1',
    dispute: d.dispute,
    order: d.order,
    items: d.items,
    cold_chain: { requires_cold_chain: d.order?.requires_cold_chain ?? null, pickup_temperature_f: d.order?.pickup_temperature_f ?? null, threshold_f: 40,
      within_threshold: d.order?.pickup_temperature_f == null ? null : Number(d.order.pickup_temperature_f) <= 40 },
    ai_inspections: d.ai,
    photos: d.photos.map((p) => ({ ...p, path: `/api/uploads/${p.upload_id}` })),
    timeline: d.events,
    chat_transcript: d.chat.map((m) => ({ at: m.created_at, from: m.sender_name, body: m.body })),
    refunds: d.refunds,
    ledger: d.ledger,
  };
  const body = JSON.stringify(packet, null, 2);
  const sha256 = createHash('sha256').update(body).digest('hex');
  await asService((c) => adminAudit(c, { adminId, action: 'dispute.claim_packet_exported', targetType: 'dispute', targetId: disputeId, next: { sha256 }, ip }));
  return new Response(body, { headers: { 'content-type': 'application/json', 'content-disposition': `attachment; filename="harvestrun-claim-${disputeId.slice(0, 8)}.json"`, 'x-content-sha256': sha256 } });
}

// ---------------------------------------------------------------------------
// 6. Finance ledger & tax reconciliation
// ---------------------------------------------------------------------------
/** 1099-NEC / 1099-K threshold for payments made in 2026 onward (raised from $600 by the 2025 OBBBA). */
export const W9_REPORTING_THRESHOLD_CENTS = 200_000;

export async function finance(days: number) {
  return asService(async (c) => {
    const totals = await one(c,
      `select coalesce((select sum(captured_amount_cents) from orders where captured_amount_cents is not null and created_at > now() - make_interval(days => $1)), 0)::bigint as order_gmv_cents,
              coalesce((select sum(amount_captured_cents) from payments where shift_id is not null and created_at > now() - make_interval(days => $1)), 0)::bigint as labor_gmv_cents,
              coalesce((select sum(r.amount_cents) from refunds r where r.created_at > now() - make_interval(days => $1)), 0)::bigint as refunds_cents,
              coalesce(sum(amount_cents) filter (where kind in ('platform_commission', 'platform_service_fee', 'platform_labor_fee', 'driver_guarantee_topup')), 0)::bigint as platform_revenue_cents,
              coalesce(-sum(amount_cents) filter (where kind = 'driver_guarantee_topup'), 0)::bigint as driver_guarantee_topup_cents,
              coalesce(sum(amount_cents) filter (where kind = 'platform_commission'), 0)::bigint as commission_cents,
              coalesce(-sum(amount_cents) filter (where kind = 'stripe_fee'), 0)::bigint as stripe_fees_cents,
              coalesce(-sum(amount_cents) filter (where kind = 'insurance_reserve'), 0)::bigint as insurance_reserve_cents,
              coalesce(sum(amount_cents) filter (where kind = 'sales_tax'), 0)::bigint as sales_tax_liability_cents,
              coalesce(sum(amount_cents) filter (where user_id is null and kind <> 'sales_tax'), 0)::bigint as platform_net_cents,
              coalesce(sum(amount_cents) filter (where user_id is not null and status = 'pending'), 0)::bigint as payouts_pending_cents,
              coalesce(sum(amount_cents) filter (where user_id is not null and status = 'held'), 0)::bigint as payouts_held_cents,
              coalesce(sum(amount_cents) filter (where user_id is not null and status = 'settled'), 0)::bigint as payouts_settled_cents,
              count(*) filter (where user_id is not null and status = 'pending' and last_error is not null)::int as payouts_failing
         from payout_ledger where created_at > now() - make_interval(days => $1)`, [days]);
    const ledger = await many(c,
      `select l.id, l.kind, l.amount_cents, l.status, l.provider, l.provider_transfer_id, l.order_id, l.shift_id, l.hold_reason, l.last_error, l.created_at, l.settled_at,
              u.full_name, o.order_number
         from payout_ledger l left join users u on u.id = l.user_id left join orders o on o.id = l.order_id
        where l.created_at > now() - make_interval(days => $1) order by l.created_at desc limit 300`, [days]);
    const w9 = await many(c,
      `select u.id, u.full_name, u.email, u.w9_status, array_agg(distinct r.role::text) as roles, u.stripe_payouts_enabled,
              coalesce((select sum(l.amount_cents) from payout_ledger l where l.user_id = u.id and l.amount_cents > 0
                         and l.created_at >= date_trunc('year', now())), 0)::bigint as ytd_payout_cents
         from users u join user_roles r on r.user_id = u.id and r.role in ('farmer', 'gig_worker')
        group by u.id order by ytd_payout_cents desc limit 300`);
    const farms = await many(c,
      `select f.id, f.name, f.payout_commission_rate::float8 as commission_rate, u.w9_status,
              coalesce((select sum(o.captured_amount_cents) from orders o where o.farm_id = f.id and o.created_at > now() - make_interval(days => $1)), 0)::bigint as gmv_cents
         from farms f join users u on u.id = f.owner_id order by gmv_cents desc, f.name limit 300`, [days]);
    return {
      days, totals, ledger, farms,
      w9: w9.map((u) => ({ ...u, needs_w9: u.w9_status !== 'verified' && Number(u.ytd_payout_cents) >= W9_REPORTING_THRESHOLD_CENTS })),
      w9_threshold_cents: W9_REPORTING_THRESHOLD_CENTS,
    };
  });
}

export async function setCommission(adminId: string, farmId: string, p: { rate: number; reason_code: string; note?: string | null }, ip: string) {
  const reason = requireReason('commission', p.reason_code);
  if (!(p.rate >= 0 && p.rate <= 0.5)) throw invalid('Commission must be between 0% and 50%');
  return asService(async (c) => {
    const f = await one<{ rate: number; owner_id: string; name: string }>(c, 'select payout_commission_rate::float8 as rate, owner_id, name from farms where id = $1 for update', [farmId]);
    if (!f) throw notFound('Farm');
    await c.query('update farms set payout_commission_rate = $2, updated_at = now() where id = $1', [farmId, p.rate]);
    await notify(c, f.owner_id, 'payout', 'Commission rate updated', `${f.name}: HarvestRun commission is now ${(p.rate * 100).toFixed(1)}% on new orders.`, { farm_id: farmId });
    await adminAudit(c, { adminId, action: 'finance.commission_override', targetType: 'farm', targetId: farmId, reasonCode: reason, note: p.note, prev: { commission_rate: f.rate }, next: { commission_rate: p.rate }, ip });
    return { commission_rate: p.rate };
  }, adminId);
}

export async function setW9Verified(adminId: string, userId: string, verified: boolean, ip: string) {
  return asService(async (c) => {
    const u = await one<{ w9_status: string }>(c, 'select w9_status from users where id = $1 for update', [userId]);
    if (!u) throw notFound('User');
    if (verified && u.w9_status === 'not_started') throw conflict('This payee has not submitted a W-9');
    const next = verified ? 'verified' : 'submitted';
    await c.query('update users set w9_status = $2 where id = $1', [userId, next]);
    await adminAudit(c, { adminId, action: 'finance.w9_status', targetType: 'user', targetId: userId, prev: { w9_status: u.w9_status }, next: { w9_status: next }, ip });
    await evaluateIn(c, userId);
    return { w9_status: next };
  }, adminId);
}

// ---------------------------------------------------------------------------
// Users & audit
// ---------------------------------------------------------------------------
export async function setUserSuspended(adminId: string, userId: string, p: { suspended: boolean; reason_code: string; note?: string | null }, ip: string) {
  const reason = requireReason('user_suspend', p.reason_code);
  if (userId === adminId) throw conflict('You cannot suspend yourself');
  return asService(async (c) => {
    const u = await one<{ is_suspended: boolean }>(c, 'select is_suspended from users where id = $1 for update', [userId]);
    if (!u) throw notFound('User');
    // suspended_at / suspension_reason feed the reinstatement queue; reinstating clears them.
    await c.query(`update users set is_suspended = $2, suspended_at = case when $2 then coalesce(suspended_at, now()) else null end,
                     suspension_reason = case when $2 then $3 else null end where id = $1`, [userId, p.suspended, [reason, p.note].filter(Boolean).join(': ')]);
    if (p.suspended) {
      await c.query('update sessions set revoked_at = now() where user_id = $1 and revoked_at is null', [userId]);
      await c.query('update worker_profiles set is_online = false where user_id = $1', [userId]);
    }
    await audit(c, adminId, p.suspended ? 'user.suspend' : 'user.unsuspend', 'user', userId, { reason_code: reason }, ip);
    await adminAudit(c, { adminId, action: p.suspended ? 'user.suspend' : 'user.reinstate', targetType: 'user', targetId: userId, reasonCode: reason, note: p.note, prev: { is_suspended: u.is_suspended }, next: { is_suspended: p.suspended }, ip });
    await evaluateIn(c, userId);
    return { ok: true };
  }, adminId);
}

export async function auditTrail(f: { target_type?: string; target_id?: string; admin_id?: string; action?: string; before_id?: number }) {
  return asService(async (c) => ({ rows: await listAdminAudit(c, { ...f, limit: 200 }), chain: await verifyAdminAuditChain(c) }));
}

export const SUB_ROLES = ADMIN_SUB_ROLES;
