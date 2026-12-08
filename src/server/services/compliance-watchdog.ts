// Daily compliance watchdog (POST /api/cron/compliance-watchdog):
//   1. renewal reminders by SMS/push (notify) and email at 30, 14 and 3 days before an expiry;
//   2. on expiry, revoke exactly the capability the document covers and log it in admin_audit_logs
//      (admin_id null = automated). Expired meat certificate -> can_sell_meat off; expired auto insurance
//      or licence -> driving gigs locked while farm shifts stay open; cooler older than a year -> re-verify.
// Idempotent: reminders are unique per item/threshold/expiry date, and revocations only touch rows that
// are still on. A session advisory lock makes overlapping runs a no-op.
import { capabilitiesForDoc, COOLER_RECHECK_DAYS, daysUntil, DOC_LABEL, isExpired, reminderThreshold, type FarmCapability } from '@/domain/admin';
import { asService, many, one, pool, type Db } from '../db';
import { log } from '../http';
import { sendEmail } from '../providers/messaging';
import { adminAudit } from './admin-audit';
import { unpublishForCapabilities } from './admin-console';
import { notify } from './notify';
import { evaluateAllPerformance } from './incidents';
import { evaluateAllWorkers } from './worker-gates';
import { recomputeFarmOnboarding } from './onboarding';

const LOCK_KEY = 0x48524357; // "HRCW"

type Subject = 'farm_compliance_doc' | 'worker_insurance' | 'worker_license' | 'worker_cooler';
interface Expiring { subject_type: Subject; subject_id: string; user_id: string; email: string; label: string; expires_on: string }

async function expiringItems(c: Db): Promise<Expiring[]> {
  return many<Expiring>(c,
    `select 'farm_compliance_doc' as subject_type, d.id::text as subject_id, f.owner_id as user_id, u.email, f.name || ': ' || d.doc_type as label, d.expires_at::text as expires_on
       from farm_compliance_docs d join farms f on f.id = d.farm_id join users u on u.id = f.owner_id
      where d.status = 'approved' and d.expires_at between current_date and current_date + 30
        and not exists (select 1 from farm_compliance_docs n where n.farm_id = d.farm_id and n.doc_type = d.doc_type and n.status in ('approved', 'pending')
                          and n.created_at > d.created_at and (n.expires_at is null or n.expires_at > d.expires_at))
     union all
     select 'worker_insurance', w.user_id::text, w.user_id, u.email, 'Auto insurance', w.insurance_expires_at::text
       from worker_profiles w join users u on u.id = w.user_id where w.insurance_expires_at between current_date and current_date + 30
     union all
     select 'worker_license', w.user_id::text, w.user_id, u.email, 'Driver''s licence', w.license_expires_at::text
       from worker_profiles w join users u on u.id = w.user_id where w.license_expires_at between current_date and current_date + 30
     union all
     select 'worker_cooler', w.user_id::text, w.user_id, u.email, 'Insulated cooler verification', ((w.cooler_verified_at + make_interval(days => $1))::date)::text
       from worker_profiles w join users u on u.id = w.user_id
      where w.has_insulated_cooler and w.cooler_verified_at is not null
        and (w.cooler_verified_at + make_interval(days => $1))::date between current_date and current_date + 30`, [COOLER_RECHECK_DAYS]);
}

const docLabel = (label: string) => label.replace(/: ([a-z_]+)$/, (_, t: string) => `: ${DOC_LABEL[t] ?? t.replace(/_/g, ' ')}`);

/** 1. Reminders at 30 / 14 / 3 days. */
export async function sendReminders(today = new Date()) {
  const emails: { to: string; subject: string; text: string }[] = [];
  const sent = await asService(async (c) => {
    let n = 0;
    for (const it of await expiringItems(c)) {
      const left = daysUntil(it.expires_on, today);
      const threshold = reminderThreshold(left);
      if (!threshold) continue;
      // Mark this and every larger threshold as done, so a late first run sends one reminder, not three.
      const ins = await c.query(
        `insert into compliance_reminders (subject_type, subject_id, user_id, expires_on, threshold_days)
         select $1, $2, $3, $4::date, t from unnest($5::int[]) t on conflict do nothing returning threshold_days`,
        [it.subject_type, it.subject_id, it.user_id, it.expires_on, [30, 14, 3].filter((t) => t >= threshold)]);
      if (!ins.rows.some((r: { threshold_days: number }) => r.threshold_days === threshold)) continue;
      const what = docLabel(it.label);
      const body = `${what} expires in ${left} day${left === 1 ? '' : 's'} (${it.expires_on}). Upload the renewal in HarvestRun to avoid an automatic pause.`;
      await notify(c, it.user_id, 'compliance_expiring', 'Renewal needed', body, { subject_type: it.subject_type, subject_id: it.subject_id, days_left: left });
      emails.push({ to: it.email, subject: `HarvestRun: ${what} expires in ${left} days`, text: body });
      n++;
    }
    return n;
  });
  for (const e of emails) await sendEmail(e.to, e.subject, e.text).catch(() => 'failed');
  return { reminders_sent: sent };
}

/** 2a. Farms: switch off the capability each expired document covers. */
export async function revokeExpiredFarmCapabilities(today = new Date()) {
  return asService(async (c) => {
    const docs = await many<{ farm_id: string; doc_type: string; expires_at: string; doc_id: string }>(c,
      `select d.farm_id, d.doc_type, d.expires_at::text, d.id as doc_id from farm_compliance_docs d
        where d.status = 'approved' and d.expires_at < current_date
          and not exists (select 1 from farm_compliance_docs n where n.farm_id = d.farm_id and n.status = 'approved'
                            and (n.doc_type = d.doc_type or (d.doc_type in ('usda_grant_of_inspection', 'state_meat_inspection') and n.doc_type in ('usda_grant_of_inspection', 'state_meat_inspection')))
                            and (n.expires_at is null or n.expires_at >= current_date))`);
    const byFarm = new Map<string, { caps: Set<FarmCapability>; docs: string[] }>();
    for (const d of docs) {
      if (!isExpired(d.expires_at, today)) continue;
      const e = byFarm.get(d.farm_id) ?? { caps: new Set<FarmCapability>(), docs: [] };
      for (const k of capabilitiesForDoc(d.doc_type)) e.caps.add(k);
      e.docs.push(`${DOC_LABEL[d.doc_type] ?? d.doc_type} (expired ${d.expires_at})`);
      byFarm.set(d.farm_id, e);
    }
    let revoked = 0;
    for (const [farmId, e] of byFarm) {
      const f = await one<Record<FarmCapability, boolean> & { owner_id: string; name: string }>(c,
        'select can_sell_produce, can_sell_meat, can_post_labor_shifts, owner_id, name from farms where id = $1 for update', [farmId]);
      const off = [...e.caps].filter((k) => f?.[k]);
      if (!f || !off.length) continue;
      await c.query(`update farms set ${off.map((k) => `${k} = false`).join(', ')}, updated_at = now() where id = $1`, [farmId]);
      const unpublished = await unpublishForCapabilities(c, farmId, off);
      await adminAudit(c, { adminId: null, action: 'compliance.auto_revoke', targetType: 'farm', targetId: farmId, reasonCode: 'document_expired',
        note: e.docs.join('; '), prev: Object.fromEntries(off.map((k) => [k, true])), next: { ...Object.fromEntries(off.map((k) => [k, false])), listings_unpublished: unpublished } });
      await notify(c, f.owner_id, 'compliance_revoked', 'Paused: document expired',
        `${f.name}: ${e.docs.join(', ')}. Paused: ${off.map((k) => k.replace('can_', '').replace(/_/g, ' ')).join(', ')}. Upload the renewal to restore it.`, { farm_id: farmId });
      await recomputeFarmOnboarding(c, farmId);
      revoked += off.length;
    }
    return { farms_affected: [...byFarm.keys()].length, capabilities_revoked: revoked };
  });
}

/** 2b. Workers: expired auto insurance or licence locks driving gigs only; a year-old cooler check needs a new photo. */
export async function revokeExpiredWorkerCapabilities() {
  return asService(async (c) => {
    const drivers = await many<{ user_id: string; insurance_expires_at: string | null; license_expires_at: string | null }>(c,
      `select user_id, insurance_expires_at::text, license_expires_at::text from worker_profiles
        where driving_suspended_at is null and (insurance_expires_at < current_date or license_expires_at < current_date) for update`);
    for (const w of drivers) {
      const what = [w.insurance_expires_at && w.insurance_expires_at < new Date().toISOString().slice(0, 10) ? `auto insurance expired ${w.insurance_expires_at}` : null,
        w.license_expires_at && w.license_expires_at < new Date().toISOString().slice(0, 10) ? `driver's licence expired ${w.license_expires_at}` : null].filter(Boolean).join(', ');
      await c.query(`update worker_profiles set driving_suspended_at = now(), driving_suspended_reason = $2,
                       insurance_status = case when insurance_expires_at < current_date then 'rejected'::review_status else insurance_status end,
                       license_status = case when license_expires_at < current_date then 'rejected'::review_status else license_status end
                     where user_id = $1`, [w.user_id, what]);
      // Release delivery claims that have not been picked up; farm shifts are untouched.
      const released = await c.query(`update orders set driver_id = null, assigned_at = null, claim_expires_at = null, claim_acknowledged_at = null,
                                         dispatch_priority = dispatch_priority + 1, redispatch_count = redispatch_count + 1
                                        where driver_id = $1 and status in ('pending', 'preparing', 'ready_for_pickup') and picked_up_at is null`, [w.user_id]);
      await adminAudit(c, { adminId: null, action: 'compliance.auto_revoke', targetType: 'worker', targetId: w.user_id, reasonCode: 'document_expired', note: what,
        prev: { driving: true }, next: { driving: false, farm_shifts: true, deliveries_released: released.rowCount ?? 0 } });
      await notify(c, w.user_id, 'compliance_revoked', 'Driving gigs paused', `Your ${what}. Upload the renewal to drive again. Farm shifts are not affected.`, {});
    }
    const coolers = await many<{ user_id: string; cooler_verified_at: string }>(c,
      `update worker_profiles set has_insulated_cooler = false, cooler_status = 'none'
        where has_insulated_cooler and cooler_verified_at < now() - make_interval(days => $1)
       returning user_id, cooler_verified_at::text`, [COOLER_RECHECK_DAYS]);
    for (const w of coolers) {
      await adminAudit(c, { adminId: null, action: 'compliance.auto_revoke', targetType: 'worker', targetId: w.user_id, reasonCode: 'annual_recheck_due',
        note: `Cooler last verified ${w.cooler_verified_at.slice(0, 10)}`, prev: { has_insulated_cooler: true }, next: { has_insulated_cooler: false } });
      await notify(c, w.user_id, 'compliance_revoked', 'Re-verify your cooler', 'Your yearly cooler check is due. Upload a new photo of your insulated cooler with ice packs to take cold-chain orders again.', {});
    }
    return { drivers_locked: drivers.length, coolers_expired: coolers.length };
  });
}

/** Run every step once. Returns null when another run holds the lock. */
export async function runComplianceWatchdog(today = new Date()) {
  const lock = await pool().connect();
  try {
    const got = await lock.query<{ ok: boolean }>('select pg_try_advisory_lock($1) as ok', [LOCK_KEY]);
    if (!got.rows[0]?.ok) return null;
    const started = Date.now();
    const out: Record<string, unknown> = {};
    const steps: [string, () => Promise<unknown>][] = [
      ['reminders', () => sendReminders(today)],
      ['farms', () => revokeExpiredFarmCapabilities(today)],
      ['workers', () => revokeExpiredWorkerCapabilities()],
      // After the lockouts above: refresh every worker's Tier 1-3 flags (expiries, strikes and earnings move them).
      // 90-day metrics and performance review flags first: a flag costs Trusted Worker in the tier pass.
      ['performance', () => evaluateAllPerformance()],
      ['tiers', () => evaluateAllWorkers()],
    ];
    for (const [name, fn] of steps) {
      try { out[name] = await fn(); } catch (e) { out[name] = { error: String(e instanceof Error ? e.message : e) }; log('error', { msg: 'compliance watchdog step failed', step: name, error: String(e) }); }
    }
    return { ...out, ms: Date.now() - started };
  } finally {
    await lock.query('select pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => {});
    lock.release();
  }
}
