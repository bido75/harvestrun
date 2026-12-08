// Trust & safety: selfie re-verification, the rural SOS button, two-way ratings with tags,
// and the admin actions behind them.
import { RATING_TAGS, type RatingTarget } from '@/domain/ratings';
import { asService, geoJson, many, one, point } from '../db';
import { env } from '../env';
import { conflict, forbidden, invalid, notFound } from '../errors';
import { audit, log } from '../http';
import { sendSms } from '../providers/messaging';
import { notify, notifyMany } from './notify';
import { assertOwnUpload } from './uploads';
import { afterIncidentCreated } from './incidents';
import { evaluateIn } from './worker-gates';

// ---------------------------------------------------------------------------
// Selfie check: a live selfie is reviewed by an admin; approval clears the gate.
// ---------------------------------------------------------------------------
export async function submitSelfie(userId: string, uploadId: string) {
  return asService(async (c) => {
    await assertOwnUpload(c, userId, uploadId, ['selfie']);
    const w = await one<{ next_selfie_required: boolean; last_selfie_verified_at: string | null }>(c,
      'select next_selfie_required, last_selfie_verified_at from worker_profiles where user_id = $1', [userId]);
    if (!w) throw invalid('Finish gig worker onboarding first');
    const pending = await one(c, "select 1 from selfie_checks where worker_id = $1 and status = 'pending'", [userId]);
    if (pending) throw conflict('Your last selfie is still being reviewed');
    const reason = !w.last_selfie_verified_at ? 'initial' : w.next_selfie_required ? 'gig_count' : 'manual';
    const row = await one<{ id: string }>(c, 'insert into selfie_checks (worker_id, upload_id, reason) values ($1, $2, $3) returning id', [userId, uploadId, reason]);
    const admins = await many<{ user_id: string }>(c, "select user_id from user_roles where role = 'admin'");
    await notifyMany(c, admins.map((a) => a.user_id), 'admin_queue', 'Selfie to review', 'A gig worker submitted a selfie check.', { selfie_check_id: row!.id });
    return { id: row!.id, status: 'pending', reason };
  }, userId);
}

export async function mySelfieStatus(userId: string) {
  return asService((c) => one(c,
    `select w.next_selfie_required, w.last_selfie_verified_at, w.completed_gigs,
            (select json_build_object('id', s.id, 'status', s.status, 'note', s.note, 'created_at', s.created_at)
               from selfie_checks s where s.worker_id = w.user_id order by s.created_at desc limit 1) as latest
       from worker_profiles w where w.user_id = $1`, [userId]));
}

export async function reviewSelfie(adminId: string, checkId: string, approve: boolean, note: string | null, ip: string) {
  return asService(async (c) => {
    const s = await one<{ worker_id: string; status: string; reason: string; upload_id: string }>(c, 'select worker_id, status, reason, upload_id from selfie_checks where id = $1 for update', [checkId]);
    if (!s) throw notFound('Selfie check');
    if (s.status !== 'pending') throw conflict('Already reviewed');
    await c.query('update selfie_checks set status = $2, reviewed_by = $3, reviewed_at = now(), note = $4 where id = $1',
      [checkId, approve ? 'approved' : 'rejected', adminId, note]);
    if (s.reason === 'avatar_change') {
      // A cleared worker's new pass portrait. Approval swaps it in; rejection keeps the old one and doesn't take them offline.
      if (approve) {
        await c.query('update users set avatar_upload_id = $2, pending_avatar_upload_id = null, updated_at = now() where id = $1 and pending_avatar_upload_id = $2', [s.worker_id, s.upload_id]);
        await c.query('update worker_profiles set last_selfie_verified_at = now() where user_id = $1', [s.worker_id]);
        await notify(c, s.worker_id, 'compliance', 'New pass photo approved', 'Your Verified Independent Partner Pass now shows your new photo.', {});
      } else {
        await c.query('update users set pending_avatar_upload_id = null, updated_at = now() where id = $1 and pending_avatar_upload_id = $2', [s.worker_id, s.upload_id]);
        await notify(c, s.worker_id, 'compliance', 'New pass photo not accepted', note ?? 'Take a clear, well-lit live selfie of your face.', {});
      }
    } else if (approve) {
      await c.query('update worker_profiles set next_selfie_required = false, last_selfie_verified_at = now() where user_id = $1', [s.worker_id]);
      await notify(c, s.worker_id, 'compliance', 'Selfie approved', 'You can go online again.', {});
    } else {
      await c.query('update worker_profiles set next_selfie_required = true, is_online = false where user_id = $1', [s.worker_id]);
      await notify(c, s.worker_id, 'selfie_required', 'Selfie not accepted', note ?? 'Please take a clear, well-lit selfie of your face.', {});
    }
    await audit(c, adminId, approve ? 'selfie.approved' : 'selfie.rejected', 'selfie_check', checkId, { worker_id: s.worker_id }, ip);
    await evaluateIn(c, s.worker_id);
    return { status: approve ? 'approved' : 'rejected' };
  }, adminId);
}

// ---------------------------------------------------------------------------
// SOS: one tap shares GPS + farm address with safety ops and the emergency contact.
// The app opens the 911 dialer itself; the server never places emergency calls.
// ---------------------------------------------------------------------------
export interface SosInput {
  lat?: number; lng?: number; accuracy_m?: number;
  order_id?: string; shift_id?: string;
  kind?: 'sos' | 'injury' | 'harassment' | 'vehicle' | 'animal' | 'weather' | 'other';
  notes?: string | null;
}

export async function sos(userId: string, p: SosInput, ip: string) {
  const info = await asService(async (c) => {
    let farmAddress: string | null = null;
    if (p.order_id) {
      const o = await one<{ address: string; ok: boolean }>(c,
        'select f.address, ($2 in (o.driver_id, o.customer_id, f.owner_id)) as ok from orders o join farms f on f.id = o.farm_id where o.id = $1', [p.order_id, userId]);
      if (!o?.ok) throw forbidden('That order is not yours');
      farmAddress = o.address;
    } else if (p.shift_id) {
      const s = await one<{ address: string; ok: boolean }>(c,
        'select f.address, ($2 in (s.worker_id, f.owner_id)) as ok from farm_shifts s join farms f on f.id = s.farm_id where s.id = $1', [p.shift_id, userId]);
      if (!s?.ok) throw forbidden('That shift is not yours');
      farmAddress = s.address;
    }
    // Fall back to the worker's last known GPS when the phone could not get a fix.
    const last = p.lat == null ? await one<{ loc: { lat: number; lng: number } | null }>(c,
      `select case when current_location is null then null else ${geoJson('current_location')} end as loc from worker_profiles where user_id = $1`, [userId]) : null;
    const loc = p.lat != null && p.lng != null ? { lat: p.lat, lng: p.lng } : last?.loc ?? null;
    const row = await one<{ id: string }>(c,
      `insert into safety_incidents (reporter_id, kind, order_id, shift_id, location, location_accuracy_m, farm_address, notes)
       values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
      [userId, p.kind ?? 'sos', p.order_id ?? null, p.shift_id ?? null, loc ? point(loc.lng, loc.lat) : null, p.accuracy_m ?? null, farmAddress, p.notes ?? null]);
    const u = await one<{ full_name: string; phone: string | null; ec_name: string | null; ec_phone: string | null }>(c,
      `select u.full_name, u.phone, w.emergency_contact_name as ec_name, w.emergency_contact_phone as ec_phone
         from users u left join worker_profiles w on w.user_id = u.id where u.id = $1`, [userId]);
    const admins = await many<{ user_id: string }>(c, "select user_id from user_roles where role = 'admin'");
    await notifyMany(c, admins.map((a) => a.user_id), 'safety_sos', 'SOS from the field', `${u?.full_name ?? 'A user'} needs help${farmAddress ? ` near ${farmAddress}` : ''}.`, { incident_id: row!.id });
    await afterIncidentCreated(c, row!.id, userId);
    await audit(c, userId, 'safety.sos', 'safety_incident', row!.id, { kind: p.kind ?? 'sos' }, ip);
    return { id: row!.id, loc, farmAddress, user: u };
  }, userId);

  const where = info.loc ? `https://maps.google.com/?q=${info.loc.lat.toFixed(5)},${info.loc.lng.toFixed(5)}` : 'location unavailable';
  const name = info.user?.full_name ?? 'A HarvestRun worker';
  const text = `HarvestRun SOS: ${name} pressed the emergency button. Location: ${where}${info.farmAddress ? `. Farm: ${info.farmAddress}` : ''}. Call 911 if they cannot be reached.`;
  // SMS go out after the incident is saved, so a Twilio outage never loses the report.
  const [contact, ops] = await Promise.all([
    info.user?.ec_phone ? sendSms(info.user.ec_phone, text) : Promise.resolve('skipped' as const),
    env.safetyOpsPhone ? sendSms(env.safetyOpsPhone, `${text} Reporter phone: ${info.user?.phone ?? 'none'}`) : Promise.resolve('skipped' as const),
  ]);
  await asService((c) => c.query('update safety_incidents set emergency_contact_notified = $2 where id = $1', [info.id, contact]));
  if (ops !== 'sent') log('warn', { msg: 'safety ops SMS not sent', status: ops, incident_id: info.id });
  return {
    incident_id: info.id, emergency_number: '911',
    emergency_contact_notified: contact, safety_ops_notified: ops === 'sent' ? 'sms' : 'in_app',
    shared: { location: info.loc, farm_address: info.farmAddress },
  };
}

export async function updateIncident(adminId: string, incidentId: string, action: 'acknowledge' | 'resolve', note: string | null, ip: string) {
  return asService(async (c) => {
    const i = await one<{ status: string; reporter_id: string }>(c, 'select status, reporter_id from safety_incidents where id = $1 for update', [incidentId]);
    if (!i) throw notFound('Incident');
    if (i.status === 'resolved') throw conflict('Already resolved');
    if (action === 'acknowledge') {
      await c.query("update safety_incidents set status = 'acknowledged', acknowledged_by = $2, acknowledged_at = now() where id = $1", [incidentId, adminId]);
      await notify(c, i.reporter_id, 'safety_sos', 'Safety team is on it', 'We saw your alert and are reaching out now.', { incident_id: incidentId });
    } else {
      await c.query(`update safety_incidents set status = 'resolved', resolved_by = $2, resolved_at = now(), resolution_note = $3,
                       acknowledged_by = coalesce(acknowledged_by, $2), acknowledged_at = coalesce(acknowledged_at, now()) where id = $1`, [incidentId, adminId, note]);
    }
    await audit(c, adminId, `safety.${action}`, 'safety_incident', incidentId, {}, ip);
    return { status: action === 'acknowledge' ? 'acknowledged' : 'resolved' };
  }, adminId);
}

export async function adjustStrikes(adminId: string, workerId: string, strikes: number, note: string | null, ip: string) {
  return asService(async (c) => {
    const r = await one(c, 'update worker_profiles set strike_count = $2 where user_id = $1 returning user_id', [workerId, strikes]);
    if (!r) throw notFound('Worker');
    await audit(c, adminId, 'worker.strikes_set', 'user', workerId, { strikes, note }, ip);
    return { strike_count: strikes };
  }, adminId);
}

// ---------------------------------------------------------------------------
// Two-way ratings: customers rate farm + driver; drivers rate farm + customer; farms rate driver + customer.
// ---------------------------------------------------------------------------
export async function rate(userId: string, orderId: string, r: { target_type: RatingTarget; rating: number; comment?: string | null; tags?: string[] }) {
  const tags = [...new Set((r.tags ?? []).filter((t) => (RATING_TAGS[r.target_type] as readonly string[]).includes(t)))];
  return asService(async (c) => {
    const o = await one<{ customer_id: string; driver_id: string | null; owner_id: string; farm_id: string; status: string }>(c,
      'select o.customer_id, o.driver_id, f.owner_id, o.farm_id, o.status from orders o join farms f on f.id = o.farm_id where o.id = $1', [orderId]);
    if (!o) throw notFound('Order');
    const as = userId === o.customer_id ? 'customer' : userId === o.driver_id ? 'driver' : userId === o.owner_id ? 'farm' : null;
    if (!as) throw notFound('Order');
    if (!['delivered', 'disputed', 'refunded'].includes(o.status)) throw conflict('You can rate after delivery');
    const allowed: Record<string, RatingTarget[]> = { customer: ['farm', 'worker'], driver: ['farm', 'customer'], farm: ['worker', 'customer'] };
    if (!allowed[as].includes(r.target_type)) throw invalid(`You cannot rate the ${r.target_type} on this order`);
    const target = r.target_type === 'farm' ? o.farm_id : r.target_type === 'worker' ? o.driver_id : o.customer_id;
    if (!target) throw invalid('No driver on this order');
    await c.query(`insert into reviews (order_id, author_id, target_type, target_id, rating, comment, tags) values ($1,$2,$3,$4,$5,$6,$7)
                   on conflict (order_id, author_id, target_type) do update set rating = excluded.rating, comment = excluded.comment, tags = excluded.tags`,
      [orderId, userId, r.target_type, target, r.rating, r.comment ?? null, tags]);
    if (r.target_type === 'worker') {
      await c.query(`update worker_profiles w set rating = sub.avg, rating_count = sub.n
                       from (select round(avg(rating)::numeric, 2) avg, count(*)::int n from reviews where target_type = 'worker' and target_id = $1) sub
                      where w.user_id = $1`, [target]);
    }
    if (r.target_type === 'customer') {
      await c.query(`update users u set customer_rating = sub.avg, customer_rating_count = sub.n
                       from (select round(avg(rating)::numeric, 2) avg, count(*)::int n from reviews where target_type = 'customer' and target_id = $1) sub
                      where u.id = $1`, [target]);
    }
    return { ok: true, as, tags };
  }, userId);
}
