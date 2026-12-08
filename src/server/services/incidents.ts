// Pass 3 of the compliance upgrade: the performance watchdog (90-day metrics and review flags) and P1-P4
// incident response (reports about another person, evidence snapshots, litigation holds, immediate suspension
// for severe reports with an admin reinstatement path).
import { isReason, type ReasonGroup } from '@/domain/admin';
import {
  EVIDENCE_PARTS, flagsSubject, performanceFlagReason, RESPONSE_MINUTES, suspendsSubject, workerMetrics,
  type EvidencePart, type IncidentKind, type ReliabilityCounts, type Severity, PERFORMANCE,
} from '@/domain/incidents';
import { asService, geoJson, many, one, type Db } from '../db';
import { conflict, forbidden, invalid, notFound } from '../errors';
import { audit } from '../http';
import { adminAudit } from './admin-audit';
import { notify, notifyMany } from './notify';
import { recordRetention } from './retention';
import { evaluateIn } from './worker-gates';

const requireReason = (group: ReasonGroup, code: string | null | undefined) => {
  if (!code || !isReason(group, code)) throw invalid('Choose a reason code', { group });
  return code;
};

// ---------------------------------------------------------------------------
// Reliability events (the facts the metrics read)
// ---------------------------------------------------------------------------
export async function recordReliabilityEvent(c: Db, e: { workerId: string; kind: 'no_show' | 'late' | 'cancellation'; orderId?: string | null; shiftId?: string | null; note?: string | null }) {
  await c.query('insert into worker_reliability_events (worker_id, kind, order_id, shift_id, note) values ($1, $2, $3, $4, $5)',
    [e.workerId, e.kind, e.orderId ?? null, e.shiftId ?? null, e.note ?? null]);
}

// ---------------------------------------------------------------------------
// Performance watchdog
// ---------------------------------------------------------------------------
async function countsFor(c: Db, workerId: string): Promise<ReliabilityCounts> {
  const r = await one<Record<keyof ReliabilityCounts, string | number>>(c,
    `select
       (select count(*) from orders where driver_id = $1 and status = 'delivered' and delivered_at > now() - make_interval(days => $2))
         + (select count(*) from farm_shifts where worker_id = $1 and status = 'completed' and end_time > now() - make_interval(days => $2)) as completed,
       (select count(*) from worker_reliability_events where worker_id = $1 and kind = 'no_show' and created_at > now() - make_interval(days => $2)) as no_shows,
       (select count(*) from worker_reliability_events where worker_id = $1 and kind = 'cancellation' and created_at > now() - make_interval(days => $2)) as cancellations,
       (select count(*) from worker_reliability_events where worker_id = $1 and kind = 'late' and created_at > now() - make_interval(days => $2)) as late,
       coalesce((select sum(r.rating) from reviews r join orders o on o.id = r.order_id
                  where r.target_type = 'worker' and r.target_id = $1 and r.author_id = o.customer_id and r.created_at > now() - make_interval(days => $2)), 0) as customer_rating_sum,
       (select count(*) from reviews r join orders o on o.id = r.order_id
         where r.target_type = 'worker' and r.target_id = $1 and r.author_id = o.customer_id and r.created_at > now() - make_interval(days => $2)) as customer_rating_count,
       coalesce((select sum(r.rating) from reviews r join orders o on o.id = r.order_id join farms f on f.id = o.farm_id
                  where r.target_type = 'worker' and r.target_id = $1 and r.author_id = f.owner_id and r.created_at > now() - make_interval(days => $2)), 0) as farmer_rating_sum,
       (select count(*) from reviews r join orders o on o.id = r.order_id join farms f on f.id = o.farm_id
         where r.target_type = 'worker' and r.target_id = $1 and r.author_id = f.owner_id and r.created_at > now() - make_interval(days => $2)) as farmer_rating_count`,
    [workerId, PERFORMANCE.windowDays]);
  const n = (k: keyof ReliabilityCounts) => Number(r?.[k] ?? 0);
  return {
    completed: n('completed'), no_shows: n('no_shows'), cancellations: n('cancellations'), late: n('late'),
    customer_rating_sum: n('customer_rating_sum'), customer_rating_count: n('customer_rating_count'),
    farmer_rating_sum: n('farmer_rating_sum'), farmer_rating_count: n('farmer_rating_count'),
  };
}

/**
 * Store the 90-day metrics and raise or clear the performance review flag. Only flags this watchdog raised are
 * cleared automatically; incident and admin flags wait for a person.
 */
export async function evaluatePerformanceIn(c: Db, workerId: string) {
  const w = await one<{ review_flagged_at: string | null; review_flag_source: string | null }>(c,
    'select review_flagged_at, review_flag_source from worker_profiles where user_id = $1 for update', [workerId]);
  if (!w) return null;
  const m = workerMetrics(await countsFor(c, workerId));
  const reason = performanceFlagReason(m);
  await c.query(
    `update worker_profiles set completion_rate = $2, on_time_arrival_rate = $3, cancellation_rate = $4, customer_rating_avg = $5, farmer_rating_avg = $6,
            no_show_count_90d = $7, metrics_evaluated_at = now() where user_id = $1`,
    [workerId, m.completion_rate, m.on_time_arrival_rate, m.cancellation_rate, m.customer_rating_avg, m.farmer_rating_avg, m.no_show_count_90d]);
  let flag: 'raised' | 'cleared' | null = null;
  if (reason && !w.review_flagged_at) {
    await c.query("update worker_profiles set review_flagged_at = now(), review_flag_reason = $2, review_flag_source = 'performance' where user_id = $1", [workerId, reason]);
    await notify(c, workerId, 'compliance', 'Your profile is under review', `${reason}. You can keep taking standard gigs; Trusted Worker status is paused until the review is done.`, {});
    await audit(c, null, 'worker.review_flagged', 'user', workerId, { reason, source: 'performance' });
    flag = 'raised';
  } else if (!reason && w.review_flagged_at && w.review_flag_source === 'performance') {
    await c.query('update worker_profiles set review_flagged_at = null, review_flag_reason = null, review_flag_source = null where user_id = $1', [workerId]);
    await audit(c, null, 'worker.review_flag_cleared', 'user', workerId, { source: 'performance' });
    flag = 'cleared';
  }
  if (flag) await evaluateIn(c, workerId);
  return { ...m, flag_reason: reason, flag };
}

export function evaluateWorkerPerformance(workerId: string) {
  return asService((c) => evaluatePerformanceIn(c, workerId));
}

/** Nightly: every worker who had any activity in the window or carries a performance flag. */
export async function evaluateAllPerformance() {
  const ids = await asService((c) => many<{ user_id: string }>(c,
    `select w.user_id from worker_profiles w
      where w.review_flag_source = 'performance'
         or exists (select 1 from worker_reliability_events e where e.worker_id = w.user_id and e.created_at > now() - make_interval(days => $1))
         or exists (select 1 from orders o where o.driver_id = w.user_id and o.delivered_at > now() - make_interval(days => $1))
         or exists (select 1 from farm_shifts s where s.worker_id = w.user_id and s.end_time > now() - make_interval(days => $1))`, [PERFORMANCE.windowDays]));
  let raised = 0, cleared = 0;
  for (const { user_id } of ids) {
    const r = await asService((c) => evaluatePerformanceIn(c, user_id));
    if (r?.flag === 'raised') raised++;
    if (r?.flag === 'cleared') cleared++;
  }
  return { evaluated: ids.length, raised, cleared };
}

export async function clearReviewFlag(adminId: string, workerId: string, p: { reason_code: string; note?: string | null }, ip: string) {
  const reason = requireReason('review_flag', p.reason_code);
  return asService(async (c) => {
    const w = await one<{ review_flagged_at: string | null; review_flag_reason: string | null; review_flag_source: string | null }>(c,
      'select review_flagged_at, review_flag_reason, review_flag_source from worker_profiles where user_id = $1 for update', [workerId]);
    if (!w) throw notFound('Worker');
    if (!w.review_flagged_at) throw conflict('This worker has no open review flag');
    await c.query('update worker_profiles set review_flagged_at = null, review_flag_reason = null, review_flag_source = null where user_id = $1', [workerId]);
    await adminAudit(c, { adminId, action: 'worker.review_flag_cleared', targetType: 'worker', targetId: workerId, reasonCode: reason, note: p.note,
      prev: { reason: w.review_flag_reason, source: w.review_flag_source }, next: { flagged: false }, ip });
    await notify(c, workerId, 'compliance', 'Review finished', 'Your profile review is closed. Thanks for your patience.', {});
    await evaluateIn(c, workerId);
    return { ok: true };
  }, adminId);
}

// ---------------------------------------------------------------------------
// Evidence snapshots
// ---------------------------------------------------------------------------
/** Copy everything tied to the incident as it is right now. Each part is stored with its own SHA-256 (append-only table). */
export async function snapshotEvidenceIn(c: Db, incidentId: string, actorId: string | null) {
  const i = await one<{ order_id: string | null; shift_id: string | null; reporter_id: string; subject_user_id: string | null }>(c,
    'select order_id, shift_id, reporter_id, subject_user_id from safety_incidents where id = $1', [incidentId]);
  if (!i) throw notFound('Incident');
  const people = [i.reporter_id, i.subject_user_id].filter((x): x is string => !!x);
  const parts: Record<EvidencePart, unknown> = {
    order: i.order_id ? {
      order: await one(c, `select o.*, ${geoJson('o.delivery_location')} as delivery_location from orders o where o.id = $1`, [i.order_id]),
      items: await many(c, 'select * from order_items where order_id = $1', [i.order_id]),
      events: await many(c, 'select * from order_events where order_id = $1 order by created_at', [i.order_id]),
    } : null,
    shift: i.shift_id ? {
      shift: await one(c, 'select * from farm_shifts where id = $1', [i.shift_id]),
      timecards: await many(c, 'select * from shift_timecards where shift_id = $1', [i.shift_id]),
    } : null,
    gps: {
      order_pings: i.order_id ? await many(c, `select worker_id, ${geoJson('location')} as location, accuracy_m, created_at from location_pings where order_id = $1 order by id`, [i.order_id]) : [],
      incident_location: await one(c, `select case when location is null then null else ${geoJson('location')} end as location, location_accuracy_m from safety_incidents where id = $1`, [incidentId]),
    },
    messages: await many(c,
      `select m.id, m.sender_id, m.body, m.upload_id, m.created_at from masked_messages m join masked_threads t on t.id = m.thread_id
        where ($1::uuid is not null and t.order_id = $1) or ($2::uuid is not null and t.shift_id = $2) order by m.created_at`, [i.order_id, i.shift_id]),
    photos: await many(c,
      `select u.id, u.kind, u.mime_type, u.sha256, u.created_at from uploads u
        where u.id in (select unnest(array[o.cooler_photo_upload_id, o.delivery_photo_upload_id]) from orders o where o.id = $1)
           or u.id in (select m.upload_id from masked_messages m join masked_threads t on t.id = m.thread_id
                        where m.upload_id is not null and (t.order_id = $1 or t.shift_id = $2))
           or u.id in (select unnest(d.evidence_upload_ids) from disputes d where d.order_id = $1 or d.shift_id = $2)`, [i.order_id, i.shift_id]),
    verification: {
      workers: await many(c,
        `select user_id, background_status, license_status, insurance_status, identity_status, vehicle_verified, farm_labor_approved, equipment_operator_approved,
                tier1_identity_verified, tier2_active_worker, tier3_trusted_worker, strike_count, review_flagged_at, review_flag_reason, last_selfie_verified_at
           from worker_profiles where user_id = any($1::uuid[])`, [people]),
      selfies: await many(c, 'select id, worker_id, status, reviewed_at, created_at from selfie_checks where worker_id = any($1::uuid[]) order by created_at desc limit 10', [people]),
      agreements: await many(c, 'select user_id, doc_key, version, accepted_at from user_legal_acceptances where user_id = any($1::uuid[])', [people]),
      accounts: await many(c, 'select id, is_suspended, suspended_at, suspension_reason from users where id = any($1::uuid[])', [people]),
    },
  };
  for (const part of EVIDENCE_PARTS) {
    const payload = parts[part];
    // Hashed over the stored jsonb text (canonical key order), so anyone can re-check it with sha256(payload::text).
    await c.query(`insert into incident_evidence_snapshots (incident_id, part, payload, sha256, captured_by)
                   values ($1, $2, $3::jsonb, encode(sha256(convert_to($3::jsonb::text, 'UTF8')), 'hex'), $4)`,
      [incidentId, part, JSON.stringify(payload ?? null), actorId]);
  }
  return { parts: EVIDENCE_PARTS.length };
}

/** After any incident is filed (SOS or report): snapshot the evidence and keep it for the incident retention class. */
export async function afterIncidentCreated(c: Db, incidentId: string, actorId: string | null) {
  await snapshotEvidenceIn(c, incidentId, actorId);
  await recordRetention(c, 'incident', incidentId);
  // New incidents start on hold (database default); the retention record mirrors it so nothing tied to it is purged.
  await c.query(`update data_retention_records r set litigation_hold = true, hold_reason = coalesce(r.hold_reason, i.litigation_hold_reason), hold_set_at = coalesce(r.hold_set_at, now())
                   from safety_incidents i where i.id = $1 and i.litigation_hold and r.entity_type = 'incident' and r.entity_id = i.id`, [incidentId]);
}

// ---------------------------------------------------------------------------
// Reports about another person
// ---------------------------------------------------------------------------
export type ReportSubject = 'driver' | 'customer' | 'farmer' | 'worker';

async function resolveSubject(c: Db, reporterId: string, p: { order_id?: string; shift_id?: string; subject: ReportSubject }) {
  if (p.order_id) {
    const o = await one<{ driver_id: string | null; customer_id: string; owner_id: string }>(c,
      'select o.driver_id, o.customer_id, f.owner_id from orders o join farms f on f.id = o.farm_id where o.id = $1', [p.order_id]);
    if (!o || ![o.driver_id, o.customer_id, o.owner_id].includes(reporterId)) throw forbidden('That order is not yours');
    const id = p.subject === 'driver' ? o.driver_id : p.subject === 'customer' ? o.customer_id : p.subject === 'farmer' ? o.owner_id : null;
    if (!id) throw invalid('Nobody in that role is on this order');
    return id;
  }
  if (p.shift_id) {
    const s = await one<{ worker_id: string | null; owner_id: string }>(c,
      'select s.worker_id, f.owner_id from farm_shifts s join farms f on f.id = s.farm_id where s.id = $1', [p.shift_id]);
    if (!s || ![s.worker_id, s.owner_id].includes(reporterId)) throw forbidden('That shift is not yours');
    const id = p.subject === 'worker' ? s.worker_id : p.subject === 'farmer' ? s.owner_id : null;
    if (!id) throw invalid('Nobody in that role is on this shift');
    return id;
  }
  throw invalid('Choose the order or shift this is about');
}

/**
 * A person reports someone they worked with. Severe kinds suspend the subject at once (when the policy is on)
 * pending a P1/P2 review; fraud, safety and damage reports flag the subject's profile. Evidence is snapshotted
 * and held before anyone is told.
 */
export async function reportIncident(reporterId: string, p: { kind: IncidentKind; subject: ReportSubject; order_id?: string; shift_id?: string; notes: string }, ip: string) {
  return asService(async (c) => {
    const subjectId = await resolveSubject(c, reporterId, p);
    if (subjectId === reporterId) throw invalid('You cannot report yourself');
    const row = await one<{ id: string; severity: Severity; response_due_at: string }>(c,
      `insert into safety_incidents (reporter_id, kind, order_id, shift_id, notes, subject_user_id) values ($1, $2, $3, $4, $5, $6)
       returning id, severity, response_due_at`, [reporterId, p.kind, p.order_id ?? null, p.shift_id ?? null, p.notes, subjectId]);
    const id = row!.id;
    await afterIncidentCreated(c, id, reporterId);

    const subject = await one<{ is_admin: boolean; is_suspended: boolean; worker: boolean }>(c,
      `select exists (select 1 from user_roles where user_id = $1 and role = 'admin') as is_admin, is_suspended,
              exists (select 1 from worker_profiles where user_id = $1) as worker from users where id = $1`, [subjectId]);
    const policy = await one<{ on: boolean }>(c, 'select auto_suspend_severe_reports as on from compliance_settings where id');
    let suspended = false;
    if (suspendsSubject(p.kind, row!.severity) && (policy?.on ?? true) && subject && !subject.is_admin && !subject.is_suspended) {
      await c.query(`update users set is_suspended = true, suspended_at = now(), suspension_reason = $2 where id = $1`,
        [subjectId, `Pending review of a ${p.kind.replace(/_/g, ' ')} report`]);
      await c.query('update sessions set revoked_at = now() where user_id = $1 and revoked_at is null', [subjectId]);
      await c.query('update worker_profiles set is_online = false where user_id = $1', [subjectId]);
      await c.query('update safety_incidents set subject_suspended = true where id = $1', [id]);
      await notify(c, subjectId, 'compliance', 'Account paused for review',
        'A report about a recent gig needs a safety review. Your account is paused until the team has looked at it, usually within an hour.', { incident_id: id });
      suspended = true;
    }
    if (subject?.worker && flagsSubject(p.kind)) {
      await c.query(`update worker_profiles set review_flagged_at = coalesce(review_flagged_at, now()),
                       review_flag_reason = coalesce(review_flag_reason, $2), review_flag_source = coalesce(review_flag_source, 'incident') where user_id = $1`,
        [subjectId, `${p.kind.replace(/_/g, ' ')} report`]);
    }
    if (subject?.worker) await evaluateIn(c, subjectId);

    const admins = await many<{ user_id: string }>(c, "select user_id from user_roles where role = 'admin'");
    await notifyMany(c, admins.map((a) => a.user_id), 'safety_sos', `${row!.severity} incident: ${p.kind.replace(/_/g, ' ')}`,
      `Respond by ${new Date(row!.response_due_at).toISOString()}.${suspended ? ' The reported account was paused pending review.' : ''}`, { incident_id: id });
    await notify(c, reporterId, 'safety_sos', 'Report received', 'Thanks for telling us. The safety team will follow up.', { incident_id: id });
    await audit(c, reporterId, 'safety.report', 'safety_incident', id, { kind: p.kind, severity: row!.severity, subject_suspended: suspended }, ip);
    return { incident_id: id, severity: row!.severity, response_due_at: row!.response_due_at };
  }, reporterId);
}

// ---------------------------------------------------------------------------
// Admin: severity, holds, evidence
// ---------------------------------------------------------------------------
export async function setIncidentSeverity(adminId: string, incidentId: string, severity: Severity, p: { reason_code: string; note?: string | null }, ip: string) {
  const reason = requireReason('incident_severity', p.reason_code);
  return asService(async (c) => {
    const i = await one<{ severity: Severity }>(c, 'select severity from safety_incidents where id = $1 for update', [incidentId]);
    if (!i) throw notFound('Incident');
    // Deadline counted from when the incident was filed (in SQL, to keep its microseconds).
    const r = await one<{ due: Date }>(c, `update safety_incidents set severity = $2, response_due_at = created_at + make_interval(mins => $3), severity_set_by = $4
                                             where id = $1 returning response_due_at as due`, [incidentId, severity, RESPONSE_MINUTES[severity], adminId]);
    const due = new Date(r!.due);
    await adminAudit(c, { adminId, action: 'safety.severity_set', targetType: 'safety_incident', targetId: incidentId, reasonCode: reason, note: p.note,
      prev: { severity: i.severity }, next: { severity, response_due_at: due.toISOString() }, ip });
    return { severity, response_due_at: due.toISOString() };
  }, adminId);
}

export async function setIncidentHold(adminId: string, incidentId: string, hold: boolean, p: { reason_code: string; note?: string | null }, ip: string) {
  const reason = requireReason('litigation_hold', p.reason_code);
  return asService(async (c) => {
    const i = await one<{ litigation_hold: boolean }>(c, 'select litigation_hold from safety_incidents where id = $1 for update', [incidentId]);
    if (!i) throw notFound('Incident');
    await c.query(`update safety_incidents set litigation_hold = $2, litigation_hold_at = case when $2 then now() else litigation_hold_at end,
                     litigation_hold_by = $3, litigation_hold_reason = $4 where id = $1`, [incidentId, hold, adminId, [reason, p.note].filter(Boolean).join(': ')]);
    // The incident's retention record carries the same hold so purging stays blocked.
    await c.query(`update data_retention_records set litigation_hold = $2, hold_reason = $3, hold_set_by = $4, hold_set_at = now()
                    where entity_type = 'incident' and entity_id = $1`, [incidentId, hold, reason, adminId]);
    await adminAudit(c, { adminId, action: hold ? 'legal.hold_set' : 'legal.hold_released', targetType: 'safety_incident', targetId: incidentId, reasonCode: reason, note: p.note,
      prev: { litigation_hold: i.litigation_hold }, next: { litigation_hold: hold }, ip });
    return { litigation_hold: hold };
  }, adminId);
}

export async function snapshotEvidence(adminId: string, incidentId: string, ip: string) {
  return asService(async (c) => {
    const out = await snapshotEvidenceIn(c, incidentId, adminId);
    await adminAudit(c, { adminId, action: 'safety.evidence_snapshot', targetType: 'safety_incident', targetId: incidentId, prev: null, next: out, ip });
    return out;
  }, adminId);
}

export async function incidentDetail(incidentId: string) {
  return asService(async (c) => {
    const incident = await one(c,
      `select i.id, i.kind, i.severity, i.status, i.response_due_at, i.order_id, i.shift_id, i.notes, i.created_at, i.acknowledged_at, i.resolved_at,
              i.litigation_hold, i.litigation_hold_at, i.litigation_hold_reason, i.subject_user_id, i.subject_suspended,
              r.full_name as reporter_name, s.full_name as subject_name, s.is_suspended as subject_is_suspended
         from safety_incidents i join users r on r.id = i.reporter_id left join users s on s.id = i.subject_user_id where i.id = $1`, [incidentId]);
    if (!incident) throw notFound('Incident');
    const evidence = await many(c, 'select id, part, sha256, captured_at, captured_by, payload from incident_evidence_snapshots where incident_id = $1 order by captured_at, part', [incidentId]);
    return { incident, evidence };
  });
}

export async function autoSuspendPolicy() {
  return asService(async (c) => (await one<{ on: boolean }>(c, 'select auto_suspend_severe_reports as on from compliance_settings where id'))?.on ?? true);
}

/** Whether severe reports (fraud, theft, threats, tampering, severe safety) pause the reported account before review. */
export async function setAutoSuspendPolicy(adminId: string, on: boolean, p: { reason_code: string; note?: string | null }, ip: string) {
  const reason = requireReason('legal_policy', p.reason_code);
  return asService(async (c) => {
    const before = await one<{ on: boolean }>(c, 'select auto_suspend_severe_reports as on from compliance_settings where id for update');
    await c.query('update compliance_settings set auto_suspend_severe_reports = $1, updated_by = $2, updated_at = now() where id', [on, adminId]);
    await adminAudit(c, { adminId, action: 'policy.auto_suspend_set', targetType: 'compliance_settings', targetId: 'auto_suspend_severe_reports', reasonCode: reason, note: p.note,
      prev: { auto_suspend_severe_reports: before?.on ?? true }, next: { auto_suspend_severe_reports: on }, ip });
    return { auto_suspend_severe_reports: on };
  }, adminId);
}
