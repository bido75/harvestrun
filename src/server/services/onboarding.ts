// Customer, farmer and gig worker onboarding, compliance submissions and Stripe account setup.
import type { GeoPoint, VehicleType } from '@/domain/types';
import { asService, asUser, geoJson, many, one, point, type Db } from '../db';
import { env } from '../env';
import { conflict, forbidden, HttpError, invalid, notFound } from '../errors';
import { audit } from '../http';
import { geocode } from '../providers/maps';
import * as checkr from '../providers/checkr';
import { decodeVin } from '../providers/vin';
import { matchVehicle, normalizeVin, vinProblem } from '@/domain/vehicle';
import { ageOn, MIN_WORKER_AGE, stateFromAddress, US_STATE_CODES } from '@/domain/worker-gates';
import * as pay from '../providers/payments';
import { assertOwnUpload } from './uploads';
import { notify, notifyMany } from './notify';
import { me } from './accounts';
import { evaluateIn, recordLegacyContractorAcceptance } from './worker-gates';
import { recordRetention } from './retention';

const returnUrl = (path: string) => `${env.publicUrl.replace(/\/$/, '')}${path}`;

// ---------------------------------------------------------------------------
// Customer
// ---------------------------------------------------------------------------
export async function saveCustomerProfile(userId: string, p: { cold_chain_notes?: string | null; allergen_notes?: string | null }) {
  await asUser(userId, (c) =>
    c.query(
      `insert into customer_profiles (user_id, cold_chain_notes, allergen_notes, onboarded_at) values ($1, $2, $3, now())
       on conflict (user_id) do update set cold_chain_notes = excluded.cold_chain_notes, allergen_notes = excluded.allergen_notes`,
      [userId, p.cold_chain_notes ?? null, p.allergen_notes ?? null],
    ),
  );
  return me(userId);
}

export async function addAddress(userId: string, a: { label: string; address: string; location?: GeoPoint; gate_notes?: string | null; is_default?: boolean }) {
  let loc = a.location;
  let label = a.address;
  if (!loc) {
    const g = await geocode(a.address);
    if (!g) throw invalid('We could not find that address. Drop a pin (use my location) or check the spelling.');
    loc = { lat: g.lat, lng: g.lng };
    label = g.label;
  }
  return asUser(userId, async (c) => {
    const first = !(await one(c, 'select 1 from customer_addresses where user_id = $1', [userId]));
    if (a.is_default || first) await c.query('update customer_addresses set is_default = false where user_id = $1', [userId]);
    return one(
      c,
      `insert into customer_addresses (user_id, label, address, location, gate_notes, is_default) values ($1, $2, $3, $4, $5, $6)
       returning id, label, address, gate_notes, is_default, ${geoJson('location')} as location`,
      [userId, a.label, label, point(loc!.lng, loc!.lat), a.gate_notes ?? null, a.is_default || first],
    );
  });
}

export async function listAddresses(userId: string) {
  return asUser(userId, (c) => many(c, `select id, label, address, gate_notes, is_default, ${geoJson('location')} as location from customer_addresses where user_id = $1 order by is_default desc, created_at`, [userId]));
}

export async function deleteAddress(userId: string, id: string) {
  await asUser(userId, (c) => c.query('delete from customer_addresses where id = $1 and user_id = $2', [id, userId]));
  return listAddresses(userId);
}

async function ensureStripeCustomer(c: Db, userId: string) {
  const u = await one<{ email: string; full_name: string; stripe_customer_id: string | null }>(c, 'select email, full_name, stripe_customer_id from users where id = $1', [userId]);
  if (u!.stripe_customer_id) return u!.stripe_customer_id;
  const id = await pay.createCustomer(u!.email, u!.full_name, userId);
  await c.query('update users set stripe_customer_id = $2 where id = $1', [userId, id]);
  return id;
}

/** Returns a hosted Stripe page to save a card, or (ledger mode) records a ledger payment method. */
export async function startPaymentMethodSetup(userId: string, returnPath: string) {
  if (pay.provider() === 'ledger') {
    await asService((c) =>
      c.query(
        `insert into customer_profiles (user_id, default_payment_method, payment_method_label, onboarded_at) values ($1, 'ledger', 'Ledger test account (no card)', now())
         on conflict (user_id) do update set default_payment_method = 'ledger', payment_method_label = 'Ledger test account (no card)'`,
        [userId],
      ),
    );
    return { mode: 'ledger' as const, url: null };
  }
  const customer = await asService((c) => ensureStripeCustomer(c, userId));
  return { mode: 'stripe' as const, url: await pay.paymentMethodSetupUrl(customer, userId, returnUrl(returnPath)) };
}

/** Stores a Stripe card as the user's default payment method (used by the webhook and by the in-app sync). */
export async function savePaymentMethod(userId: string, pm: string) {
  const label = await pay.describePaymentMethod(pm);
  await asService((c) => c.query(
    `insert into customer_profiles (user_id, default_payment_method, payment_method_label) values ($1, $2, $3)
     on conflict (user_id) do update set default_payment_method = excluded.default_payment_method, payment_method_label = excluded.payment_method_label`,
    [userId, pm, label]));
}

/**
 * Pulls the card saved on Stripe into the user's profile. The checkout.session.completed webhook does
 * the same thing, but it never arrives when the server is not reachable from Stripe (local dev without
 * `stripe listen`, or a wrong STRIPE_WEBHOOK_SECRET), so the app calls this when the person comes back.
 * With a session id, the card from that session is used after checking it belongs to this user;
 * otherwise the newest card on the user's Stripe customer is used.
 */
export async function syncPaymentMethod(userId: string, sessionId?: string) {
  if (pay.provider() === 'ledger') return me(userId);
  const u = await asService((c) => one<{ stripe_customer_id: string | null }>(c, 'select stripe_customer_id from users where id = $1', [userId]));
  const customer = u?.stripe_customer_id;
  if (!customer) return me(userId);
  let pm: string | null = null;
  if (sessionId) {
    const s = await pay.setupSessionResult(sessionId);
    if (s.mode !== 'setup' || s.userId !== userId || s.customerId !== customer) throw forbidden('This card setup belongs to another account');
    pm = s.paymentMethod;
  }
  pm ??= await pay.newestCard(customer);
  if (pm) await savePaymentMethod(userId, pm);
  return me(userId);
}

// ---------------------------------------------------------------------------
// Connect Express (farmers and workers)
// ---------------------------------------------------------------------------
export async function startPayoutOnboarding(userId: string, kind: 'farmer' | 'gig_worker', returnPath: string) {
  if (pay.provider() === 'ledger') return { mode: 'ledger' as const, url: null };
  return asService(async (c) => {
    const u = await one<{ email: string; stripe_account_id: string | null }>(c, 'select email, stripe_account_id from users where id = $1', [userId]);
    let acct = u!.stripe_account_id;
    if (!acct) {
      acct = await pay.createExpressAccount(u!.email, userId, kind);
      await c.query('update users set stripe_account_id = $2 where id = $1', [userId, acct]);
    }
    return { mode: 'stripe' as const, url: await pay.onboardingLink(acct, returnUrl(returnPath)) };
  });
}

export async function refreshPayoutStatus(userId: string) {
  if (pay.provider() === 'ledger') return me(userId);
  await asService(async (c) => {
    const u = await one<{ stripe_account_id: string | null }>(c, 'select stripe_account_id from users where id = $1', [userId]);
    if (!u?.stripe_account_id) return;
    const s = await pay.accountStatus(u.stripe_account_id);
    await c.query('update users set stripe_charges_enabled = $2, stripe_payouts_enabled = $3, stripe_details_submitted = $4 where id = $1', [userId, s.charges_enabled, s.payouts_enabled, s.details_submitted]);
  });
  return me(userId);
}

export async function payoutDashboard(userId: string) {
  if (pay.provider() === 'ledger') return { mode: 'ledger' as const, url: null };
  const u = await asService((c) => one<{ stripe_account_id: string | null }>(c, 'select stripe_account_id from users where id = $1', [userId]));
  if (!u?.stripe_account_id) throw invalid('Set up payouts first');
  return { mode: 'stripe' as const, url: await pay.dashboardLink(u.stripe_account_id) };
}

// ---------------------------------------------------------------------------
// Farmer
// ---------------------------------------------------------------------------
export interface FarmInput {
  name: string;
  tagline?: string | null;
  description?: string | null;
  address: string;
  location?: GeoPoint;
  service_radius_miles?: number;
  operating_hours?: string | null;
  pickup_instructions?: string | null;
  supports_express?: boolean;
  supports_batch?: boolean;
  supports_hybrid_pick?: boolean;
  state_code?: string | null;
}

export async function upsertFarm(userId: string, input: FarmInput, farmId?: string) {
  let loc = input.location;
  let address = input.address;
  if (!loc) {
    const g = await geocode(input.address);
    if (!g) throw invalid('We could not locate that farm address. Use "Set from my location" while standing at the farm.');
    loc = { lat: g.lat, lng: g.lng };
    address = g.label;
  }
  // The farm's state decides which state addendum workers and the farmer accept for its gigs.
  const state = input.state_code?.toUpperCase() ?? stateFromAddress(address) ?? stateFromAddress(input.address);
  if (state && !US_STATE_CODES.has(state)) throw invalid('Pick a US state');
  return asUser(userId, async (c) => {
    const vals = [input.name, input.tagline ?? null, input.description ?? null, address, point(loc!.lng, loc!.lat), input.service_radius_miles ?? 25,
      input.operating_hours ?? null, input.pickup_instructions ?? null, input.supports_express ?? true, input.supports_batch ?? true, input.supports_hybrid_pick ?? false, state ?? null];
    if (farmId) {
      const f = await one(c, `update farms set name=$2, tagline=$3, description=$4, address=$5, location=$6, service_radius_miles=$7, operating_hours=$8,
          pickup_instructions=$9, supports_express=$10, supports_batch=$11, supports_hybrid_pick=$12, state_code=coalesce($13, state_code), updated_at=now()
        where id = $1 and owner_id = $14 returning id`, [farmId, ...vals, userId]);
      if (!f) throw notFound('Farm');
      return f;
    }
    return one(c, `insert into farms (name, tagline, description, address, location, service_radius_miles, operating_hours, pickup_instructions,
        supports_express, supports_batch, supports_hybrid_pick, state_code, owner_id) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) returning id`, [...vals, userId]);
  });
}

export async function attestFarm(userId: string, farmId: string, a: { fsma?: boolean; cold_storage?: boolean; wps?: boolean }, ip: string) {
  return asUser(userId, async (c) => {
    const f = await one(c, `update farms set
        fsma_attested_at = case when $2 then coalesce(fsma_attested_at, now()) else fsma_attested_at end,
        cold_storage_attested_at = case when $3 then coalesce(cold_storage_attested_at, now()) else cold_storage_attested_at end,
        wps_attested_at = case when $4 then coalesce(wps_attested_at, now()) else wps_attested_at end,
        updated_at = now()
      where id = $1 and owner_id = $5 returning id`, [farmId, !!a.fsma, !!a.cold_storage, !!a.wps, userId]);
    if (!f) throw notFound('Farm');
    await audit(c, userId, 'farm.attest', 'farm', farmId, a, ip);
    return f;
  }).then(async (f) => ({ ...f, onboarding_status: await asService((s) => recomputeFarmOnboarding(s, farmId)) }));
}

export async function submitComplianceDoc(userId: string, farmId: string, d: { doc_type: string; upload_id: string; inspection_number?: string | null; expires_at?: string | null }, ip: string) {
  return asUser(userId, async (c) => {
    if (!(await one(c, 'select 1 from farms where id = $1 and owner_id = $2', [farmId, userId]))) throw notFound('Farm');
    await assertOwnUpload(c, userId, d.upload_id, ['compliance_doc']);
    if (['usda_grant_of_inspection', 'state_meat_inspection'].includes(d.doc_type) && !d.inspection_number?.trim()) {
      throw invalid('Enter the establishment / inspection number shown on the certificate');
    }
    if (d.doc_type === 'liability_insurance' && !d.expires_at) throw invalid('Enter the policy expiry date');
    if (d.expires_at && Date.parse(d.expires_at) < Date.now()) throw invalid('That document has already expired');
    const doc = await one(c, `insert into farm_compliance_docs (farm_id, doc_type, upload_id, inspection_number, expires_at) values ($1, $2, $3, $4, $5) returning *`, [
      farmId, d.doc_type, d.upload_id, d.inspection_number?.trim() ?? null, d.expires_at ?? null,
    ]);
    await c.query("update farms set onboarding_status = 'under_review', updated_at = now() where id = $1 and onboarding_status = 'pending_docs'", [farmId]);
    await audit(c, userId, 'compliance.submit', 'farm', farmId, { doc_type: d.doc_type }, ip);
    const admins = await many<{ user_id: string }>(c, "select user_id from user_roles where role = 'admin'");
    await asService((s) => notifyMany(s, admins.map((a) => a.user_id), 'compliance_submitted', 'Compliance document to review', `A ${d.doc_type.replace(/_/g, ' ')} was submitted.`, { farm_id: farmId }));
    return doc;
  });
}

/**
 * Spec hard gate: a farm is listed only once approved. It is approved automatically when it has
 * food-safety cover (FSMA attestation or a verified meat inspection), the EPA WPS / water & shade
 * attestation, and admin-approved, unexpired liability insurance. Admins can also reject a farm.
 */
export async function recomputeFarmOnboarding(c: Db, farmId: string) {
  const f = await one<{ onboarding_status: string; owner_id: string; name: string; ok: boolean; has_docs: boolean }>(c,
    `select f.onboarding_status, f.owner_id, f.name,
            (f.fsma_attested_at is not null or app.farm_meat_verified(f.id)) and f.wps_attested_at is not null
              and exists (select 1 from farm_compliance_docs d where d.farm_id = f.id and d.doc_type = 'liability_insurance' and d.status = 'approved'
                            and (d.expires_at is null or d.expires_at >= current_date)) as ok,
            exists (select 1 from farm_compliance_docs d where d.farm_id = f.id and d.status = 'pending') as has_docs
       from farms f where f.id = $1 for update`, [farmId]);
  if (!f || f.onboarding_status === 'rejected') return f?.onboarding_status ?? null;
  const next = f.ok ? 'approved' : f.has_docs ? 'under_review' : f.onboarding_status === 'approved' ? 'pending_docs' : f.onboarding_status;
  if (next !== f.onboarding_status) {
    await c.query('update farms set onboarding_status = $2, updated_at = now() where id = $1', [farmId, next]);
    if (next === 'approved') await notify(c, f.owner_id, 'compliance', 'Farm approved', `${f.name} is now listed for customers.`, { farm_id: farmId });
    if (f.onboarding_status === 'approved') await notify(c, f.owner_id, 'compliance', 'Farm hidden from customers', `${f.name} needs current documents (insurance or food safety) to stay listed.`, { farm_id: farmId });
  }
  return next;
}

// ---------------------------------------------------------------------------
// Gig worker
// ---------------------------------------------------------------------------
export async function saveWorkerProfile(userId: string, p: { vehicle_type: VehicleType; vehicle_description?: string | null; license_last4?: string | null }) {
  return asUser(userId, async (c) => {
    // A new vehicle type must be re-matched against the VIN before it unlocks bulk orders.
    await c.query(
      `insert into worker_profiles (user_id, vehicle_type, vehicle_description, license_last4, background_status) values ($1, $2, $3, $4, 'not_started')
       on conflict (user_id) do update set vehicle_type = excluded.vehicle_type, vehicle_description = excluded.vehicle_description, license_last4 = excluded.license_last4,
         vehicle_verified = worker_profiles.vehicle_verified and worker_profiles.vehicle_type = excluded.vehicle_type`,
      [userId, p.vehicle_type, p.vehicle_description ?? null, p.license_last4 ?? null],
    );
  }).then(() => me(userId));
}

/** NHTSA vPIC lookup: the decoded body class must match the declared vehicle type. */
export async function verifyVehicle(userId: string, rawVin: string, ip: string) {
  const vin = normalizeVin(rawVin);
  const problem = vinProblem(vin);
  if (problem) throw invalid(problem);
  const w = await asUser(userId, (c) => one<{ vehicle_type: VehicleType }>(c, 'select vehicle_type from worker_profiles where user_id = $1', [userId]));
  if (!w) throw invalid('Add your vehicle details first');
  const d = await decodeVin(vin);
  const decodeFailed = !d.make && !d.body_class;
  const m = decodeFailed ? { verified: false, note: `NHTSA could not decode this VIN${d.error_text ? `: ${d.error_text}` : ''}` } : matchVehicle(w.vehicle_type, d.body_class);
  await asUser(userId, async (c) => {
    await c.query(
      `update worker_profiles set vin = $2, vehicle_make = $3, vehicle_model = $4, vehicle_year = $5::int, vehicle_body_class = $6, vehicle_verified = $7, vehicle_verify_note = $8,
         vehicle_description = coalesce(nullif(trim(concat_ws(' ', $5::int::text, initcap($3::text), $4::text)), ''), vehicle_description)
       where user_id = $1`,
      [userId, vin, d.make, d.model, d.year, d.body_class, m.verified, m.note]);
    await audit(c, userId, 'worker.vin_check', 'user', userId, { vin_last6: vin.slice(-6), body_class: d.body_class, verified: m.verified }, ip);
  });
  return { verified: m.verified, note: m.note, decoded: d, me: await me(userId) };
}

function splitName(full: string) {
  const parts = full.trim().split(/\s+/);
  return { first: parts[0] ?? full, last: parts.length > 1 ? parts.slice(1).join(' ') : parts[0] ?? full };
}

/**
 * Checkr-Hosted Apply: create the candidate (once) and an invitation. Checkr collects the SSN,
 * FCRA disclosures and consent. Staging returns the invitation URL straight away.
 */
export async function startBackgroundCheck(userId: string, ip: string) {
  const w = await asService((c) => one<{ email: string; full_name: string; phone: string | null; checkr_candidate_id: string | null; background_status: string; contractor_agreement_at: string | null; checkr_invitation_url: string | null }>(c,
    `select u.email, u.full_name, u.phone, w.checkr_candidate_id, w.background_status, w.contractor_agreement_at, w.checkr_invitation_url
       from users u join worker_profiles w on w.user_id = u.id where u.id = $1`, [userId]));
  if (!w) throw invalid('Add your vehicle details first');
  if (!w.contractor_agreement_at) throw invalid('Accept the independent contractor agreement first');
  if (['pending', 'clear'].includes(w.background_status)) throw conflict(w.background_status === 'clear' ? 'Your background check is already clear' : 'Your background check is already in progress');
  let candidateId = w.checkr_candidate_id;
  if (!candidateId) {
    const n = splitName(w.full_name);
    candidateId = (await checkr.createCandidate({ email: w.email, firstName: n.first, lastName: n.last, phone: w.phone, userId })).id;
    await asService((c) => c.query('update worker_profiles set checkr_candidate_id = $2 where user_id = $1', [userId, candidateId]));
  }
  const inv = await checkr.createInvitation(candidateId);
  await asService(async (c) => {
    await c.query(`update worker_profiles set checkr_invitation_id = $2, checkr_invitation_url = $3, background_status = 'invitation_sent', background_updated_at = now(),
                     checkr_report_id = null, checkr_result = null where user_id = $1`, [userId, inv.id, inv.invitation_url ?? null]);
    await audit(c, userId, 'worker.checkr_invitation', 'user', userId, { invitation_id: inv.id }, ip);
  });
  return { invitation_url: inv.invitation_url ?? null, status: 'invitation_sent', me: await me(userId) };
}

/** Pull the latest invitation/report state from Checkr (for local development where webhooks can't reach you). */
export async function refreshBackgroundCheck(userId: string) {
  const w = await asService((c) => one<{ checkr_invitation_id: string | null; checkr_report_id: string | null }>(c,
    'select checkr_invitation_id, checkr_report_id from worker_profiles where user_id = $1', [userId]));
  if (!w?.checkr_invitation_id && !w?.checkr_report_id) throw invalid('Start the background check first');
  let reportId = w.checkr_report_id;
  if (!reportId && w.checkr_invitation_id) {
    const inv = await checkr.getInvitation(w.checkr_invitation_id);
    reportId = inv.report_id ?? null;
    if (inv.status === 'completed') await applyBackgroundStatus(userId, { status: 'pending', reportId, source: 'poll' });
  }
  if (reportId) {
    const r = await checkr.getReport(reportId);
    await applyBackgroundStatus(userId, { status: checkr.statusForReport(r), reportId: r.id, result: r.result, source: 'poll' });
  }
  return me(userId);
}

/** Single place that moves a worker's background status (webhooks and polling both land here). */
export async function applyBackgroundStatus(userId: string, s: { status: 'pending' | 'clear' | 'consider' | 'suspended'; reportId?: string | null; result?: string | null; adjudication?: string | null; source: string }) {
  await asService(async (c) => {
    const before = await one<{ background_status: string }>(c, 'select background_status from worker_profiles where user_id = $1 for update', [userId]);
    if (!before) return;
    // A final 'clear' is never downgraded to 'pending' by a late or replayed event.
    const status = before.background_status === 'clear' && s.status === 'pending' ? 'clear' : s.status;
    await c.query(
      `update worker_profiles set background_status = $2, checkr_report_id = coalesce($3, checkr_report_id), checkr_result = coalesce($4, checkr_result),
         checkr_adjudication = coalesce($5, checkr_adjudication), background_updated_at = now(),
         is_online = case when $2 = 'clear' then is_online else false end
       where user_id = $1`,
      [userId, status, s.reportId ?? null, s.result ?? null, s.adjudication ?? null]);
    if (before.background_status !== status) {
      const msg = {
        pending: ['Background check submitted', 'Checkr is processing your report. This usually takes 1–3 days.'],
        clear: ['Background check clear', 'You can go online and claim gigs once the rest of onboarding is done.'],
        consider: ['Background check needs review', 'HarvestRun will review the report. Checkr will contact you before any decision.'],
        suspended: ['Background check paused', 'Checkr needs more information from you. Check your email from Checkr.'],
      }[status];
      await notify(c, userId, 'verification', msg[0], msg[1], {});
      if (status === 'consider') {
        const admins = await many<{ user_id: string }>(c, "select user_id from user_roles where role = 'admin'");
        await notifyMany(c, admins.map((a) => a.user_id), 'verification', 'Background report to adjudicate', 'A Checkr report came back "consider".', { worker_id: userId });
      }
    }
    await audit(c, null, `worker.background.${status}`, 'user', userId, { source: s.source, report_id: s.reportId ?? null });
  });
}

export async function submitW9(userId: string, w: { legal_name: string; tax_classification: string; tin_last4: string; signature_name: string; certify: boolean }, ip: string) {
  if (!w.certify) throw invalid('Certify the W-9 statements to continue');
  if (w.signature_name.trim().toLowerCase() !== w.legal_name.trim().toLowerCase()) throw invalid('Type your legal name exactly as your signature');
  await asService(async (c) => {
    await c.query(`update users set w9_status = 'submitted', w9_legal_name = $2, w9_tax_classification = $3, w9_tin_last4 = $4, w9_signed_at = now(), updated_at = now() where id = $1`,
      [userId, w.legal_name.trim(), w.tax_classification, w.tin_last4]);
    await audit(c, userId, 'user.w9_submitted', 'user', userId, { tax_classification: w.tax_classification }, ip);
  });
  return me(userId);
}

export async function saveEmergencyContact(userId: string, p: { name: string; phone: string }) {
  return asUser(userId, async (c) => {
    const r = await one(c, 'update worker_profiles set emergency_contact_name = $2, emergency_contact_phone = $3 where user_id = $1 returning user_id', [userId, p.name, p.phone]);
    if (!r) throw invalid('Add your vehicle details first');
  }).then(() => me(userId));
}

export async function acceptContractorAgreement(userId: string, ip: string, userAgent: string | null = null) {
  await asUser(userId, async (c) => {
    const r = await one(c, 'update worker_profiles set contractor_agreement_at = coalesce(contractor_agreement_at, now()) where user_id = $1 returning user_id', [userId]);
    if (!r) throw invalid('Add your vehicle details first');
    await audit(c, userId, 'worker.contractor_agreement', 'user', userId, {}, ip);
  });
  // Versioned evidence of which agreement text was accepted (the one-tap button and the agreements flow record the same row).
  await asService((c) => recordLegacyContractorAcceptance(c, userId, { ip, userAgent }));
  return me(userId);
}

// ---------------------------------------------------------------------------
// 3-tier verification inputs (Tier 1 identity basics, Tier 2 GPS, equipment track)
// ---------------------------------------------------------------------------

/** Legal date of birth and home state (decides the state addendum). Workers must be 18 or older. */
export async function saveIdentityBasics(userId: string, p: { date_of_birth: string; state_code: string }, ip: string) {
  const state = p.state_code.toUpperCase();
  if (!US_STATE_CODES.has(state)) throw invalid('Pick a US state');
  const todayIso = new Date().toISOString().slice(0, 10);
  if (p.date_of_birth > todayIso || p.date_of_birth < '1900-01-01') throw invalid('Enter a valid date of birth');
  return asService(async (c) => {
    const roles = (await many<{ role: string }>(c, 'select role from user_roles where user_id = $1', [userId])).map((r) => r.role);
    if (roles.includes('gig_worker') && ageOn(p.date_of_birth, todayIso) < MIN_WORKER_AGE) throw invalid(`Gig workers must be ${MIN_WORKER_AGE} or older`);
    await c.query('update users set date_of_birth = $2, state_code = $3, updated_at = now() where id = $1', [userId, p.date_of_birth, state]);
    await recordRetention(c, 'identity', userId);
    await audit(c, userId, 'user.identity_basics', 'user', userId, { state_code: state }, ip);
    if (roles.includes('gig_worker')) await evaluateIn(c, userId);
  }, userId).then(() => me(userId));
}

/** The app reports the OS location permission; GPS during active gigs is a Tier 2 requirement. */
export async function setGpsPermission(userId: string, granted: boolean) {
  return asUser(userId, async (c) => {
    const r = await one(c, `update worker_profiles set gps_permission_granted = $2, gps_permission_at = case when $2 then now() else gps_permission_at end
                             where user_id = $1 returning user_id`, [userId, granted]);
    if (!r) throw invalid('Add your vehicle details first');
  }).then(() => me(userId));
}

/** Government ID photo for workers without a driver's licence on file. Reviewed in the admin gear & ID queue. */
export async function submitIdentityDoc(userId: string, p: { upload_id: string; doc_type: 'state_id' | 'passport' | 'drivers_license' | 'other' }) {
  return asService(async (c) => {
    await assertOwnUpload(c, userId, p.upload_id, ['compliance_doc', 'other']);
    const w = await one<{ identity_status: string }>(c, 'select identity_status from worker_profiles where user_id = $1 for update', [userId]);
    if (!w) throw invalid('Add your vehicle details first');
    if (w.identity_status === 'approved') throw conflict('Your government ID is already verified');
    await c.query("update worker_profiles set identity_status = 'pending', identity_upload_id = $2, identity_doc_type = $3 where user_id = $1", [userId, p.upload_id, p.doc_type]);
    await recordRetention(c, 'identity', userId);
    const admins = await many<{ user_id: string }>(c, "select user_id from user_roles where role = 'admin'");
    await notifyMany(c, admins.map((a) => a.user_id), 'admin_queue', 'Government ID to review', 'A gig worker uploaded a government ID.', { worker_id: userId });
  }, userId).then(() => me(userId));
}

/** Ask to be approved for equipment gigs (tractors, forklifts, skid steers). Needs Trusted Worker to claim. */
export async function requestEquipmentOperator(userId: string, experience: string) {
  return asService(async (c) => {
    const w = await one<{ equipment_status: string }>(c, 'select equipment_status from worker_profiles where user_id = $1 for update', [userId]);
    if (!w) throw invalid('Add your vehicle details first');
    if (w.equipment_status === 'approved') throw conflict('You are already an approved equipment operator');
    await c.query("update worker_profiles set equipment_status = 'pending', equipment_experience = $2 where user_id = $1", [userId, experience]);
  }, userId).then(() => me(userId));
}

export async function submitCoolerVerification(userId: string, uploadId: string) {
  return asUser(userId, async (c) => {
    await assertOwnUpload(c, userId, uploadId, ['cooler_verification']);
    const r = await one(c, "update worker_profiles set cooler_status = 'pending', cooler_upload_id = $2 where user_id = $1 returning user_id", [userId, uploadId]);
    if (!r) throw invalid('Add your vehicle details first');
  }).then(() => me(userId));
}

export async function requestFarmLabor(userId: string) {
  return asUser(userId, async (c) => {
    const r = await one(c, "update worker_profiles set labor_status = 'pending', labor_safety_ack_at = now() where user_id = $1 returning user_id", [userId]);
    if (!r) throw invalid('Add your vehicle details first');
  }).then(() => me(userId));
}

export async function setOnline(userId: string, online: boolean, loc?: { lat: number; lng: number; accuracy_m?: number }) {
  // Going online follows the tier model: Approved Worker (Tier 2) or legacy grace, never a blanket background check.
  // Which gigs still need a clear check (high-risk kinds, or after the first N gigs) is decided per claim.
  if (online) await asService((c) => evaluateIn(c, userId));
  return asUser(userId, async (c) => {
    const w = await one<{ contractor_agreement_at: string | null; next_selfie_required: boolean; tier2_active_worker: boolean; grace: boolean; tier2_missing: string[] }>(c,
      `select contractor_agreement_at, next_selfie_required, tier2_active_worker, coalesce(tier_grace_until >= current_date, false) as grace, tier2_missing
         from worker_profiles where user_id = $1`, [userId]);
    if (online && w?.next_selfie_required) throw new HttpError(403, 'Take a quick selfie check before going online', 'selfie_required');
    if (!w) throw invalid('Finish gig worker onboarding first');
    if (online && !w.contractor_agreement_at) throw forbidden('Accept the independent contractor agreement before going online');
    if (online && !w.tier2_active_worker && !w.grace) {
      throw forbidden(`Finish Approved Worker (Tier 2) before going online: ${w.tier2_missing?.[0] ?? 'finish onboarding'}`);
    }
    await c.query(
      `update worker_profiles set is_online = $2,
         current_location = coalesce($3::geography, current_location), location_accuracy_m = coalesce($4, location_accuracy_m),
         location_updated_at = case when $3::geography is null then location_updated_at else now() end
       where user_id = $1`,
      [userId, online, loc ? point(loc.lng, loc.lat) : null, loc?.accuracy_m ?? null],
    );
    return one(c, `select user_id, is_online, ${geoJson('current_location')} as current_location from worker_profiles where user_id = $1`, [userId]);
  });
}

export async function registerPushToken(userId: string, token: string, platform: string) {
  await asUser(userId, (c) => c.query('insert into push_tokens (user_id, token, platform) values ($1, $2, $3) on conflict (token) do update set user_id = excluded.user_id', [userId, token, platform]));
  return { ok: true };
}

export { conflict };
