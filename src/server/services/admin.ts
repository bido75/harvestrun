// Admin console: review queues (compliance, cooler, farm labor, background), live operations, disputes, users.
import { asService, many, one } from '../db';
import { conflict, invalid, notFound } from '../errors';
import { audit } from '../http';
import { notify } from './notify';
import { recomputeFarmOnboarding } from './onboarding';

export async function queues() {
  return asService(async (c) => ({
    compliance: await many(c,
      `select d.*, f.name as farm_name, f.usda_inspection_number from farm_compliance_docs d join farms f on f.id = d.farm_id
        where d.status = 'pending' order by d.created_at`),
    coolers: await many(c,
      `select w.user_id, u.full_name, w.vehicle_type, w.vehicle_description, w.cooler_upload_id,
              ai.verdict as ai_verdict, ai.source as ai_source, ai.warnings as ai_warnings
         from worker_profiles w join users u on u.id = w.user_id
         left join lateral (
           select l.output->>'verdict' as verdict, l.source,
                  array(select jsonb_array_elements_text(coalesce(l.output->'result'->'warnings', '[]'))) as warnings
             from ai_decision_logs l
            where l.feature = 'equipment_inspection' and l.input_summary->>'upload_id' = w.cooler_upload_id::text
            order by l.created_at desc limit 1) ai on true
        where w.cooler_status = 'pending' order by u.full_name`),
    labor: await many(c,
      `select w.user_id, u.full_name, w.vehicle_type, w.labor_safety_ack_at from worker_profiles w join users u on u.id = w.user_id where w.labor_status = 'pending'`),
    // Only Checkr reports that came back "consider" need a person (individualized assessment).
    background: await many(c,
      `select w.user_id, u.full_name, u.email, w.vehicle_type, w.checkr_report_id, w.checkr_result, w.checkr_adjudication, w.background_updated_at
         from worker_profiles w join users u on u.id = w.user_id where w.background_status = 'consider' and w.checkr_report_id is not null order by w.background_updated_at`),
    farms: await many(c,
      `select f.id, f.name, f.onboarding_status, f.onboarding_note, f.fsma_compliant, f.wps_attested, f.inspection_verified_at, u.full_name as owner_name,
              (select json_agg(json_build_object('id', d.id, 'doc_type', d.doc_type, 'status', d.status, 'expires_at', d.expires_at) order by d.created_at)
                 from farm_compliance_docs d where d.farm_id = f.id) as docs
         from farms f join users u on u.id = f.owner_id where f.onboarding_status in ('pending_docs', 'under_review') order by f.created_at`),
    disputes: await many(c,
      `select d.*, u.full_name as reporter_name, o.captured_amount_cents, o.refunded_amount_cents, f.name as farm_name
         from disputes d join users u on u.id = d.reporter_id left join orders o on o.id = d.order_id left join farms f on f.id = o.farm_id
        where d.status in ('open', 'investigating') order by d.created_at`),
    selfies: await many(c,
      `select s.id, s.worker_id, s.upload_id, s.reason, s.created_at, u.full_name, w.completed_gigs, w.last_selfie_verified_at
         from selfie_checks s join users u on u.id = s.worker_id join worker_profiles w on w.user_id = s.worker_id
        where s.status = 'pending' order by s.created_at`),
    incidents: await many(c,
      `select i.id, i.kind, i.status, i.order_id, i.shift_id, i.farm_address, i.notes, i.emergency_contact_notified, i.created_at, i.acknowledged_at,
              case when i.location is null then null else json_build_object('lat', st_y(i.location::geometry), 'lng', st_x(i.location::geometry)) end as location,
              u.full_name as reporter_name, u.phone as reporter_phone
         from safety_incidents i join users u on u.id = i.reporter_id where i.status <> 'resolved' order by i.created_at desc`),
    strikes: await many(c,
      `select w.user_id, u.full_name, w.strike_count, w.is_online, w.rating, w.completed_gigs,
              (select count(*)::int from order_events e where e.type in ('claim_expired_redispatched', 'pickup_late_redispatched')
                 and e.data->>'previous_driver' = w.user_id::text and e.created_at > now() - interval '30 days') as redispatches_30d
         from worker_profiles w join users u on u.id = w.user_id where w.strike_count > 0 order by w.strike_count desc limit 100`),
    batches: await many(c,
      `select b.id, b.status, b.driver_id, u.full_name as driver_name, cardinality(b.order_ids) as orders, b.total_miles::float8 as total_miles,
              b.total_minutes, b.max_cold_chain_transit_min, b.total_payout_cents, b.vehicle_required, b.needs_cooler, b.scheduled_window_start, b.created_at
         from batch_routes b left join users u on u.id = b.driver_id where b.status in ('forming', 'assigned', 'in_progress') order by b.created_at desc limit 50`),
  }));
}

export async function reviewComplianceDoc(adminId: string, docId: string, approve: boolean, notes: string | null, ip: string) {
  return asService(async (c) => {
    const d = await one<{ farm_id: string; doc_type: string; inspection_number: string | null; status: string }>(c, 'select * from farm_compliance_docs where id = $1 for update', [docId]);
    if (!d) throw notFound('Document');
    if (d.status !== 'pending') throw conflict('Already reviewed');
    await c.query('update farm_compliance_docs set status = $2, reviewer_id = $3, reviewed_at = now(), review_notes = $4 where id = $1',
      [docId, approve ? 'approved' : 'rejected', adminId, notes]);
    if (approve && ['usda_grant_of_inspection', 'state_meat_inspection'].includes(d.doc_type)) {
      await c.query('update farms set usda_inspection_number = $2, inspection_verified_at = now(), updated_at = now() where id = $1', [d.farm_id, d.inspection_number]);
    }
    if (approve && d.doc_type === 'cold_storage') await c.query('update farms set cold_storage_attested_at = coalesce(cold_storage_attested_at, now()) where id = $1', [d.farm_id]);
    if (approve && d.doc_type === 'fsma_attestation') await c.query('update farms set fsma_attested_at = coalesce(fsma_attested_at, now()) where id = $1', [d.farm_id]);
    const f = await one<{ owner_id: string }>(c, 'select owner_id from farms where id = $1', [d.farm_id]);
    await notify(c, f!.owner_id, 'compliance', approve ? 'Document approved' : 'Document rejected',
      `${d.doc_type.replace(/_/g, ' ')}${notes ? `: ${notes}` : ''}`, { farm_id: d.farm_id });
    await audit(c, adminId, approve ? 'compliance.approve' : 'compliance.reject', 'farm_compliance_doc', docId, { notes }, ip);
    return { onboarding_status: await recomputeFarmOnboarding(c, d.farm_id) };
  }, adminId);
}

/** Reject a farm outright (fraud, out of area), or lift a rejection so the automatic gate applies again. */
export async function reviewFarm(adminId: string, farmId: string, decision: 'reject' | 'reopen', note: string | null, ip: string) {
  return asService(async (c) => {
    const f = await one<{ owner_id: string; name: string }>(c, 'select owner_id, name from farms where id = $1 for update', [farmId]);
    if (!f) throw notFound('Farm');
    if (decision === 'reject') {
      await c.query("update farms set onboarding_status = 'rejected', onboarding_note = $2, updated_at = now() where id = $1", [farmId, note]);
      await notify(c, f.owner_id, 'compliance', 'Farm application declined', note ?? 'Contact HarvestRun support for details.', { farm_id: farmId });
    } else {
      await c.query("update farms set onboarding_status = 'pending_docs', onboarding_note = $2, updated_at = now() where id = $1", [farmId, note]);
    }
    await audit(c, adminId, `farm.${decision}`, 'farm', farmId, { note }, ip);
    return { onboarding_status: decision === 'reject' ? 'rejected' : await recomputeFarmOnboarding(c, farmId) };
  }, adminId);
}

export async function reviewWorker(adminId: string, workerId: string, field: 'cooler' | 'labor' | 'background', decision: 'approved' | 'rejected' | 'clear' | 'consider', ip: string) {
  return asService(async (c) => {
    const w = await one(c, 'select 1 from worker_profiles where user_id = $1 for update', [workerId]);
    if (!w) throw notFound('Worker');
    if (field === 'cooler') {
      if (!['approved', 'rejected'].includes(decision)) throw invalid('Approve or reject');
      await c.query(`update worker_profiles set cooler_status = $2, has_insulated_cooler = $3, cooler_verified_at = case when $3 then now() else null end where user_id = $1`,
        [workerId, decision, decision === 'approved']);
    } else if (field === 'labor') {
      if (!['approved', 'rejected'].includes(decision)) throw invalid('Approve or reject');
      await c.query('update worker_profiles set labor_status = $2, farm_labor_approved = $3 where user_id = $1', [workerId, decision, decision === 'approved']);
    } else {
      // Background checks only come from Checkr. An admin can only adjudicate a Checkr report that came
      // back "consider": 'clear' engages the worker after individualized assessment; 'consider' keeps them
      // blocked, and the adverse action itself is started in the Checkr dashboard (Checkr sends the FCRA notices).
      if (!['clear', 'consider'].includes(decision)) throw invalid('Use clear or consider');
      const r = await one<{ background_status: string; checkr_report_id: string | null }>(c, 'select background_status, checkr_report_id from worker_profiles where user_id = $1', [workerId]);
      if (!r?.checkr_report_id || r.background_status !== 'consider') {
        throw conflict('Only a Checkr report marked "consider" can be adjudicated here. Clear results come from Checkr automatically.');
      }
      await c.query(`update worker_profiles set background_status = $2, checkr_adjudication = $3, background_updated_at = now(),
                       is_online = case when $2 = 'clear' then is_online else false end where user_id = $1`,
        [workerId, decision, decision === 'clear' ? 'engaged' : 'pre_adverse_action']);
    }
    const label = { cooler: 'Cooler verification', labor: 'Farm Labor', background: 'Background check' }[field];
    await notify(c, workerId, 'verification', `${label}: ${decision}`, decision === 'approved' || decision === 'clear' ? 'You are all set.' : 'Contact support for details.', {});
    await audit(c, adminId, `worker.${field}.${decision}`, 'user', workerId, {}, ip);
  }, adminId);
}

export async function liveBoard() {
  return asService(async (c) => ({
    orders: await many(c,
      `select o.id, o.status, o.mode, o.created_at, o.claim_expires_at, o.captured_amount_cents, o.authorized_amount_cents, f.name as farm_name,
              cu.full_name as customer_name, dr.full_name as driver_name
         from orders o join farms f on f.id = o.farm_id join users cu on cu.id = o.customer_id left join users dr on dr.id = o.driver_id
        where o.status in ('pending','preparing','ready_for_pickup','in_transit','disputed') or o.created_at > now() - interval '2 days'
        order by o.created_at desc limit 200`),
    shifts: await many(c,
      `select s.id, s.title, s.status, s.start_time, s.end_time, f.name as farm_name, u.full_name as worker_name
         from farm_shifts s join farms f on f.id = s.farm_id left join users u on u.id = s.worker_id
        where s.status in ('open','claimed','in_progress','pending_approval') order by s.start_time limit 200`),
    ledger: await one(c,
      `select coalesce(sum(amount_cents) filter (where user_id is null), 0)::int as platform_net_cents,
              coalesce(sum(amount_cents) filter (where user_id is not null and status = 'pending'), 0)::int as owed_pending_cents,
              coalesce(sum(amount_cents) filter (where user_id is not null and status = 'settled'), 0)::int as paid_out_cents
         from payout_ledger where created_at > now() - interval '30 days'`),
    failed_transfers: await many(c, `select id, user_id, kind, amount_cents, last_error from payout_ledger where status = 'pending' and last_error is not null order by created_at limit 50`),
  }));
}

export async function users(q: string) {
  return asService((c) => many(c,
    `select u.id, u.email, u.full_name, u.is_suspended, u.created_at, array_agg(r.role order by r.role) as roles
       from users u left join user_roles r on r.user_id = u.id
      where $1 = '' or u.email ilike '%' || $1 || '%' or u.full_name ilike '%' || $1 || '%'
      group by u.id order by u.created_at desc limit 100`, [q]));
}

export async function setSuspended(adminId: string, userId: string, suspended: boolean, ip: string) {
  return asService(async (c) => {
    await c.query('update users set is_suspended = $2 where id = $1', [userId, suspended]);
    if (suspended) {
      await c.query('update sessions set revoked_at = now() where user_id = $1 and revoked_at is null', [userId]);
      await c.query('update worker_profiles set is_online = false where user_id = $1', [userId]);
    }
    await audit(c, adminId, suspended ? 'user.suspend' : 'user.unsuspend', 'user', userId, {}, ip);
  }, adminId);
}

export async function auditLog(entityType?: string, entityId?: string) {
  return asService((c) => many(c,
    `select a.*, u.full_name as actor_name from audit_log a left join users u on u.id = a.actor_id
      where ($1::text is null or a.entity_type = $1) and ($2::text is null or a.entity_id = $2) order by a.id desc limit 200`,
    [entityType ?? null, entityId ?? null]));
}
