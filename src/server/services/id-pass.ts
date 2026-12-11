// Digital ID Pass: the holder's own pass (opened by tapping the avatar), a fresh 60-second QR token, and the
// server-side check a farmer, worker, customer or admin runs when they scan someone else's pass.
// Gates come from existing records: Checkr status, licence and insurance review, Stripe Connect payouts,
// farm compliance approval and liability insurance, and live-animal ownership from bill-of-sale orders.
import {
  badgeId, checkTokenTime, customerGate, displayName, farmBadges, farmGate, ID_LABELS, PASS_REFRESH_S, PASS_ROLES, PASS_SUBTITLES, PASS_TITLES,
  parseBadgeId, workerCapabilities, workerGate, type PassRole, type Ring,
} from '@/domain/id-pass';
import type { UserRole } from '@/domain/types';
import { asService, asUser, many, one, point, type Db } from '../db';
import { forbidden, HttpError } from '../errors';
import { mintPassToken, readPassToken } from '../id-pass-token';
import * as pay from '../providers/payments';
import { backgroundAfterGigs } from './worker-gates';

const today = () => new Date().toISOString().slice(0, 10);
const ACTIVE_ORDER = `('pending', 'preparing', 'substitution_pending', 'ready_for_pickup', 'in_transit')`;

interface UserRow {
  id: string; full_name: string; badge_number: number; avatar_upload_id: string | null; pending_avatar_upload_id: string | null;
  email_verified_at: string | null; is_suspended: boolean; stripe_payouts_enabled: boolean; deleted_at: string | null;
}

async function userRow(c: Db, userId: string) {
  return one<UserRow>(c, `select id, full_name, badge_number, avatar_upload_id, pending_avatar_upload_id, email_verified_at, is_suspended,
    stripe_payouts_enabled, deleted_at from users where id = $1`, [userId]);
}

async function primaryFarm(c: Db, ownerId: string, farmId?: string) {
  return one<{
    id: string; name: string; address: string; badge_number: number; usda_inspection_number: string | null; inspection_verified_at: string | null;
    fsma_attested_at: string | null; wps_attested_at: string | null; onboarding_status: string; suspended_at: string | null; is_active: boolean;
    operating_hours: string | null; ins_expires: string | null; ins_approved: boolean; custom_exempt: boolean;
  }>(c,
    `select f.id, f.name, f.address, f.badge_number, f.usda_inspection_number, f.inspection_verified_at, f.fsma_attested_at, f.wps_attested_at,
            f.onboarding_status, f.suspended_at, f.is_active, f.operating_hours,
            (select d.expires_at::text from farm_compliance_docs d where d.farm_id = f.id and d.doc_type = 'liability_insurance' and d.status = 'approved'
              order by d.expires_at desc nulls first limit 1) as ins_expires,
            exists (select 1 from farm_compliance_docs d where d.farm_id = f.id and d.doc_type = 'liability_insurance' and d.status = 'approved') as ins_approved,
            exists (select 1 from livestock_animals la where la.farm_id = f.id and la.slaughter_path = 'custom_exempt') as custom_exempt
       from farms f where f.owner_id = $1 and ($2::uuid is null or f.id = $2)
      order by (f.onboarding_status = 'approved') desc, f.created_at limit 1`, [ownerId, farmId ?? null]);
}

async function workerRow(c: Db, userId: string) {
  return one<{
    background_status: string; background_updated_at: string | null; license_status: string; license_expires_at: string | null; insurance_status: string;
    insurance_expires_at: string | null; driving_suspended_at: string | null; has_insulated_cooler: boolean; farm_labor_approved: boolean; vehicle_type: string;
    vehicle_verified: boolean; vehicle_make: string | null; vehicle_model: string | null; vehicle_year: number | null; rating: number; rating_count: number; completed_gigs: number;
  }>(c, `select background_status, background_updated_at, license_status, license_expires_at::text, insurance_status, insurance_expires_at::text, driving_suspended_at,
           has_insulated_cooler, farm_labor_approved, vehicle_type, vehicle_verified, vehicle_make, vehicle_model, vehicle_year, rating, rating_count, completed_gigs
      from worker_profiles where user_id = $1`, [userId]);
}

/** Live animals the customer owns under a signed bill of sale that haven't been delivered yet. */
async function ownership(c: Db, customerId: string, farmOwnerId?: string) {
  return many<{ ear_tag: string; species: string; breed: string; farm_name: string; order_number: number; fulfillment: string; status: string }>(c,
    `select la.ear_tag, la.species, la.breed, f.name as farm_name, o.order_number, o.livestock_fulfillment as fulfillment, la.status
       from livestock_animals la join orders o on o.id = la.reserved_order_id join farms f on f.id = o.farm_id
      where o.customer_id = $1 and o.bill_of_sale is not null and o.status in ${ACTIVE_ORDER}
        and ($2::uuid is null or f.owner_id = $2)
      order by o.created_at, la.ear_tag`, [customerId, farmOwnerId ?? null]);
}

export interface PassView {
  role: PassRole; title: string; subtitle: string; id_label: string; badge_id: string;
  name: string; avatar_upload_id: string | null; ring: Ring; unlocked: boolean; missing: string[];
  status_label: string; badges: string[]; details: Record<string, unknown>;
}

const STATUS: Record<PassRole, [string, string]> = {
  gig_worker: ['ACTIVE • CLEARED', 'VERIFICATION PENDING'],
  farmer: ['VERIFIED PRODUCER', 'REVIEW PENDING'],
  customer: ['VERIFIED MEMBER', 'VERIFICATION PENDING'],
};
const statusLabel = (role: PassRole, ring: Ring) => (ring === 'active' ? STATUS[role][0] : ring === 'suspended' ? 'SUSPENDED / EXPIRED' : STATUS[role][1]);

/** Builds a pass. `view` = 'owner' for the holder's own card, 'public' for what a verifier may see. */
async function buildPass(c: Db, u: UserRow, role: PassRole, view: 'owner' | 'public', farmId?: string): Promise<PassView | null> {
  const payoutsOk = pay.provider() === 'ledger' ? true : u.stripe_payouts_enabled;
  const suspended = u.is_suspended || !!u.deleted_at;
  const base = { role, title: PASS_TITLES[role], subtitle: PASS_SUBTITLES[role], id_label: ID_LABELS[role], avatar_upload_id: u.avatar_upload_id };
  if (role === 'gig_worker') {
    const w = await workerRow(c, u.id);
    const afterGigs = await backgroundAfterGigs(c);
    const gate = workerGate(w ? { ...w, payouts_enabled: payoutsOk, account_suspended: suspended, background_provisional: w.completed_gigs < afterGigs } : null, today());
    return {
      ...base, badge_id: badgeId(role, u.badge_number), name: view === 'owner' ? u.full_name : displayName(u.full_name),
      ring: suspended ? 'suspended' : gate.ring, unlocked: gate.unlocked, missing: gate.missing,
      status_label: gate.provisional ? 'ACTIVE • NEW WORKER' : statusLabel(role, gate.ring),
      badges: w && gate.unlocked ? workerCapabilities(w) : [],
      details: w ? {
        vehicle: w.vehicle_verified ? [w.vehicle_year, w.vehicle_make, w.vehicle_model].filter(Boolean).join(' ') || null : null,
        rating: w.rating_count ? Number(w.rating) : null, rating_count: w.rating_count, completed_gigs: w.completed_gigs,
        background_check: w.background_status === 'clear' ? 'clear' : gate.provisional ? 'not_required_yet' : w.background_status,
        checkr_cleared_on: w.background_status === 'clear' && w.background_updated_at ? String(new Date(w.background_updated_at).toISOString()).slice(0, 10) : null,
      } : {},
    };
  }
  if (role === 'farmer') {
    const f = await primaryFarm(c, u.id, farmId);
    const gate = farmGate(f ? { onboarding_status: f.onboarding_status, suspended_at: f.suspended_at, is_active: f.is_active, liability_insurance_expires_at: f.ins_expires,
      liability_insurance_approved: f.ins_approved, account_suspended: suspended } : null, today());
    if (!f) return { ...base, badge_id: '—', name: u.full_name, ring: 'pending', unlocked: false, missing: gate.missing, status_label: statusLabel(role, 'pending'), badges: [], details: {} };
    const insured = f.ins_approved && (!f.ins_expires || f.ins_expires.slice(0, 10) >= today());
    return {
      ...base, badge_id: badgeId(role, f.badge_number), name: f.name, ring: gate.ring, unlocked: gate.unlocked, missing: gate.missing, status_label: statusLabel(role, gate.ring),
      badges: farmBadges({ usda_inspection_number: f.usda_inspection_number, meat_verified: !!(f.usda_inspection_number && f.inspection_verified_at), custom_exempt: f.custom_exempt,
        fsma: !!f.fsma_attested_at, wps: !!f.wps_attested_at, liability_insured: insured }),
      details: { farm_id: f.id, farm_name: f.name, owner: displayName(u.full_name), farm_address: f.address, operating_hours: f.operating_hours },
    };
  }
  const gate = customerGate({ email_verified: !!u.email_verified_at, account_suspended: suspended });
  const details: Record<string, unknown> = {};
  if (view === 'owner') {
    const addr = await one<{ address: string }>(c, 'select address from customer_addresses where user_id = $1 order by is_default desc, created_at limit 1', [u.id]);
    // Zone only (town and state), never the street address.
    details.delivery_zone = addr ? addr.address.split(',').slice(1).map((s) => s.trim()).filter(Boolean).join(', ') || null : null;
    details.ownership = await ownership(c, u.id);
    details.active_orders = (await one<{ n: number }>(c, `select count(*)::int n from orders where customer_id = $1 and status in ${ACTIVE_ORDER}`, [u.id]))?.n ?? 0;
  }
  return {
    ...base, badge_id: badgeId(role, u.badge_number), name: view === 'owner' ? u.full_name : displayName(u.full_name),
    ring: gate.ring, unlocked: gate.unlocked, missing: gate.missing, status_label: statusLabel(role, gate.ring), badges: [], details,
  };
}

const passRoles = (roles: UserRole[]) => PASS_ROLES.filter((r) => roles.includes(r));

/** For /api/me: the avatar ring and which pass the avatar opens. */
export async function passSummary(c: Db, userId: string, roles: UserRole[], activeRole: string | null) {
  const held = passRoles(roles);
  const u = await userRow(c, userId);
  if (!u) return null;
  const role = (held.includes(activeRole as PassRole) ? activeRole : held[0]) as PassRole | undefined;
  const pass = role ? await buildPass(c, u, role, 'owner') : null;
  return { role: role ?? null, roles: held, ring: pass?.ring ?? null, avatar_upload_id: u.avatar_upload_id, pending_avatar: !!u.pending_avatar_upload_id };
}

/** The holder's own pass, with a fresh QR token only while the pass is unlocked. */
export async function myPass(userId: string, role: PassRole) {
  return asUser(userId, async (c) => {
    const roles = (await many<{ role: UserRole }>(c, 'select role from user_roles where user_id = $1', [userId])).map((r) => r.role);
    if (!roles.includes(role)) throw forbidden('You do not have that role');
    const u = await userRow(c, userId);
    const pass = await buildPass(c, u!, role, 'owner');
    const qr = pass?.unlocked && pass.badge_id !== '—' ? mintPassToken(pass.badge_id, role) : null;
    return { pass, qr: qr ? { token: qr.token, expires_at: qr.expires_at, refresh_in_s: PASS_REFRESH_S } : null, server_time: new Date().toISOString(), roles: passRoles(roles) };
  });
}

export type VerifyResult = 'valid' | 'expired' | 'invalid' | 'inactive';

const MESSAGES: Record<VerifyResult, string> = {
  valid: 'Verified Active Credential',
  expired: 'This code has expired. Ask them to keep the pass open so a fresh code shows, then scan again.',
  invalid: 'Not a HarvestRun pass. Do not admit or hand over goods on this code.',
  inactive: 'This pass is not active. Do not admit or hand over goods.',
};

/**
 * Checks a scanned pass QR. The signature and the 60-second window are checked first; then the holder's
 * status is re-read live, so a pass suspended a second ago fails even with a fresh code. Every scan is logged.
 */
export async function verifyPass(verifierId: string, token: string, loc?: { lat: number; lng: number }) {
  const nowS = Math.floor(Date.now() / 1000);
  const parsed = readPassToken(token);
  const out = await asService(async (c) => {
    const log = (result: VerifyResult, subjectId: string | null, role: PassRole | null, farmId: string | null) => c.query(
      `insert into digital_id_verifications (subject_user_id, subject_role, subject_farm_id, verifier_user_id, location, result, token_nonce)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [subjectId, role, farmId, verifierId, loc ? point(loc.lng, loc.lat) : null, result, parsed?.nonce ?? null]);
    // Too many failed scans in a short time from one account is someone probing; stop answering.
    const recentBad = await one<{ n: number }>(c, `select count(*)::int n from digital_id_verifications
      where verifier_user_id = $1 and result in ('invalid', 'expired') and verified_at > now() - interval '10 minutes'`, [verifierId]);
    if ((recentBad?.n ?? 0) >= 30) return 'throttled' as const;

    if (!parsed) { await log('invalid', null, null, null); return { result: 'invalid' as const, subject: null }; }
    const b = parseBadgeId(parsed.badge);
    if (!b || b.role !== parsed.role) { await log('invalid', null, null, null); return { result: 'invalid' as const, subject: null }; }
    const owner = b.role === 'farmer'
      ? await one<{ owner_id: string; id: string }>(c, 'select owner_id, id from farms where badge_number = $1', [b.number])
      : await one<{ owner_id: string; id: null }>(c, 'select id as owner_id, null as id from users where badge_number = $1', [b.number]);
    if (!owner) { await log('invalid', null, b.role, null); return { result: 'invalid' as const, subject: null }; }
    const timing = checkTokenTime(parsed.iat, parsed.exp, nowS);
    if (timing !== 'valid') { await log('expired', owner.owner_id, b.role, owner.id); return { result: 'expired' as const, subject: null }; }

    const hasRole = await one(c, 'select 1 from user_roles where user_id = $1 and role = $2', [owner.owner_id, b.role]);
    const u = await userRow(c, owner.owner_id);
    const pass = hasRole && u ? await buildPass(c, u, b.role, 'public', owner.id ?? undefined) : null;
    if (!pass || !pass.unlocked) {
      await log('inactive', owner.owner_id, b.role, owner.id);
      return { result: 'inactive' as const, subject: pass ? { role: pass.role, title: pass.title, badge_id: pass.badge_id, display_name: pass.name, status_label: pass.status_label } : null };
    }
    await log('valid', owner.owner_id, b.role, owner.id);
    return { result: 'valid' as const, subject: { ...publicView(pass), relationship: await relationship(c, verifierId, owner.owner_id, b.role, owner.id) } };
  }, verifierId);
  if (out === 'throttled') throw new HttpError(429, 'Too many failed scans. Wait a few minutes and try again.', 'rate_limited');
  return { ...out, message: MESSAGES[out.result], checked_at: new Date().toISOString() };
}

/** Only what a stranger at the gate needs. Owner-only details (exact counts, the zone) are dropped. */
function publicView(p: PassView) {
  const { farm_id: _farmId, ...farmDetails } = p.details as Record<string, unknown>;
  const details = p.role === 'farmer' ? farmDetails : p.role === 'gig_worker' ? p.details : {};
  return { role: p.role, title: p.title, subtitle: p.subtitle, id_label: p.id_label, badge_id: p.badge_id, display_name: p.name, avatar_upload_id: p.avatar_upload_id,
    status_label: p.status_label, badges: p.badges, details };
}

/** Why this person is at this gate, from the verifier's own orders and shifts. Null when there is no link. */
async function relationship(c: Db, verifierId: string, subjectId: string, role: PassRole, subjectFarmId: string | null) {
  if (role === 'gig_worker') {
    const order = await one<{ order_number: number; status: string; side: string }>(c,
      `select o.order_number, o.status::text, case when f.owner_id = $1 then 'farm' else 'customer' end as side
         from orders o join farms f on f.id = o.farm_id
        where o.driver_id = $2 and o.status in ${ACTIVE_ORDER} and (f.owner_id = $1 or o.customer_id = $1) order by o.created_at desc limit 1`, [verifierId, subjectId]);
    if (order) return order.side === 'farm' ? `Assigned courier for ORD-${order.order_number} at your farm` : `Your courier for ORD-${order.order_number}`;
    const shift = await one<{ title: string }>(c,
      `select s.title from farm_shifts s join farms f on f.id = s.farm_id
        where s.worker_id = $2 and f.owner_id = $1 and s.status in ('claimed', 'in_progress') order by s.start_time limit 1`, [verifierId, subjectId]);
    if (shift) return `Booked on your shift: ${shift.title}`;
    return null;
  }
  if (role === 'customer') {
    const owned = await ownership(c, subjectId, verifierId);
    if (owned.length) return `Owner of ${owned.map((a) => `Tag #${a.ear_tag} (${a.species})`).join(', ')} at your farm`;
    const order = await one<{ order_number: number }>(c,
      `select o.order_number from orders o join farms f on f.id = o.farm_id where o.customer_id = $2 and f.owner_id = $1 and o.status in ${ACTIVE_ORDER} order by o.created_at desc limit 1`,
      [verifierId, subjectId]);
    if (order) return `Has an open order at your farm (ORD-${order.order_number})`;
    const delivering = await one<{ order_number: number }>(c,
      `select order_number from orders where customer_id = $2 and driver_id = $1 and status in ('ready_for_pickup', 'in_transit') limit 1`, [verifierId, subjectId]);
    return delivering ? `Recipient of ORD-${delivering.order_number} you are delivering` : null;
  }
  const pickup = await one<{ order_number: number }>(c,
    `select order_number from orders where farm_id = $2 and driver_id = $1 and status in ${ACTIVE_ORDER} order by created_at limit 1`, [verifierId, subjectFarmId]);
  if (pickup) return `Your pickup ORD-${pickup.order_number} is at this farm`;
  const shift = await one<{ title: string }>(c,
    `select title from farm_shifts where farm_id = $2 and worker_id = $1 and status in ('claimed', 'in_progress') limit 1`, [verifierId, subjectFarmId]);
  if (shift) return `Your shift here: ${shift.title}`;
  const order = await one<{ order_number: number }>(c,
    `select order_number from orders where farm_id = $2 and customer_id = $1 and status in ${ACTIVE_ORDER} limit 1`, [verifierId, subjectFarmId]);
  return order ? `Your order ORD-${order.order_number} is from this farm` : null;
}

/** Recent scans of my passes, newest first (who checked me, where and when). */
export async function myScanHistory(userId: string) {
  const rows = await asUser(userId, (c) => many<{ verified_at: string; subject_role: string; result: string; verifier: string | null }>(c,
    `select v.verified_at, v.subject_role, v.result, n.full_name as verifier
       from digital_id_verifications v left join app.user_names n on n.id = v.verifier_user_id
      where v.subject_user_id = $1 order by v.verified_at desc limit 20`, [userId]));
  return rows.map((r) => ({ ...r, verifier: r.verifier ? displayName(r.verifier) : null }));
}
