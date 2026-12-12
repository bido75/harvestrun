// Profile & Preferences center: identity and portrait, contact changes with re-verification, role-specific
// preferences, saved cards, password and signed-in devices, data export and account deactivation.
import { DEFAULT_NOTIFY_PREFS } from '@/domain/preferences';
import type { UserRole } from '@/domain/types';
import { consumeCode, hashPassword, issueCode, validatePasswordStrength, verifyPassword } from '../auth';
import { asService, asUser, geoJson, many, one, type Db } from '../db';
import { env } from '../env';
import { conflict, forbidden, HttpError, invalid, notFound, unauthorized } from '../errors';
import { audit } from '../http';
import { sendEmail } from '../providers/messaging';
import * as pay from '../providers/payments';
import { me } from './accounts';
import { myScanHistory } from './id-pass';
import { forgetUser } from './marketing';
import { notifyMany } from './notify';
import { listAddresses, savePaymentMethod } from './onboarding';
import { userHasLitigationHold } from './retention';
import { assertOwnUpload } from './uploads';

const PREF_COLS = ['push_order_updates', 'sms_order_updates', 'push_shift_alerts', 'sms_shift_alerts', 'push_compliance', 'sms_compliance', 'push_payouts', 'sms_payouts',
  'quiet_hours_start', 'quiet_hours_end', 'default_fulfillment_mode', 'default_tip_cents', 'max_dispatch_radius_miles', 'preferred_gig_types'] as const;
type PrefCol = (typeof PREF_COLS)[number];
export type PreferencesInput = Partial<Record<PrefCol, unknown>>;

export const DEFAULT_PREFERENCES = { ...DEFAULT_NOTIFY_PREFS, default_fulfillment_mode: null, default_tip_cents: null, max_dispatch_radius_miles: 25, preferred_gig_types: 'both' };

async function preferences(c: Db, userId: string) {
  const p = await one<Record<string, unknown>>(c,
    `select ${PREF_COLS.map((k) => (k.startsWith('quiet_') ? `to_char(${k}, 'HH24:MI') as ${k}` : k)).join(', ')} from user_preferences where user_id = $1`, [userId]);
  return p ?? { ...DEFAULT_PREFERENCES };
}

/** A worker's portrait is locked once Checkr is clear: a new one goes to review as a live selfie. */
const portraitNeedsReview = (w: { background_status: string } | undefined) => w?.background_status === 'clear';

/** Everything the profile screen shows (cards and Stripe data are fetched separately). */
export async function profileCenter(userId: string, sessionId: string) {
  const data = await asUser(userId, async (c) => {
    const u = await one<Record<string, unknown> & { password_hash?: string }>(c,
      `select id, email, pending_email, phone, phone_verified_at, email_verified_at, full_name, timezone, language, avatar_upload_id,
              pending_avatar_upload_id is not null as pending_avatar, password_hash is not null as has_password, totp_enabled_at is not null as two_step_on, badge_number, created_at
         from users where id = $1`, [userId]);
    const roles = (await many<{ role: UserRole }>(c, 'select role from user_roles where user_id = $1', [userId])).map((r) => r.role);
    const worker = roles.includes('gig_worker') ? await one<Record<string, unknown> & { background_status: string }>(c,
      `select vehicle_type, vehicle_verified, vehicle_make, vehicle_model, vehicle_year, background_status, cooler_status, has_insulated_cooler, labor_status, farm_labor_approved,
              license_status, license_expires_at, insurance_status, insurance_expires_at, emergency_contact_name, emergency_contact_phone
         from worker_profiles where user_id = $1`, [userId]) : undefined;
    const customer = roles.includes('customer')
      ? await one(c, 'select cold_chain_notes, allergen_notes, payment_method_label from customer_profiles where user_id = $1', [userId]) ?? { cold_chain_notes: null, allergen_notes: null, payment_method_label: null }
      : null;
    const farms = roles.includes('farmer')
      ? await many(c, `select id, name, tagline, operating_hours, pickup_instructions, onboarding_status, badge_number from farms where owner_id = $1 order by created_at`, [userId])
      : [];
    return {
      user: { ...u, avatar_locked: !!u?.avatar_upload_id && portraitNeedsReview(worker), portrait_needs_review: portraitNeedsReview(worker) },
      roles, preferences: await preferences(c, userId), customer, farms, worker: worker ?? null,
    };
  });
  // Sessions aren't visible to the API role; this reads only the caller's own rows.
  const sessions = await asService((c) => many(c,
    `select id, user_agent, ip, device_id, created_at, last_used_at, id = $2 as current
       from sessions where user_id = $1 and revoked_at is null and expires_at > now() order by last_used_at desc`, [userId, sessionId]));
  const [addresses, scans, account] = await Promise.all([
    data.roles.includes('customer') ? listAddresses(userId) : Promise.resolve([]),
    myScanHistory(userId),
    me(userId),
  ]);
  return { ...data, sessions, addresses, scans, onboarding: account.onboarding, payments_provider: account.payments_provider, stripe_payouts_enabled: account.user?.stripe_payouts_enabled ?? false };
}

export async function updateIdentity(userId: string, p: { full_name?: string; timezone?: string; language?: 'en' | 'es' }, ip: string) {
  if (p.timezone) {
    try { new Intl.DateTimeFormat('en-US', { timeZone: p.timezone }); } catch { throw invalid('Unknown time zone'); }
  }
  await asUser(userId, async (c) => {
    const before = await one<{ full_name: string }>(c, 'select full_name from users where id = $1', [userId]);
    await c.query(
      `update users set full_name = coalesce($2, full_name), timezone = coalesce($3, timezone), language = coalesce($4, language), updated_at = now() where id = $1`,
      [userId, p.full_name ?? null, p.timezone ?? null, p.language ?? null]);
    if (p.full_name && p.full_name !== before?.full_name) await audit(c, userId, 'user.name_changed', 'user', userId, { from: before?.full_name, to: p.full_name }, ip);
  });
  return { ok: true };
}

/**
 * Sets the profile portrait (an 'avatar' upload, metadata already stripped). A cleared gig worker's portrait
 * is the face on their partner pass, so a new one is held for review as a live selfie instead of applied.
 */
export async function setAvatar(userId: string, uploadId: string, ip: string) {
  return asService(async (c) => {
    await assertOwnUpload(c, userId, uploadId, ['avatar']);
    const w = await one<{ background_status: string }>(c,
      `select w.background_status from worker_profiles w join user_roles r on r.user_id = w.user_id and r.role = 'gig_worker' where w.user_id = $1`, [userId]);
    if (portraitNeedsReview(w)) {
      const pending = await one(c, "select 1 from selfie_checks where worker_id = $1 and status = 'pending'", [userId]);
      if (pending) throw conflict('A selfie check is already waiting for review');
      await c.query('update users set pending_avatar_upload_id = $2, updated_at = now() where id = $1', [userId, uploadId]);
      const row = await one<{ id: string }>(c, "insert into selfie_checks (worker_id, upload_id, reason) values ($1, $2, 'avatar_change') returning id", [userId, uploadId]);
      const admins = await many<{ user_id: string }>(c, "select user_id from user_roles where role = 'admin'");
      await notifyMany(c, admins.map((a) => a.user_id), 'admin_queue', 'Portrait change to review',
        'A cleared gig worker took a live selfie to replace their pass portrait.', { selfie_check_id: row!.id });
      await audit(c, userId, 'user.avatar_change_requested', 'user', userId, { upload_id: uploadId }, ip);
      return { status: 'pending_review' as const };
    }
    await c.query('update users set avatar_upload_id = $2, pending_avatar_upload_id = null, updated_at = now() where id = $1', [userId, uploadId]);
    await audit(c, userId, 'user.avatar_changed', 'user', userId, { upload_id: uploadId }, ip);
    return { status: 'updated' as const };
  }, userId);
}

// --- Verify the email already on the account -------------------------------------------------------

/** Sends a 6-digit code to the account's current email so an unverified address can be confirmed. */
export async function requestEmailVerify(userId: string) {
  const out = await asService(async (c) => {
    const u = await one<{ email: string; email_verified_at: string | null }>(c, 'select email, email_verified_at from users where id = $1', [userId]);
    if (!u) return null;
    if (u.email_verified_at) return 'verified' as const;
    return { email: u.email, code: await issueCode(c, { email: u.email }, 'verify_email') };
  });
  if (!out) throw notFound('Account');
  if (out === 'verified') return { sent: false, already_verified: true };
  const sent = await sendEmail(out.email, 'Your HarvestRun verification code', `Your HarvestRun verification code is ${out.code}. It expires in 10 minutes.`);
  return { sent: sent === 'sent', dev_code: env.devAuthCodes && sent !== 'sent' ? out.code : undefined };
}

export async function confirmEmailVerify(userId: string, code: string, ip: string) {
  // A wrong code must commit its attempt counter: return a marker and throw after the transaction.
  const ok = await asService(async (c) => {
    const u = await one<{ email: string }>(c, 'select email from users where id = $1', [userId]);
    if (!u || !(await consumeCode(c, { email: u.email }, 'verify_email', code))) return false;
    await c.query('update users set email_verified_at = coalesce(email_verified_at, now()), updated_at = now() where id = $1', [userId]);
    await audit(c, userId, 'user.email_verified', 'user', userId, {}, ip);
    return true;
  });
  if (!ok) throw unauthorized('That code is wrong or expired');
  return { ok: true };
}

// --- Email change (code sent to the new address) -----------------------------------------------------

export async function requestEmailChange(userId: string, email: string) {
  const out = await asService(async (c) => {
    const taken = await one(c, 'select 1 from users where lower(email) = lower($1) and id <> $2', [email, userId]);
    if (taken) return 'taken' as const;
    const u = await one<{ email: string }>(c, 'select email from users where id = $1', [userId]);
    if (u?.email.toLowerCase() === email.toLowerCase()) return 'same' as const;
    await c.query('update users set pending_email = $2 where id = $1', [userId, email]);
    return issueCode(c, { email }, 'verify_email');
  });
  if (out === 'taken') throw conflict('That email is already used by another account');
  if (out === 'same') throw invalid('That is already your email');
  const sent = await sendEmail(email, 'Confirm your new HarvestRun email', `Your HarvestRun verification code is ${out}. It expires in 10 minutes. If you did not ask to change your email, ignore this message.`);
  return { sent: sent === 'sent', dev_code: env.devAuthCodes && sent !== 'sent' ? out : undefined };
}

export async function confirmEmailChange(userId: string, code: string, ip: string) {
  // A wrong code must commit its attempt counter: return a marker and throw after the transaction.
  const out = await asService(async (c) => {
    const u = await one<{ email: string; pending_email: string | null }>(c, 'select email, pending_email from users where id = $1', [userId]);
    if (!u?.pending_email) return 'none' as const;
    if (!(await consumeCode(c, { email: u.pending_email }, 'verify_email', code))) return 'bad' as const;
    const taken = await one(c, 'select 1 from users where lower(email) = lower($1) and id <> $2', [u.pending_email, userId]);
    if (taken) return 'taken' as const;
    await c.query('update users set email = pending_email, pending_email = null, email_verified_at = now(), updated_at = now() where id = $1', [userId]);
    await audit(c, userId, 'user.email_changed', 'user', userId, { from: u.email, to: u.pending_email }, ip);
    return { previous: u.email };
  });
  if (out === 'none') throw invalid('Ask for a code for your new email first');
  if (out === 'bad') throw unauthorized('That code is wrong or expired');
  if (out === 'taken') throw conflict('That email is already used by another account');
  await sendEmail(out.previous, 'Your HarvestRun email was changed', 'The email on your HarvestRun account was just changed. If this was not you, reset your password and contact support.').catch(() => 'failed');
  return { ok: true };
}

// --- Password and devices -----------------------------------------------------------------------------

export async function changePassword(userId: string, sessionId: string, current: string | undefined, next: string, ip: string) {
  const weak = validatePasswordStrength(next);
  if (weak) throw invalid(weak);
  const u = await asService((c) => one<{ password_hash: string | null }>(c, 'select password_hash from users where id = $1', [userId]));
  if (u?.password_hash && !(await verifyPassword(current ?? '', u.password_hash))) throw unauthorized('Your current password is wrong');
  const hash = await hashPassword(next);
  await asService(async (c) => {
    await c.query('update users set password_hash = $2, updated_at = now() where id = $1', [userId, hash]);
    // Everyone else signed in with the old password is signed out; this device stays.
    await c.query('update sessions set revoked_at = now() where user_id = $1 and id <> $2 and revoked_at is null', [userId, sessionId]);
    await audit(c, userId, 'user.password_changed', 'user', userId, {}, ip);
  });
  return { ok: true };
}

export async function revokeDevice(userId: string, targetSessionId: string, ip: string) {
  const r = await asService(async (c) => {
    const row = await one(c, 'update sessions set revoked_at = now() where id = $1 and user_id = $2 and revoked_at is null returning id', [targetSessionId, userId]);
    if (row) await audit(c, userId, 'user.session_revoked', 'session', targetSessionId, {}, ip);
    return row;
  });
  if (!r) throw notFound('Session');
  return { ok: true };
}

export async function revokeOtherDevices(userId: string, sessionId: string, ip: string) {
  const n = await asService(async (c) => {
    const r = await c.query('update sessions set revoked_at = now() where user_id = $1 and id <> $2 and revoked_at is null', [userId, sessionId]);
    await audit(c, userId, 'user.sessions_revoked_others', 'user', userId, { count: r.rowCount }, ip);
    return r.rowCount ?? 0;
  });
  return { revoked: n };
}

// --- Preferences ------------------------------------------------------------------------------------

export async function savePreferences(userId: string, p: PreferencesInput) {
  const keys = PREF_COLS.filter((k) => k in p);
  if (!keys.length) return asUser(userId, (c) => preferences(c, userId));
  return asUser(userId, async (c) => {
    await c.query('insert into user_preferences (user_id) values ($1) on conflict (user_id) do nothing', [userId]);
    await c.query(`update user_preferences set ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() where user_id = $1`,
      [userId, ...keys.map((k) => p[k] ?? null)]);
    return preferences(c, userId);
  });
}

/** Preferences other services read without the user's session (notify, gig board). */
export async function preferencesFor(c: Db, userId: string) {
  return preferences(c, userId) as Promise<typeof DEFAULT_PREFERENCES & Record<string, unknown>>;
}

export async function saveCustomerDefaults(userId: string, p: { cold_chain_notes?: string | null; allergen_notes?: string | null }) {
  await asUser(userId, (c) => c.query(
    `insert into customer_profiles (user_id, cold_chain_notes, allergen_notes) values ($1, $2, $3)
     on conflict (user_id) do update set cold_chain_notes = coalesce($2, customer_profiles.cold_chain_notes), allergen_notes = coalesce($3, customer_profiles.allergen_notes)`,
    [userId, p.cold_chain_notes ?? null, p.allergen_notes ?? null]));
  return { ok: true };
}

export async function saveFarmDetails(userId: string, farmId: string, p: { tagline?: string | null; operating_hours?: string | null; pickup_instructions?: string | null }) {
  const r = await asUser(userId, (c) => one(c,
    `update farms set tagline = coalesce($3, tagline), operating_hours = coalesce($4, operating_hours), pickup_instructions = coalesce($5, pickup_instructions), updated_at = now()
      where id = $1 and owner_id = $2 returning id`, [farmId, userId, p.tagline ?? null, p.operating_hours ?? null, p.pickup_instructions ?? null]));
  if (!r) throw notFound('Farm');
  return { ok: true };
}

// --- Saved cards ------------------------------------------------------------------------------------

export async function paymentMethods(userId: string) {
  const row = await asService((c) => one<{ stripe_customer_id: string | null; default_payment_method: string | null; payment_method_label: string | null }>(c,
    `select u.stripe_customer_id, p.default_payment_method, p.payment_method_label from users u left join customer_profiles p on p.user_id = u.id where u.id = $1`, [userId]));
  if (pay.provider() === 'ledger') {
    return { provider: 'ledger' as const, cards: row?.default_payment_method ? [{ id: row.default_payment_method, label: row.payment_method_label ?? 'Ledger test account', exp: null, is_default: true }] : [] };
  }
  const cards = row?.stripe_customer_id ? await pay.listCards(row.stripe_customer_id) : [];
  return { provider: 'stripe' as const, cards: cards.map((c) => ({ id: c.id, label: c.label, exp: c.exp, is_default: c.id === row?.default_payment_method })) };
}

async function assertOwnCard(userId: string, pm: string) {
  if (pay.provider() === 'ledger') throw invalid('Cards are not used in test-ledger mode');
  const u = await asService((c) => one<{ stripe_customer_id: string | null }>(c, 'select stripe_customer_id from users where id = $1', [userId]));
  if (!u?.stripe_customer_id || (await pay.cardCustomer(pm)) !== u.stripe_customer_id) throw forbidden('That card is not on your account');
}

export async function setDefaultCard(userId: string, pm: string) {
  await assertOwnCard(userId, pm);
  await savePaymentMethod(userId, pm);
  return paymentMethods(userId);
}

export async function removeCard(userId: string, pm: string, ip: string) {
  await assertOwnCard(userId, pm);
  const open = await asService((c) => one(c,
    `select 1 from payments p join orders o on o.id = p.order_id where p.payer_id = $1 and p.status = 'requires_capture' and o.status not in ('delivered', 'cancelled', 'refunded')`, [userId]));
  const wasDefault = await asService((c) => one(c, 'select 1 from customer_profiles where user_id = $1 and default_payment_method = $2', [userId, pm]));
  if (wasDefault && open) throw conflict('This card is holding payment for an open order. Remove it after the order is delivered.');
  await pay.detachCard(pm);
  await asService(async (c) => {
    if (wasDefault) await c.query('update customer_profiles set default_payment_method = null, payment_method_label = null where user_id = $1', [userId]);
    await audit(c, userId, 'user.card_removed', 'user', userId, { payment_method: pm }, ip);
  });
  // Promote the newest remaining card so checkout keeps working.
  if (wasDefault) {
    const u = await asService((c) => one<{ stripe_customer_id: string | null }>(c, 'select stripe_customer_id from users where id = $1', [userId]));
    const next = u?.stripe_customer_id ? await pay.newestCard(u.stripe_customer_id) : null;
    if (next) await savePaymentMethod(userId, next);
  }
  return paymentMethods(userId);
}

// --- Privacy ----------------------------------------------------------------------------------------

/** Everything we hold about the person, as JSON (CCPA / GDPR access request). Secrets and hashes are left out. */
export async function exportData(userId: string) {
  const sessions = await asService((c) => many(c, 'select user_agent, ip, created_at, last_used_at, revoked_at from sessions where user_id = $1 order by created_at desc', [userId]));
  return asUser(userId, async (c) => {
    const q = (sql: string) => many(c, sql, [userId]);
    return {
      exported_at: new Date().toISOString(),
      account: (await q(`select id, email, phone, full_name, email_verified_at, phone_verified_at, timezone, language, active_role, badge_number, w9_status, w9_legal_name,
        w9_tax_classification, w9_signed_at, customer_rating, created_at from users where id = $1`))[0],
      roles: await q('select role, granted_at from user_roles where user_id = $1'),
      preferences: await q('select * from user_preferences where user_id = $1'),
      customer_profile: await q('select cold_chain_notes, allergen_notes, payment_method_label, onboarded_at from customer_profiles where user_id = $1'),
      addresses: await q(`select label, address, gate_notes, is_default, ${geoJson('location')} as location, created_at from customer_addresses where user_id = $1`),
      worker_profile: await q(`select vehicle_type, vehicle_description, vehicle_make, vehicle_model, vehicle_year, background_status, cooler_status, labor_status,
        license_status, license_expires_at, insurance_status, insurance_expires_at, emergency_contact_name, emergency_contact_phone, rating, rating_count, completed_gigs
        from worker_profiles where user_id = $1`),
      farms: await q('select id, name, tagline, address, operating_hours, pickup_instructions, onboarding_status, created_at from farms where owner_id = $1'),
      orders: await q(`select order_number, status, mode, subtotal_cents, delivery_fee_cents, service_fee_cents, tip_cents, captured_amount_cents, created_at, delivered_at
        from orders where customer_id = $1 order by created_at`),
      deliveries: await q('select order_number, status, created_at, delivered_at from orders where driver_id = $1 order by created_at'),
      shifts: await q('select title, status, start_time, end_time from farm_shifts where worker_id = $1 order by start_time'),
      earnings: await q('select kind, amount_cents, status, created_at, settled_at from payout_ledger where user_id = $1 order by created_at'),
      reviews_written: await q('select target_type, rating, comment, created_at from reviews where author_id = $1'),
      notifications: await q('select kind, title, body, created_at, read_at from notifications where user_id = $1 order by created_at desc limit 500'),
      sessions,
      id_pass_scans: await q('select subject_role, result, verified_at from digital_id_verifications where subject_user_id = $1 order by verified_at desc'),
    };
  });
}

/** Reasons the account can't be closed yet (open work or money still moving). Empty = can close. */
export async function deactivationBlockers(c: Db, userId: string) {
  const r = await one<{ orders: number; deliveries: number; farm_orders: number; shifts: number; farm_shifts: number; pending_payouts: number }>(c,
    `select
       (select count(*)::int from orders where customer_id = $1 and status in ('pending', 'preparing', 'substitution_pending', 'ready_for_pickup', 'in_transit', 'disputed')) as orders,
       (select count(*)::int from orders where driver_id = $1 and status in ('pending', 'preparing', 'substitution_pending', 'ready_for_pickup', 'in_transit')) as deliveries,
       (select count(*)::int from orders o join farms f on f.id = o.farm_id where f.owner_id = $1 and o.status in ('pending', 'preparing', 'substitution_pending', 'ready_for_pickup', 'in_transit', 'disputed')) as farm_orders,
       (select count(*)::int from farm_shifts where worker_id = $1 and status in ('claimed', 'in_progress', 'pending_approval')) as shifts,
       (select count(*)::int from farm_shifts s join farms f on f.id = s.farm_id where f.owner_id = $1 and s.status in ('claimed', 'in_progress', 'pending_approval')) as farm_shifts,
       (select count(*)::int from payout_ledger where user_id = $1 and status = 'pending') as pending_payouts`, [userId]);
  const out: string[] = [];
  if (r!.orders) out.push(`${r!.orders} open order(s) you placed`);
  if (r!.deliveries) out.push(`${r!.deliveries} delivery gig(s) in progress`);
  if (r!.farm_orders) out.push(`${r!.farm_orders} open order(s) at your farm`);
  if (r!.shifts) out.push(`${r!.shifts} farm shift(s) you are booked on or waiting for approval`);
  if (r!.farm_shifts) out.push(`${r!.farm_shifts} filled shift(s) at your farm`);
  if (r!.pending_payouts) out.push(`${r!.pending_payouts} payout(s) still settling`);
  // Records tied to an incident under legal hold cannot be anonymized until compliance releases the hold.
  if (await userHasLitigationHold(c, userId)) out.push('a safety or legal review that needs your records kept for now (contact support)');
  return out;
}

/**
 * Closes the account: blocked while orders, shifts or payouts are open. Personal details are wiped
 * (name, email, phone, portrait, addresses, emergency contact, device tokens) and every session is
 * revoked. Orders, ledger rows, W-9 / 1099 data and USDA audit records stay, as the law requires.
 */
export async function deactivateAccount(userId: string, p: { password?: string; confirm: string }, ip: string) {
  if (p.confirm !== 'DELETE') throw invalid('Type DELETE to confirm');
  const u = await asService((c) => one<{ password_hash: string | null; is_admin: boolean }>(c,
    `select password_hash, exists (select 1 from user_roles where user_id = $1 and role = 'admin') as is_admin from users where id = $1`, [userId]));
  if (u?.is_admin) throw forbidden('Admin accounts are closed by another admin');
  if (u?.password_hash && !(await verifyPassword(p.password ?? '', u.password_hash))) throw unauthorized('Your password is wrong');
  const blockers = await asService((c) => deactivationBlockers(c, userId));
  if (blockers.length) throw new HttpError(409, `Finish these first: ${blockers.join('; ')}`, 'conflict', { blockers });
  await asService(async (c) => {
    // Marketing first, while the email and phone are still known: everything off, suppressions kept, lead scrubbed.
    await forgetUser(c, userId);
    await c.query(
      `update users set email = 'deleted+' || id || '@deleted.harvestrun.invalid', pending_email = null, phone = null, phone_verified_at = null, phone_verified_via = null,
              full_name = 'Deleted user', password_hash = null, avatar_upload_id = null, pending_avatar_upload_id = null,
              is_suspended = true, deleted_at = now(), updated_at = now() where id = $1`, [userId]);
    await c.query('update sessions set revoked_at = now() where user_id = $1 and revoked_at is null', [userId]);
    await c.query('delete from push_tokens where user_id = $1', [userId]);
    await c.query('delete from customer_addresses where user_id = $1', [userId]);
    await c.query('update customer_profiles set cold_chain_notes = null, allergen_notes = null where user_id = $1', [userId]);
    await c.query(`update worker_profiles set emergency_contact_name = null, emergency_contact_phone = null, is_online = false,
                          current_location = null, location_updated_at = null where user_id = $1`, [userId]);
    await c.query('update farms set is_active = false, updated_at = now() where owner_id = $1', [userId]);
    await audit(c, userId, 'user.deactivated', 'user', userId, {}, ip);
  });
  return { ok: true };
}
