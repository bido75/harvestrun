// Profile & Preferences center and the Digital ID Pass, end to end on the test database.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as authRoute from '@/app/api/auth/[action]+api';
import * as meRoute from '@/app/api/me+api';
import * as uploads from '@/app/api/uploads+api';
import * as uploadFile from '@/app/api/uploads/[id]+api';
import * as feedRoute from '@/app/api/worker/feed+api';
import * as idPassRoute from '@/app/api/v1/id-pass+api';
import * as verifyRoute from '@/app/api/v1/verify-id+api';
import * as profileRoute from '@/app/api/v1/profile+api';
import * as profileAction from '@/app/api/v1/profile/[action]+api';
import { FORBIDDEN_PASS_KEYS } from '@/domain/id-pass';
import { pool } from '@/server/db';
import { mintPassToken } from '@/server/id-pass-token';
import { getObject } from '@/server/providers/storage';
import { reviewSelfie } from '@/server/services/safety';
import { call, IDS, PASSWORD, sql } from './helpers';

const T: Record<string, string> = {};
async function login(email: string, password = PASSWORD) {
  const r = await call(authRoute.POST, 'POST', '/api/auth/login', { params: { action: 'login' }, body: { email, password } });
  return r;
}
async function signUp(roles: string[], name = 'Pat Tester') {
  const email = `pass-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
  const r = await call(authRoute.POST, 'POST', '/api/auth/signup', { params: { action: 'signup' }, body: { email, password: 'long-enough-password-1', full_name: name, roles } });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  const me = await call(meRoute.GET, 'GET', '/api/me', { token: r.json.access_token });
  return { token: r.json.access_token as string, refresh: r.json.refresh_token as string, id: me.json.user.id as string, email };
}
const pass = (token: string, role: string) => call(idPassRoute.GET, 'GET', '/api/v1/id-pass', { token, query: { role } });
const verify = (token: string, qr: string, location?: object) => call(verifyRoute.POST, 'POST', '/api/v1/verify-id', { token, body: { token: qr, location } });
const action = (token: string, a: string, body: unknown = {}) => call(profileAction.POST, 'POST', `/api/v1/profile/${a}`, { token, params: { action: a }, body });

/** Every key anywhere in a JSON value. */
function keysOf(v: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(v)) v.forEach((x) => keysOf(x, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.add(k); keysOf(x, out); }
  return out;
}
const leaks = (v: unknown) => [...keysOf(v)].filter((k) => FORBIDDEN_PASS_KEYS.includes(k));

/** A cleared, fully verified gig worker created for this file (so seeded workers stay untouched). */
async function clearedWorker() {
  const w = await signUp(['gig_worker'], 'Quinn Partner Hale');
  await sql(`insert into worker_profiles (user_id, vehicle_type, background_status, contractor_agreement_at, has_insulated_cooler, cooler_status, vehicle_verified,
             vehicle_make, vehicle_model, vehicle_year, license_status, license_expires_at, insurance_status, insurance_expires_at, emergency_contact_name, emergency_contact_phone, license_last4)
             values ($1, 'pickup_truck', 'clear', now(), true, 'approved', true, 'FORD', 'F-150', 2020, 'approved', current_date + 400, 'approved', current_date + 200, 'Kim Hale', '+15555550199', '4321')`, [w.id]);
  await sql("update users set email_verified_at = now(), phone = '+15555550198' where id = $1", [w.id]);
  return w;
}

beforeAll(async () => {
  for (const who of ['jordan', 'sam', 'marcus', 'admin']) {
    const r = await login(`${who}@demo.harvestrun.app`);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    T[who] = r.json.access_token;
  }
});
afterAll(async () => { await pool().end(); });

describe('Digital ID Pass', () => {
  it('gives a cleared gig worker an unlocked Verified Independent Partner Pass with a 60-second QR and no personal data', async () => {
    const w = await clearedWorker();
    const r = await pass(w.token, 'gig_worker');
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.pass.title).toBe('Verified Independent Partner Pass');
    expect(JSON.stringify(r.json).toLowerCase()).not.toContain('employee id');
    expect(r.json.pass.badge_id).toMatch(/^HR-W-\d{4,}$/);
    expect(r.json.pass.unlocked).toBe(true);
    expect(r.json.pass.status_label).toBe('ACTIVE • CLEARED');
    expect(r.json.pass.badges).toEqual(expect.arrayContaining(['Cold-Chain Certified ≤ 40°F', 'Pickup Truck / Trailer', 'Livestock Hauler']));
    expect(leaks(r.json)).toEqual([]);
    // The QR payload itself carries only the badge, role, times and a nonce.
    const payload = JSON.parse(Buffer.from(r.json.qr.token.split('.')[1], 'base64url').toString());
    expect(Object.keys(payload).sort()).toEqual(['b', 'exp', 'iat', 'n', 'r', 'v']);
    expect(payload.exp - payload.iat).toBe(60);
    expect(r.json.qr.token).not.toContain(w.id);
    expect(r.json.qr.refresh_in_s).toBe(30);
  });

  it('keeps the worker pass locked with no QR until licence, insurance, Checkr and payouts are all in place', async () => {
    const w = await signUp(['gig_worker'], 'Lee Pending');
    await sql(`insert into worker_profiles (user_id, background_status, license_status, insurance_status) values ($1, 'pending', 'approved', 'none')`, [w.id]);
    await sql("update worker_profiles set license_expires_at = current_date + 100 where user_id = $1", [w.id]);
    const r = await pass(w.token, 'gig_worker');
    expect(r.json.pass.unlocked).toBe(false);
    expect(r.json.qr).toBeNull();
    expect(r.json.pass.ring).toBe('pending');
    // A new worker (under the gig threshold) isn't held back by a background check that is still running.
    expect(r.json.pass.missing).toEqual(['Auto insurance approved and in date']);
    await sql('update worker_profiles set completed_gigs = 10 where user_id = $1', [w.id]);
    expect((await pass(w.token, 'gig_worker')).json.pass.missing).toEqual(['Checkr background check is clear', 'Auto insurance approved and in date']);
    // An expired, previously approved insurance turns the ring red.
    await sql("update worker_profiles set background_status = 'clear', insurance_status = 'approved', insurance_expires_at = current_date - 1 where user_id = $1", [w.id]);
    const r2 = await pass(w.token, 'gig_worker');
    expect(r2.json.pass.ring).toBe('suspended');
    const me = await call(meRoute.GET, 'GET', '/api/me', { token: w.token });
    expect(me.json.id_pass).toMatchObject({ role: 'gig_worker', ring: 'suspended' });
  });

  it('lets a farmer verify a worker at the gate, logs the scan, and shows only public details', async () => {
    const w = await clearedWorker();
    const { json } = await pass(w.token, 'gig_worker');
    const v = await verify(T.sam, json.qr.token, { lat: 39.81, lng: -75.83 });
    expect(v.status, JSON.stringify(v.json)).toBe(200);
    expect(v.json.result).toBe('valid');
    expect(v.json.message).toBe('Verified Active Credential');
    expect(v.json.subject.display_name).toBe('Quinn H.');
    expect(v.json.subject.badge_id).toBe(json.pass.badge_id);
    expect(v.json.subject.details.vehicle).toBe('2020 FORD F-150');
    expect(leaks(v.json)).toEqual([]);
    expect(JSON.stringify(v.json)).not.toMatch(/4321|5555550199|5555550198|Kim Hale/);
    const [log] = await sql('select result, verifier_user_id, subject_role, location is not null as has_loc from digital_id_verifications where subject_user_id = $1', [w.id]);
    expect(log).toMatchObject({ result: 'valid', verifier_user_id: IDS.sam, subject_role: 'gig_worker', has_loc: true });
  });

  it('refuses expired, tampered, foreign and suspended-since-minted codes', async () => {
    const w = await clearedWorker();
    const { json } = await pass(w.token, 'gig_worker');
    const old = mintPassToken(json.pass.badge_id, 'gig_worker', Math.floor(Date.now() / 1000) - 120);
    expect((await verify(T.sam, old.token)).json.result).toBe('expired');
    const [h, body, sig] = json.qr.token.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), b: 'HR-W-1001' })).toString('base64url');
    expect((await verify(T.sam, `${h}.${forged}.${sig}`)).json.result).toBe('invalid');
    expect((await verify(T.sam, 'hr1.eyJ2IjoxfQ.bad-signature-here')).json.result).toBe('invalid');
    // Suspended a second after the code was shown: the live status check still refuses it.
    await sql('update worker_profiles set driving_suspended_at = now() where user_id = $1', [w.id]);
    const v = await verify(T.sam, json.qr.token);
    expect(v.json.result).toBe('inactive');
    expect(v.json.subject.avatar_upload_id).toBeUndefined();
    const rows = await sql('select result from digital_id_verifications where subject_user_id = $1 order by verified_at', [w.id]);
    expect(rows.map((r) => r.result)).toEqual(['expired', 'inactive']);
  });

  it('shows the farm owner a customer’s live-animal ownership at their farm only', async () => {
    await sql('update users set email_verified_at = coalesce(email_verified_at, now()) where id = $1', [IDS.jordan]);
    const mine = await pass(T.jordan, 'customer');
    expect(mine.json.pass.title).toBe('Verified Member & Ownership Pickup Pass');
    expect(mine.json.pass.badge_id).toMatch(/^HR-C-\d+$/);
    expect(mine.json.pass.details.ownership.map((a: { ear_tag: string }) => a.ear_tag)).toContain('G-099');
    expect(mine.json.pass.details.delivery_zone).toBe('Elkton, MD 21921');
    expect(JSON.stringify(mine.json)).not.toContain('210 Main St');
    const atShepherd = await verify(T.sam, mine.json.qr.token);
    expect(atShepherd.json.result).toBe('valid');
    expect(atShepherd.json.subject.relationship).toContain('Tag #G-099');
    expect(atShepherd.json.subject.details).toEqual({});
    const elsewhere = await verify(T.marcus, (await pass(T.jordan, 'customer')).json.qr.token);
    expect(elsewhere.json.result).toBe('valid');
    expect(JSON.stringify(elsewhere.json)).not.toContain('G-099');
  });

  it('gives the farm a producer pass a courier can verify', async () => {
    const f = await pass(T.sam, 'farmer');
    expect(f.json.pass).toMatchObject({ title: 'Verified Farm Merchant & Producer Pass', name: 'Shepherd Farms', unlocked: true });
    expect(f.json.pass.badge_id).toMatch(/^HR-F-\d+$/);
    expect(f.json.pass.badges).toEqual(expect.arrayContaining(['USDA-EST-4492 Inspected', 'Custom-Exempt Eligible', 'Liability Insurance Active']));
    const v = await verify(T.marcus, f.json.qr.token);
    expect(v.json.result).toBe('valid');
    expect(v.json.subject.details.farm_address).toBe('1200 Shepherd Ln, Cecil County, MD');
    expect(v.json.subject.details.farm_id).toBeUndefined();
  });

  it('refuses a pass for a role the account does not hold', async () => {
    expect((await pass(T.marcus, 'farmer')).status).toBe(403);
  });
});

describe('profile portrait', () => {
  // JPEG with an EXIF block (APP1) carrying a fake GPS tag, then image data.
  const exif = Buffer.concat([Buffer.from('Exif\0\0'), Buffer.from('GPSLatitude 39.6068 N')]);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1]), Buffer.from([(exif.length + 2) >> 8, (exif.length + 2) & 0xff]), exif]);
  const JPEG_EXIF = Buffer.concat([Buffer.from([0xff, 0xd8]), app1, Buffer.from([0xff, 0xda, 0x00, 0x02]), Buffer.alloc(64, 7), Buffer.from([0xff, 0xd9])]);
  const upload = (token: string) => call(uploads.POST, 'POST', '/api/uploads', { token, query: { kind: 'avatar' }, raw: JPEG_EXIF, headers: { 'content-type': 'image/jpeg' } });

  it('strips EXIF before storing and applies a customer’s new portrait straight away', async () => {
    const c = await signUp(['customer'], 'Robin Avatar');
    const up = await upload(c.token);
    expect(up.status, JSON.stringify(up.json)).toBe(201);
    const [row] = await sql('select object_key, storage, bytes from uploads where id = $1', [up.json.id]);
    const stored = await getObject(row.object_key, row.storage);
    expect(stored.includes(Buffer.from('GPSLatitude'))).toBe(false);
    expect(row.bytes).toBe(JPEG_EXIF.length - app1.length);
    const set = await action(c.token, 'avatar', { upload_id: up.json.id });
    expect(set.json).toEqual({ status: 'updated' });
    const me = await call(meRoute.GET, 'GET', '/api/me', { token: c.token });
    expect(me.json.id_pass.avatar_upload_id).toBe(up.json.id);
  });

  it('holds a cleared worker’s new portrait for live-selfie review, then swaps it in on approval', async () => {
    const w = await clearedWorker();
    const first = await upload(w.token);
    expect((await action(w.token, 'avatar', { upload_id: first.json.id })).json).toEqual({ status: 'pending_review' });
    const [check] = await sql("select id, reason from selfie_checks where worker_id = $1 and status = 'pending'", [w.id]);
    expect(check.reason).toBe('avatar_change');
    const busy = await action(w.token, 'avatar', { upload_id: (await upload(w.token)).json.id });
    expect(busy.status).toBe(409);
    await reviewSelfie(IDS.admin, check.id, true, null, '127.0.0.1');
    const [u] = await sql('select avatar_upload_id, pending_avatar_upload_id from users where id = $1', [w.id]);
    expect(u).toEqual({ avatar_upload_id: first.json.id, pending_avatar_upload_id: null });
    const [wp] = await sql('select is_online, next_selfie_required from worker_profiles where user_id = $1', [w.id]);
    expect(wp.next_selfie_required).toBe(false);

    // The portrait is private until someone verifies the pass (or shares an open order or shift).
    const file = (token: string) => call(uploadFile.GET, 'GET', `/api/uploads/${first.json.id}`, { token, params: { id: first.json.id } });
    expect((await file(T.jordan)).status).toBe(403);
    const qr = (await pass(w.token, 'gig_worker')).json.qr.token;
    expect((await verify(T.jordan, qr)).json.result).toBe('valid');
    expect((await file(T.jordan)).status).toBe(200);
  });

  it('rejects HEIC and oversized portraits', async () => {
    const c = await signUp(['customer']);
    const heic = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic'), Buffer.alloc(100)]);
    const r = await call(uploads.POST, 'POST', '/api/uploads', { token: c.token, query: { kind: 'avatar' }, raw: heic });
    expect(r.status).toBe(422);
    const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(5 * 1024 * 1024 + 10, 1)]);
    const r2 = await call(uploads.POST, 'POST', '/api/uploads', { token: c.token, query: { kind: 'avatar' }, raw: big });
    expect(r2.status).toBe(422);
  });
});

describe('preferences', () => {
  it('saves preferences and narrows the gig board to the worker’s radius and gig types', async () => {
    const w = await clearedWorker();
    await sql("update worker_profiles set is_online = true, current_location = st_makepoint(-75.83, 39.60)::geography where user_id = $1", [w.id]);
    const saved = await action(w.token, 'preferences', { max_dispatch_radius_miles: 5, preferred_gig_types: 'both', quiet_hours_start: '22:00', quiet_hours_end: '07:00', sms_order_updates: false });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    expect(saved.json).toMatchObject({ max_dispatch_radius_miles: 5, quiet_hours_start: '22:00', quiet_hours_end: '07:00', sms_order_updates: false, push_order_updates: true });
    const near = await call(feedRoute.GET, 'GET', '/api/worker/feed', { token: w.token });
    expect(near.json.radius_miles).toBe(5);
    // Shepherd Farms is ~14 miles away, so nothing there shows at 5 miles.
    expect(near.json.available.filter((o: { farm_name: string }) => o.farm_name === 'Shepherd Farms')).toEqual([]);
    await action(w.token, 'preferences', { preferred_gig_types: 'farm_shifts' });
    const shiftsOnly = await call(feedRoute.GET, 'GET', '/api/worker/feed', { token: w.token });
    expect(shiftsOnly.json).toMatchObject({ deliveries_hidden: true, available: [] });
  });

  it('refuses half-set quiet hours and out-of-range radius', async () => {
    const c = await signUp(['customer']);
    expect((await action(c.token, 'preferences', { quiet_hours_start: '22:00' })).status).toBe(400);
    expect((await action(c.token, 'preferences', { max_dispatch_radius_miles: 80 })).status).toBe(400);
  });
});

describe('account security and privacy', () => {
  it('changes email only after a code sent to the new address', async () => {
    const c = await signUp(['customer']);
    const next = `new-${c.email}`;
    const req = await action(c.token, 'email-request', { email: next });
    expect(req.status, JSON.stringify(req.json)).toBe(200);
    expect((await action(c.token, 'email-confirm', { code: '000000' })).status).toBe(401);
    const ok = await action(c.token, 'email-confirm', { code: req.json.dev_code });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    const [u] = await sql('select email, pending_email, email_verified_at is not null as verified from users where id = $1', [c.id]);
    expect(u).toEqual({ email: next, pending_email: null, verified: true });
    expect((await action(c.token, 'email-request', { email: 'jordan@demo.harvestrun.app' })).status).toBe(409);
  });

  it('changes the password, signs out other devices, and lists sessions', async () => {
    const c = await signUp(['customer']);
    const second = await login(c.email, 'long-enough-password-1');
    expect(second.status).toBe(200);
    const before = await call(profileRoute.GET, 'GET', '/api/v1/profile', { token: c.token });
    expect(before.json.sessions).toHaveLength(2);
    expect(before.json.sessions.filter((s: { current: boolean }) => s.current)).toHaveLength(1);
    expect((await action(c.token, 'password', { current_password: 'wrong-password-9', new_password: 'another-password-2' })).status).toBe(401);
    expect((await action(c.token, 'password', { current_password: 'long-enough-password-1', new_password: 'another-password-2' })).status).toBe(200);
    const other = await call(meRoute.GET, 'GET', '/api/me', { token: second.json.access_token });
    expect(other.status).toBe(401);
    expect((await call(meRoute.GET, 'GET', '/api/me', { token: c.token })).status).toBe(200);
    expect((await login(c.email, 'another-password-2')).status).toBe(200);
    const out = await action(c.token, 'sign-out-others');
    expect(out.json.revoked).toBe(1);
  });

  it('exports the person’s data without secrets', async () => {
    const r = await call(profileAction.GET, 'GET', '/api/v1/profile/export', { token: T.jordan, params: { action: 'export' } });
    expect(r.status).toBe(200);
    expect(r.json.account.email).toBe('jordan@demo.harvestrun.app');
    expect(r.json.addresses[0].address).toBe('210 Main St, Elkton, MD 21921');
    expect(JSON.stringify(r.json)).not.toMatch(/password_hash|scrypt\$|refresh_hash|mfa_secret/);
  });

  it('blocks closing an account with open orders, and anonymizes one without', async () => {
    const blocked = await action(T.jordan, 'deactivate', { password: PASSWORD, confirm: 'DELETE' });
    expect(blocked.status).toBe(409);
    expect(blocked.json.error.details.blockers.join(' ')).toContain('open order');
    const c = await signUp(['customer'], 'Gone Soon');
    expect((await action(c.token, 'deactivate', { password: 'long-enough-password-1', confirm: 'nope' })).status).toBe(422);
    expect((await action(c.token, 'deactivate', { password: 'wrong-password-9', confirm: 'DELETE' })).status).toBe(401);
    expect((await action(c.token, 'deactivate', { password: 'long-enough-password-1', confirm: 'DELETE' })).status).toBe(200);
    const [u] = await sql('select email, full_name, phone, deleted_at is not null as deleted from users where id = $1', [c.id]);
    expect(u).toMatchObject({ full_name: 'Deleted user', phone: null, deleted: true });
    expect(u.email).toMatch(/@deleted\.harvestrun\.invalid$/);
    expect((await call(meRoute.GET, 'GET', '/api/me', { token: c.token })).status).toBe(401);
    expect((await login(c.email, 'long-enough-password-1')).status).toBe(401);
  });
});
