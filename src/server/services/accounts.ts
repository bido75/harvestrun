import type { UserRole } from '@/domain/types';
import { createSession, consumeCode, hashPassword, issueCode, validatePasswordStrength, verifyPassword, type CodePurpose } from '../auth';
import { asService, asUser, many, one, type Db } from '../db';
import { env } from '../env';
import { HttpError, conflict, invalid, unauthorized } from '../errors';
import { audit } from '../http';
import { sendEmail, sendSms } from '../providers/messaging';
import * as pay from '../providers/payments';
import { passSummary } from './id-pass';
import { normalizeUsPhone, type ConsentChannel } from '@/domain/marketing';
import { mfaTicket } from './mfa';
import { afterSignup, applyForUser } from './marketing';
import { agreementsIn, evaluateIn, tierSummaryIn } from './worker-gates';

const SELF_SERVE_ROLES: UserRole[] = ['customer', 'farmer', 'gig_worker'];

export async function signUp(input: {
  email: string; password: string; full_name: string; phone?: string; roles: UserRole[];
  consents?: Partial<Record<ConsentChannel, boolean>>; consent_version?: string; page_url?: string | null;
}, meta: { ip: string; userAgent?: string; deviceId?: string }) {
  const weak = validatePasswordStrength(input.password);
  if (weak) throw invalid(weak);
  const roles = input.roles.filter((r) => SELF_SERVE_ROLES.includes(r));
  if (!roles.length) throw invalid('Choose at least one role');
  const hash = await hashPassword(input.password);
  // US numbers are stored in E.164 so texts, STOP replies and consent records all match the same number.
  const phone = input.phone ? normalizeUsPhone(input.phone) ?? input.phone : null;
  const wantsAny = !!input.consents && Object.values(input.consents).some(Boolean);
  if (wantsAny && !input.consent_version) throw invalid('Reload the page and try again');
  const out = await asService(async (c) => {
    const exists = await one(c, 'select 1 from users where lower(email) = lower($1)', [input.email]);
    if (exists) throw conflict('An account with that email already exists. Sign in instead.');
    const u = await one<{ id: string }>(c, 'insert into users (email, full_name, phone, password_hash) values ($1, $2, $3, $4) returning id', [
      input.email.trim(), input.full_name.trim(), phone, hash,
    ]);
    for (const r of roles) await c.query('insert into user_roles (user_id, role) values ($1, $2)', [u!.id, r]);
    await audit(c, u!.id, 'user.sign_up', 'user', u!.id, { roles }, meta.ip);
    // Optional, separate consent boxes on the signup form. Stored in the same transaction as the account.
    const marketing = wantsAny
      ? await applyForUser(c, u!.id, { consents: input.consents!, consent_version: input.consent_version!, source: 'signup', page_url: input.page_url }, meta)
      : null;
    const code = await issueCode(c, { email: input.email }, 'verify_email');
    const delivered = await deliverCode(input.email, null, 'verify_email', code);
    const tokens = await createSession(c, u!.id, meta);
    return { tokens: { ...tokens, dev_code: env.devAuthCodes && delivered !== 'sent' ? code : undefined }, marketing };
  });
  afterSignup(out.marketing?.contactId ?? null, out.marketing?.newly ?? []);
  return out.tokens;
}

export async function signIn(email: string, password: string, meta: { ip: string; userAgent?: string; deviceId?: string }) {
  // Failures are recorded in a committed transaction; throwing inside it would roll the audit row back.
  const out = await asService(async (c) => {
    const u = await one<{ id: string; password_hash: string | null; is_suspended: boolean; totp_enabled_at: Date | null }>(c, 'select id, password_hash, is_suspended, totp_enabled_at from users where lower(email) = lower($1)', [email]);
    const ok = await verifyPassword(password, u?.password_hash ?? null);
    if (!u || !ok) {
      await audit(c, u?.id ?? null, 'auth.failed_password', 'user', u?.id ?? null, { email }, meta.ip);
      return null;
    }
    if (u.is_suspended) return 'suspended' as const;
    // Two-step sign-in: the password is right, so hand out a short ticket and wait for the app's code.
    if (u.totp_enabled_at) return { mfa_required: true as const, mfa_ticket: mfaTicket(u.id) };
    const tokens = await createSession(c, u.id, meta);
    // Admins are told to set up two-step sign-in; enforcement on admin actions is not built yet.
    const admin = await one(c, `select 1 from user_roles where user_id = $1 and role = 'admin'`, [u.id]);
    return { ...tokens, mfa_setup_required: !!admin };
  });
  if (out === 'suspended') throw new HttpError(403, 'This account is suspended', 'suspended');
  if (!out) throw unauthorized('Email or password is incorrect');
  return out;
}

/** Returns whether the code actually went out. The dev code is only echoed back when it did not. */
async function deliverCode(email: string | null, phone: string | null, purpose: CodePurpose, code: string): Promise<'sent' | 'skipped' | 'failed'> {
  const what = { login: 'sign-in', verify_email: 'verification', reset_password: 'password reset', verify_phone: 'verification' }[purpose];
  const text = `Your HarvestRun ${what} code is ${code}. It expires in 10 minutes.`;
  if (email) return sendEmail(email, `HarvestRun ${what} code`, text);
  if (phone) return sendSms(phone, text);
  return 'skipped';
}

/** Always answers the same way whether or not the account exists (no account enumeration). */
export async function requestCode(email: string, purpose: 'login' | 'reset_password' | 'verify_email') {
  const code = await asService(async (c) => {
    const u = await one(c, 'select 1 from users where lower(email) = lower($1) and not is_suspended', [email]);
    if (!u) return null;
    return issueCode(c, { email }, purpose);
  });
  const delivered = code ? await deliverCode(email, null, purpose, code) : 'skipped';
  return { sent: true, dev_code: env.devAuthCodes && code && delivered !== 'sent' ? code : undefined };
}

export async function verifyCode(email: string, code: string, purpose: 'login' | 'verify_email', meta: { ip: string; userAgent?: string; deviceId?: string }) {
  // A wrong code must commit its attempt counter, so return instead of throwing inside the transaction.
  const out = await asService(async (c) => {
    if (!(await consumeCode(c, { email }, purpose, code))) return null;
    const u = await one<{ id: string }>(c, 'update users set email_verified_at = coalesce(email_verified_at, now()) where lower(email) = lower($1) returning id', [email]);
    return u ? createSession(c, u.id, meta) : null;
  });
  if (!out) throw unauthorized('That code is wrong or expired');
  return out;
}

export async function resetPassword(email: string, code: string, newPassword: string, ip: string) {
  const weak = validatePasswordStrength(newPassword);
  if (weak) throw invalid(weak);
  const hash = await hashPassword(newPassword);
  const ok = await asService(async (c) => {
    if (!(await consumeCode(c, { email }, 'reset_password', code))) return false;
    const u = await one<{ id: string }>(c, 'update users set password_hash = $2, updated_at = now() where lower(email) = lower($1) returning id', [email, hash]);
    await c.query('update sessions set revoked_at = now() where user_id = $1 and revoked_at is null', [u!.id]);
    await audit(c, u!.id, 'auth.password_reset', 'user', u!.id, {}, ip);
    return true;
  });
  if (!ok) throw unauthorized('That code is wrong or expired');
  return { ok: true };
}

/** Phone OTP: text a 6-digit code to the number on the account (or a new one) via Twilio. */
export async function requestPhoneCode(userId: string, phone: string | undefined) {
  const out = await asService(async (c) => {
    const u = await one<{ phone: string | null }>(c, 'select phone from users where id = $1', [userId]);
    const target = phone ?? u?.phone;
    if (!target) return null;
    if (phone && phone !== u?.phone) {
      const taken = await one(c, 'select 1 from users where phone = $1 and id <> $2 and phone_verified_at is not null', [phone, userId]);
      if (taken) return 'taken' as const;
      await c.query('update users set phone = $2, phone_verified_at = null, phone_verified_via = null, updated_at = now() where id = $1', [userId, phone]);
    }
    return { phone: target, code: await issueCode(c, { phone: target }, 'verify_phone') };
  });
  if (out === 'taken') throw conflict('That phone number is already verified on another account');
  if (!out) throw invalid('Add a mobile number first');
  const sms = await sendSms(out.phone, `Your HarvestRun verification code is ${out.code}. It expires in 10 minutes.`);
  return { sent: sms === 'sent', channel: sms === 'sent' ? 'sms' : 'none', dev_code: env.devAuthCodes && sms !== 'sent' ? out.code : undefined };
}

export async function verifyPhone(userId: string, code: string) {
  const ok = await asService(async (c) => {
    const u = await one<{ phone: string | null }>(c, 'select phone from users where id = $1', [userId]);
    if (!u?.phone || !(await consumeCode(c, { phone: u.phone }, 'verify_phone', code))) return false;
    await c.query("update users set phone_verified_at = now(), phone_verified_via = 'sms_code', updated_at = now() where id = $1", [userId]);
    await audit(c, userId, 'user.phone_verified', 'user', userId, {});
    return true;
  });
  if (!ok) throw unauthorized('That code is wrong or expired');
  return me(userId);
}

/** Remember which of the user's roles the app should open in. */
export async function setActiveRole(userId: string, role: UserRole) {
  await asService(async (c) => {
    const has = await one(c, 'select 1 from user_roles where user_id = $1 and role = $2', [userId, role]);
    if (!has) throw new HttpError(403, 'You do not have that role yet', 'forbidden');
    await c.query('update users set active_role = $2 where id = $1', [userId, role]);
  });
  return me(userId);
}

export async function addRole(userId: string, role: UserRole, ip: string) {
  if (!SELF_SERVE_ROLES.includes(role)) throw new HttpError(403, 'Only an admin can grant that role', 'forbidden');
  return asService(async (c) => {
    await c.query('insert into user_roles (user_id, role) values ($1, $2) on conflict do nothing', [userId, role]);
    await audit(c, userId, 'user.add_role', 'user', userId, { role }, ip);
    return me(userId);
  });
}

/** Everything the app shell needs: profile, roles, onboarding checklist per role, provider modes. */
export async function me(userId: string) {
  // Keep the cached tier flags (read by the claim guards) in step with what the checklist shows.
  await asService(async (c) => {
    if (await one(c, "select 1 from user_roles where user_id = $1 and role = 'gig_worker'", [userId])) await evaluateIn(c, userId);
  });
  return asUser(userId, async (c) => {
    const u = await one<Record<string, unknown>>(c, `select id, email, phone, full_name, email_verified_at, phone_verified_at, active_role, w9_status, w9_signed_at, date_of_birth::text as date_of_birth, state_code,
      stripe_customer_id is not null as has_stripe_customer, stripe_account_id is not null as has_connect_account,
      stripe_charges_enabled, stripe_payouts_enabled, stripe_details_submitted from users where id = $1`, [userId]);
    const roles = (await many<{ role: UserRole }>(c, 'select role from user_roles where user_id = $1', [userId])).map((r) => r.role);
    const onboarding: Record<string, unknown> = {};
    if (roles.includes('customer')) onboarding.customer = await customerOnboarding(c, userId);
    if (roles.includes('farmer')) onboarding.farmer = await farmerOnboarding(c, userId, u!);
    if (roles.includes('gig_worker')) onboarding.gig_worker = await workerOnboarding(c, userId, u!);
    const unread = await one<{ n: number }>(c, 'select count(*)::int n from notifications where user_id = $1 and read_at is null', [userId]);
    // Avatar ring colour and which Digital ID Pass a tap on the avatar opens.
    const id_pass = await passSummary(c, userId, roles, (u?.active_role as string | null) ?? null);
    const checkout_defaults = await one<{ default_fulfillment_mode: string | null; default_tip_cents: number | null }>(c,
      'select default_fulfillment_mode, default_tip_cents from user_preferences where user_id = $1', [userId]);
    return { user: u, roles, onboarding, unread_notifications: unread?.n ?? 0, payments_provider: pay.provider(), id_pass, checkout_defaults: checkout_defaults ?? null };
  });
}

async function customerOnboarding(c: Db, userId: string) {
  const p = await one<{ default_payment_method: string | null; payment_method_label: string | null; onboarded_at: string | null }>(c, 'select * from customer_profiles where user_id = $1', [userId]);
  const addr = await one<{ n: number }>(c, 'select count(*)::int n from customer_addresses where user_id = $1', [userId]);
  const steps = {
    profile: !!p,
    address: (addr?.n ?? 0) > 0,
    // A saved method only counts if it works with the active payment provider (ledger placeholder vs a real Stripe pm_...).
    payment_method: pay.provider() === 'ledger' ? !!p?.default_payment_method : !!p?.default_payment_method?.startsWith('pm_'),
  };
  return { steps, complete: Object.values(steps).every(Boolean), payment_method_label: p?.payment_method_label ?? null };
}

async function farmerOnboarding(c: Db, userId: string, u: Record<string, unknown>) {
  const farms = await many<Record<string, unknown>>(c, `select id, name, usda_inspection_number, inspection_verified_at, fsma_attested_at,
      cold_storage_attested_at, wps_attested_at, is_active, onboarding_status, onboarding_note from farms where owner_id = $1 order by created_at`, [userId]);
  const docs = await many<{ farm_id: string; doc_type: string; status: string; expires_at: string | null }>(c,
    'select farm_id, doc_type, status, expires_at from farm_compliance_docs where farm_id = any($1::uuid[])', [farms.map((f) => f.id)]);
  const payouts = pay.provider() === 'ledger' ? true : !!u.stripe_payouts_enabled;
  const legal = await agreementsIn(c, userId, 'farmer');
  const today = new Date().toISOString().slice(0, 10);
  const steps = {
    farm_profile: farms.length > 0,
    payouts,
    food_safety: farms.some((f) => f.fsma_attested_at || f.inspection_verified_at),
    wps_attestation: farms.some((f) => f.wps_attested_at),
    liability_insurance: docs.some((d) => d.doc_type === 'liability_insurance' && d.status === 'approved' && (!d.expires_at || String(d.expires_at).slice(0, 10) >= today)),
    w9: u.w9_status !== 'not_started' && !!u.w9_status,
    farm_approved: farms.some((f) => f.onboarding_status === 'approved'),
    // Only agreements marked enforced block; counsel-review drafts are shown but never block.
    agreements: !legal.blocking.length,
  };
  const ready = steps.farm_profile && steps.payouts && steps.farm_approved;
  return {
    steps,
    agreements_outstanding: legal.outstanding.length,
    complete: ready && steps.food_safety && steps.wps_attestation && steps.liability_insurance && steps.w9 && steps.agreements,
    // Spec hard gate: nothing is listed or sold until an admin-verified farm is approved.
    can_accept_orders: ready && steps.food_safety,
    can_post_shifts: ready && steps.wps_attestation && steps.agreements,
    farms: farms.map((f) => ({ ...f, meat_verified: !!(f.usda_inspection_number && f.inspection_verified_at), docs: docs.filter((d) => d.farm_id === f.id) })),
  };
}

async function workerOnboarding(c: Db, userId: string, u: Record<string, unknown>) {
  const w = await one<Record<string, unknown>>(c, 'select * from worker_profiles where user_id = $1', [userId]);
  const steps = {
    vehicle: !!w,
    vin_verified: !!w?.vehicle_verified,
    contractor_agreement: !!w?.contractor_agreement_at,
    background: w?.background_status === 'clear',
    background_status: (w?.background_status as string | undefined) ?? 'not_started',
    w9: u.w9_status !== 'not_started' && !!u.w9_status,
    emergency_contact: !!w?.emergency_contact_phone,
    selfie_required: !!w?.next_selfie_required,
    payouts: pay.provider() === 'ledger' ? true : !!u.stripe_payouts_enabled,
    cooler: w?.cooler_status ?? 'none',
    farm_labor: w?.labor_status ?? 'none',
    identity_basics: !!u.date_of_birth && !!u.state_code,
    gov_id: (w?.identity_status as string | undefined) ?? 'none',
    gps_permission: !!w?.gps_permission_granted,
    equipment: (w?.equipment_status as string | undefined) ?? 'none',
  };
  // Tier 1 / 2 / 3 checklist, badges and the background check policy (rules: src/domain/worker-gates.ts).
  const tiers = w ? await tierSummaryIn(c, userId) : null;
  const profile = w ? { ...w, checkr_candidate_id: undefined, vin: w.vin ? `***${String(w.vin).slice(-6)}` : null } : null;
  // Ready to work = Approved Worker (Tier 2). Background checks are enforced per gig by the policy, so a farm-only
  // worker can start supervised shifts while delivery gigs still show "background check not clear yet".
  return { steps, complete: !!tiers && (tiers.tier2.met || tiers.grace.active), profile, tiers };
}
