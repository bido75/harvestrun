// Server side of the 3-tier worker verification: loads a worker's compliance snapshot, keeps the cached tier
// flags (and badges) fresh, answers "can this worker claim this gig", and records legal agreement acceptances.
// The rules themselves live in src/domain/worker-gates.ts; the database enforces the claim gate atomically.
import {
  BACKGROUND_POLICIES, DEFAULT_BACKGROUND_CHECK_AFTER_GIGS, evaluateTiers, gigsBeforeBackgroundCheck, requiredDocKeys, US_STATE_CODES,
  type AgreementRole, type BackgroundPolicy, type TierEvaluation, type WorkerComplianceSnapshot,
} from '@/domain/worker-gates';
import { isReason, REASON_CODES } from '@/domain/admin';
import { asService, many, one, type Db } from '../db';
import { conflict, invalid, notFound } from '../errors';
import { audit } from '../http';
import * as pay from '../providers/payments';
import { adminAudit } from './admin-audit';
import { notify } from './notify';
import { recordRetention } from './retention';

const today = () => new Date().toISOString().slice(0, 10);

interface SnapshotRow extends Omit<WorkerComplianceSnapshot, 'payout_account_ready' | 'outstanding_agreements'> {
  stripe_payouts_enabled: boolean;
  outstanding: string[];
  state_code: string | null;
  tier1_identity_verified: boolean;
  tier2_active_worker: boolean;
  tier3_trusted_worker: boolean;
  tier2_missing: string[];
  stored_earnings: number;
}

/** Everything the tier rules read, in one query. Null when the person has no worker profile yet. */
export async function loadSnapshot(c: Db, workerId: string): Promise<{ snapshot: WorkerComplianceSnapshot; row: SnapshotRow } | null> {
  const r = await one<SnapshotRow>(c,
    `select u.is_suspended as account_suspended, u.email_verified_at is not null as email_verified, u.phone_verified_at is not null as phone_verified,
            coalesce(nullif(u.w9_legal_name, ''), u.full_name) as legal_name, u.date_of_birth::text as date_of_birth, u.state_code,
            w.identity_status = 'approved' as gov_id_verified, w.last_selfie_verified_at is not null as selfie_verified,
            u.w9_status <> 'not_started' as w9_submitted, u.stripe_payouts_enabled,
            w.emergency_contact_phone is not null and w.emergency_contact_name is not null as emergency_contact,
            w.gps_permission_granted, w.contractor_agreement_at is not null as contractor_agreement,
            array(select o.title from app.outstanding_legal_docs(w.user_id, 'gig_worker', array[u.state_code::text], true) o) as outstanding,
            w.license_status = 'approved' and coalesce(w.license_expires_at, current_date) >= current_date as license_ok,
            w.insurance_status = 'approved' and coalesce(w.insurance_expires_at, current_date) >= current_date as insurance_ok,
            w.vehicle_verified, w.driving_suspended_at is not null as driving_suspended, w.farm_labor_approved, w.equipment_operator_approved,
            w.completed_gigs, w.strike_count, w.review_flagged_at is not null as review_flagged, w.background_status, w.tier_grace_until::text as legacy_grace_until,
            coalesce((select sum(p.amount_cents) from payout_ledger p
                       where p.user_id = w.user_id and p.kind in ('delivery_fee', 'tip', 'farm_wage', 'reversal') and p.status <> 'failed'), 0)::bigint as lifetime_earnings_cents,
            w.lifetime_earnings_cents as stored_earnings, w.tier1_identity_verified, w.tier2_active_worker, w.tier3_trusted_worker, w.tier2_missing
       from worker_profiles w join users u on u.id = w.user_id where w.user_id = $1`, [workerId]);
  if (!r) return null;
  const snapshot: WorkerComplianceSnapshot = {
    ...r,
    payout_account_ready: pay.provider() === 'ledger' ? true : !!r.stripe_payouts_enabled,
    outstanding_agreements: r.outstanding,
  };
  return { snapshot, row: r };
}

/**
 * Recompute Tier 1-3 and store the flags the database claim guards read. Writes only when something changed;
 * a newly earned badge notifies the worker, and a lost Tier 2 is logged for compliance.
 */
export async function evaluateIn(c: Db, workerId: string): Promise<(TierEvaluation & { snapshot: WorkerComplianceSnapshot }) | null> {
  const s = await loadSnapshot(c, workerId);
  if (!s) return null;
  const t = evaluateTiers(s.snapshot, today());
  const r = s.row;
  const changed = r.tier1_identity_verified !== t.tier1.met || r.tier2_active_worker !== t.tier2.met || r.tier3_trusted_worker !== t.tier3.met
    || JSON.stringify(r.tier2_missing ?? []) !== JSON.stringify(t.tier2.missing) || Number(r.stored_earnings) !== Number(s.snapshot.lifetime_earnings_cents);
  if (changed) {
    await c.query(
      `update worker_profiles set
         tier1_identity_verified = $2, tier1_verified_at = case when $2 then coalesce(tier1_verified_at, now()) else null end,
         tier2_active_worker = $3,     tier2_verified_at = case when $3 then coalesce(tier2_verified_at, now()) else null end,
         tier3_trusted_worker = $4,    tier3_verified_at = case when $4 then coalesce(tier3_verified_at, now()) else null end,
         tier2_missing = $5, lifetime_earnings_cents = $6, tier_evaluated_at = now()
       where user_id = $1`,
      [workerId, t.tier1.met, t.tier2.met, t.tier3.met, t.tier2.missing, s.snapshot.lifetime_earnings_cents]);
    const earned = [
      !r.tier1_identity_verified && t.tier1.met ? ['Identity Verified', 'Your identity is verified. Next: tax, payouts and safety steps for Approved Worker.'] : null,
      !r.tier2_active_worker && t.tier2.met ? ['Approved Worker', 'You can now claim paid gigs that match your approved work track.'] : null,
      !r.tier3_trusted_worker && t.tier3.met ? ['Trusted Worker', 'You reached Trusted Worker. Higher-value and equipment gigs can open up for you.'] : null,
    ].filter(Boolean) as [string, string][];
    for (const [badge, body] of earned) await notify(c, workerId, 'verification', `Badge earned: ${badge}`, body, { badge });
    if (r.tier2_active_worker && !t.tier2.met) {
      await notify(c, workerId, 'compliance', 'Approved Worker paused', `Paid gigs are paused until this is fixed: ${t.tier2.missing[0]}.`, {});
      await adminAudit(c, { adminId: null, action: 'worker.tier2_lost', targetType: 'worker', targetId: workerId, reasonCode: 'automated',
        prev: { tier2_active_worker: true }, next: { tier2_active_worker: false, missing: t.tier2.missing } });
    }
  }
  return { ...t, snapshot: s.snapshot };
}

export function evaluateWorkerTierStatus(workerId: string) {
  return asService((c) => evaluateIn(c, workerId));
}

/** Nightly refresh (licence expiry, strikes and earnings all move tiers without a user action). */
export async function evaluateAllWorkers() {
  const ids = await asService((c) => many<{ user_id: string }>(c, 'select user_id from worker_profiles'));
  let changed = 0;
  for (const { user_id } of ids) {
    const before = await asService((c) => one<{ t: string }>(c, "select concat(tier1_identity_verified, tier2_active_worker, tier3_trusted_worker) t from worker_profiles where user_id = $1", [user_id]));
    const after = await evaluateWorkerTierStatus(user_id);
    if (after && before?.t !== `${after.tier1.met}${after.tier2.met}${after.tier3.met}`) changed++;
  }
  return { workers: ids.length, changed };
}

export type GigRef = { type: 'order'; id: string } | { type: 'shift'; id: string };

/**
 * Full answer to "may this worker claim this gig right now", using the same SQL the claim guards run
 * (compliance gate plus vehicle, cooler, farm-labor and livestock gear checks). Refreshes the tier flags first.
 */
export async function canWorkerClaimGig(workerId: string, gig: GigRef): Promise<{ allowed: boolean; reason: string | null }> {
  return asService(async (c) => {
    await evaluateIn(c, workerId);
    let reason: string | null | undefined;
    if (gig.type === 'order') {
      const r = await one<{ reason: string | null }>(c,
        `select coalesce(app.worker_block_reason($1, o.requires_cold_chain, o.total_estimated_weight_lbs, o.mode, o.farm_id, o.requires_livestock_hauler),
                         app.livestock_block_reason($1, o.requires_livestock_hauler)) as reason from orders o where o.id = $2`, [workerId, gig.id]);
      if (!r) throw notFound('Order');
      reason = r.reason;
    } else {
      const r = await one<{ reason: string | null }>(c,
        `select coalesce(app.worker_tier_block_reason($1,
                  case when s.requires_equipment then 'equipment' when s.task_type = 'hybrid_pick_deliver' then 'hybrid_pick_deliver' else 'farm_shift' end,
                  array[f.state_code::text]),
                case when not coalesce(w.farm_labor_approved, false) then 'Farm shifts need Farm Labor approval' end,
                case when s.requires_cooler_vehicle and not coalesce(w.has_insulated_cooler, false) then 'This shift needs a verified cooler vehicle' end) as reason
           from farm_shifts s join farms f on f.id = s.farm_id left join worker_profiles w on w.user_id = $1 where s.id = $2`, [workerId, gig.id]);
      if (!r) throw notFound('Shift');
      reason = r.reason;
    }
    return { allowed: !reason, reason: reason ?? null };
  });
}

// ---------------------------------------------------------------------------
// Background check policy
// ---------------------------------------------------------------------------
export async function backgroundPolicy(c: Db): Promise<BackgroundPolicy> {
  const r = await one<{ background_check_policy: BackgroundPolicy }>(c, 'select background_check_policy from compliance_settings where id');
  return r?.background_check_policy ?? 'home_delivery_and_high_risk';
}

/** Completed gigs a worker may do before policy-covered (non high-risk) gigs need a clear background check. */
export async function backgroundAfterGigs(c: Db): Promise<number> {
  const r = await one<{ n: number }>(c, 'select background_check_after_gigs as n from compliance_settings where id');
  return r?.n ?? DEFAULT_BACKGROUND_CHECK_AFTER_GIGS;
}

export function currentBackgroundPolicy() {
  return asService((c) => backgroundPolicy(c));
}

export function currentBackgroundAfterGigs() {
  return asService((c) => backgroundAfterGigs(c));
}

export async function setBackgroundAfterGigs(adminId: string, gigs: number, p: { reason_code: string; note?: string | null }, ip: string) {
  if (!Number.isInteger(gigs) || gigs < 0 || gigs > 1000) throw invalid('Use a whole number of gigs between 0 and 1000');
  legalReason(p.reason_code);
  return asService(async (c) => {
    const before = await backgroundAfterGigs(c);
    await c.query(`insert into compliance_settings (id, background_check_after_gigs, updated_by, updated_at) values (true, $1, $2, now())
                   on conflict (id) do update set background_check_after_gigs = excluded.background_check_after_gigs, updated_by = excluded.updated_by, updated_at = now()`, [gigs, adminId]);
    await adminAudit(c, { adminId, action: 'compliance.background_after_gigs', targetType: 'compliance_settings', targetId: 'background_check_after_gigs',
      reasonCode: p.reason_code, note: p.note, prev: { gigs: before }, next: { gigs }, ip });
    return { background_check_after_gigs: gigs };
  }, adminId);
}

function legalReason(code: string) {
  if (!isReason('legal_policy', code)) throw invalid(`Pick a reason: ${REASON_CODES.legal_policy.join(', ')}`);
  return code;
}

export async function setBackgroundPolicy(adminId: string, policy: BackgroundPolicy, p: { reason_code: string; note?: string | null }, ip: string) {
  if (!BACKGROUND_POLICIES.includes(policy)) throw invalid('Unknown background check policy');
  legalReason(p.reason_code);
  return asService(async (c) => {
    const before = await backgroundPolicy(c);
    await c.query(`insert into compliance_settings (id, background_check_policy, updated_by, updated_at) values (true, $1, $2, now())
                   on conflict (id) do update set background_check_policy = excluded.background_check_policy, updated_by = excluded.updated_by, updated_at = now()`, [policy, adminId]);
    await adminAudit(c, { adminId, action: 'compliance.background_policy', targetType: 'compliance_settings', targetId: 'background_check_policy',
      reasonCode: p.reason_code, note: p.note, prev: { policy: before }, next: { policy }, ip });
    return { background_check_policy: policy };
  }, adminId);
}

// ---------------------------------------------------------------------------
// Legal agreements and state addenda
// ---------------------------------------------------------------------------
export interface AgreementRow {
  id: string; doc_key: string; version: string; title: string; state_code: string | null; enforced: boolean;
  published_at: string; body_markdown?: string; accepted_at: string | null; draft: boolean;
}

function normalizeStates(states: (string | null | undefined)[]) {
  return [...new Set(states.filter((s): s is string => !!s).map((s) => s.toUpperCase()).filter((s) => US_STATE_CODES.has(s)))];
}

/** States that decide the addenda: the person's home state plus, for farmers, each farm's state. */
async function statesFor(c: Db, userId: string, role: AgreementRole, extra: string[] = []) {
  const u = await one<{ state_code: string | null }>(c, 'select state_code from users where id = $1', [userId]);
  const farms = role === 'farmer' ? await many<{ state_code: string | null }>(c, 'select state_code from farms where owner_id = $1', [userId]) : [];
  return normalizeStates([u?.state_code, ...farms.map((f) => f.state_code), ...extra]);
}

/** The current version of every document this role must accept, with this person's acceptance (drafts included). */
export async function agreementsIn(c: Db, userId: string, role: AgreementRole, extraStates: string[] = [], withBodies = false) {
  const states = await statesFor(c, userId, role, extraStates);
  const docs = await many<AgreementRow>(c,
    `select d.id, d.doc_key, d.version, d.title, d.state_code, d.enforced, d.published_at, ${withBodies ? 'd.body_markdown,' : ''}
            a.accepted_at, d.version like '%draft%' as draft
       from app.required_legal_docs($1, $2) d
       left join user_legal_acceptances a on a.user_id = $3 and a.doc_key = d.doc_key and a.version = d.version
      order by array_position($4::text[], d.doc_key), d.doc_key`,
    [role, states, userId, requiredDocKeys(role, states)]);
  return {
    role, states, documents: docs,
    outstanding: docs.filter((d) => !d.accepted_at).map((d) => d.doc_key),
    blocking: docs.filter((d) => !d.accepted_at && d.enforced).map((d) => d.doc_key),
  };
}

export function agreementsFor(userId: string, role: AgreementRole, extraStates: string[] = [], withBodies = false) {
  return asService((c) => agreementsIn(c, userId, role, extraStates, withBodies));
}

/**
 * Record explicit, timestamped acceptance of specific document versions. Idempotent per (user, doc, version):
 * accepting twice keeps the first timestamp. Each acceptance is legal evidence, kept 10+ years.
 */
export async function acceptAgreements(userId: string, p: { role: AgreementRole; document_ids: string[]; agree: true }, meta: { ip: string; userAgent: string | null }) {
  if (p.agree !== true) throw invalid('Tick the box to confirm you have read and agree');
  return asService(async (c) => {
    const roles = (await many<{ role: string }>(c, 'select role from user_roles where user_id = $1', [userId])).map((r) => r.role);
    if (!roles.includes(p.role)) throw invalid('Add this role to your account first');
    const current = await agreementsIn(c, userId, p.role);
    const byId = new Map(current.documents.map((d) => [d.id, d]));
    const ids = [...new Set(p.document_ids)];
    const stale = ids.filter((id) => !byId.has(id));
    if (stale.length) throw conflict('One of these documents has a newer version or does not apply to you. Reload and review the current version.');
    let recorded = 0;
    for (const id of ids) {
      const d = byId.get(id)!;
      const row = await one<{ id: string }>(c,
        `insert into user_legal_acceptances (user_id, document_id, doc_key, version, state_code, role, ip_address, user_agent)
         values ($1, $2, $3, $4, $5, $6, $7::inet, $8) on conflict (user_id, doc_key, version) do nothing returning id`,
        [userId, d.id, d.doc_key, d.version, d.state_code, p.role, validIp(meta.ip), meta.userAgent?.slice(0, 400) ?? null]);
      if (!row) continue;
      recorded++;
      await recordRetention(c, 'legal_insurance', row.id);
      if (d.doc_key === 'worker_ica' && p.role === 'gig_worker') {
        await c.query('update worker_profiles set contractor_agreement_at = coalesce(contractor_agreement_at, now()) where user_id = $1', [userId]);
      }
    }
    if (recorded) await audit(c, userId, 'legal.accepted', 'user', userId, { role: p.role, documents: ids.map((id) => `${byId.get(id)!.doc_key}@${byId.get(id)!.version}`) }, meta.ip);
    if (p.role === 'gig_worker') await evaluateIn(c, userId);
    return { recorded, ...(await agreementsIn(c, userId, p.role)) };
  }, userId);
}

/** The legacy one-tap contractor agreement also records acceptance of the current worker_ica version. */
export async function recordLegacyContractorAcceptance(c: Db, userId: string, meta: { ip: string; userAgent: string | null }) {
  const d = await one<{ id: string; version: string }>(c, "select id, version from app.required_legal_docs('gig_worker', '{}') where doc_key = 'worker_ica'");
  if (!d) return;
  const row = await one<{ id: string }>(c,
    `insert into user_legal_acceptances (user_id, document_id, doc_key, version, role, ip_address, user_agent)
     values ($1, $2, 'worker_ica', $3, 'gig_worker', $4::inet, $5) on conflict (user_id, doc_key, version) do nothing returning id`,
    [userId, d.id, d.version, validIp(meta.ip), meta.userAgent?.slice(0, 400) ?? null]);
  if (row) await recordRetention(c, 'legal_insurance', row.id);
}

/** Compliance publishes a counsel-approved version (or marks an existing one enforced). */
export async function publishLegalDocument(adminId: string, p: { doc_key: string; version: string; title: string; body_markdown: string; state_code?: string | null;
  applies_to: AgreementRole[]; enforced: boolean; reason_code: string; note?: string | null }, ip: string) {
  legalReason(p.reason_code);
  if (p.doc_key.startsWith('state_addendum_') !== !!p.state_code) throw invalid('State addenda need a state code, and only addenda have one');
  return asService(async (c) => {
    const exists = await one(c, 'select 1 from legal_documents where doc_key = $1 and version = $2', [p.doc_key, p.version]);
    if (exists) throw conflict('That version already exists; publish a new version number');
    const d = await one<{ id: string }>(c,
      `insert into legal_documents (doc_key, state_code, version, title, body_markdown, applies_to, enforced, created_by) values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
      [p.doc_key, p.state_code ?? null, p.version, p.title, p.body_markdown, p.applies_to, p.enforced, adminId]);
    await adminAudit(c, { adminId, action: 'legal.published', targetType: 'legal_document', targetId: d!.id, reasonCode: p.reason_code, note: p.note,
      next: { doc_key: p.doc_key, version: p.version, enforced: p.enforced }, ip });
    return d;
  }, adminId);
}

export async function setLegalDocumentEnforced(adminId: string, documentId: string, enforced: boolean, p: { reason_code: string; note?: string | null }, ip: string) {
  legalReason(p.reason_code);
  return asService(async (c) => {
    const d = await one<{ enforced: boolean; doc_key: string; version: string }>(c, 'select enforced, doc_key, version from legal_documents where id = $1 for update', [documentId]);
    if (!d) throw notFound('Document');
    await c.query('update legal_documents set enforced = $2 where id = $1', [documentId, enforced]);
    await adminAudit(c, { adminId, action: enforced ? 'legal.enforced' : 'legal.unenforced', targetType: 'legal_document', targetId: documentId,
      reasonCode: p.reason_code, note: p.note, prev: { enforced: d.enforced }, next: { enforced }, ip });
    return { id: documentId, doc_key: d.doc_key, version: d.version, enforced };
  }, adminId);
}

export async function legalDocumentList() {
  return asService((c) => many(c,
    `select d.id, d.doc_key, d.version, d.title, d.state_code, d.applies_to, d.is_active, d.enforced, d.published_at,
            (select count(*)::int from user_legal_acceptances a where a.document_id = d.id) as acceptances
       from legal_documents d order by d.doc_key, d.published_at desc`));
}

function validIp(ip: string) {
  return /^[0-9a-fA-F:.]+$/.test(ip) && ip.length <= 45 ? ip : null;
}

// ---------------------------------------------------------------------------
// Worker-facing tier summary (onboarding checklist, profile, admin worker detail)
// ---------------------------------------------------------------------------
export async function tierSummaryIn(c: Db, workerId: string) {
  const s = await loadSnapshot(c, workerId);
  if (!s) return null;
  const t = evaluateTiers(s.snapshot, today());
  const afterGigs = await backgroundAfterGigs(c);
  return {
    tier1: t.tier1, tier2: t.tier2, tier3: t.tier3, tracks: t.tracks, badges: t.badges, grace: t.grace,
    background_check_policy: await backgroundPolicy(c),
    background_check_after_gigs: afterGigs,
    /** Gigs left before standard deliveries need the check (null once it is clear). */
    gigs_before_background_check: gigsBeforeBackgroundCheck(s.snapshot, afterGigs),
    outstanding_agreements: s.snapshot.outstanding_agreements,
  };
}
