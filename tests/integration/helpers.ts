// Calls API route handlers in-process with real Request objects against the test database.
import pg from 'pg';

type Handler = (req: Request, params: Record<string, string>) => Promise<Response>;
export interface CallOpts { token?: string; body?: unknown; raw?: BodyInit; headers?: Record<string, string>; params?: Record<string, string>; query?: Record<string, string | number> }

export async function call(handler: Handler, method: string, path: string, o: CallOpts = {}) {
  const url = new URL(`http://localhost:8081${path}`);
  for (const [k, v] of Object.entries(o.query ?? {})) url.searchParams.set(k, String(v));
  // Each call looks like a different client IP so per-IP rate limits don't interfere (one test checks them explicitly).
  const headers: Record<string, string> = { 'x-forwarded-for': `10.9.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`, ...(o.headers ?? {}) };
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  if (o.body !== undefined) headers['content-type'] = 'application/json';
  const res = await handler(new Request(url, { method, headers, body: o.raw ?? (o.body !== undefined ? JSON.stringify(o.body) : undefined) }), o.params ?? {});
  const text = await res.text();
  let json: any = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  return { status: res.status, json };
}

export const IDS = {
  jordan: 'a0000000-0000-4000-8000-000000000001',
  sam: 'a0000000-0000-4000-8000-000000000002',
  lea: 'a0000000-0000-4000-8000-000000000003',
  marcus: 'a0000000-0000-4000-8000-000000000004',
  ana: 'a0000000-0000-4000-8000-000000000005',
  admin: 'a0000000-0000-4000-8000-000000000009',
  shepherd: 'b0000000-0000-4000-8000-000000000001',
  leaFarms: 'b0000000-0000-4000-8000-000000000002',
  goat: 'c0000000-0000-4000-8000-000000000001',
  strawberries: 'c0000000-0000-4000-8000-000000000003',
  apples: 'c0000000-0000-4000-8000-000000000004',
  jordanHome: 'a1000000-0000-4000-8000-000000000001',
  strawberryShift: 'f0000000-0000-4000-8000-000000000001',
};
export const PASSWORD = 'harvest-demo-2026';
export const SHEPHERD = { lat: 39.8097, lng: -75.8333 };
export const LEA = { lat: 39.6068, lng: -76.0022 };

// Smallest valid JPEG header bytes (magic-byte sniffing only looks at the start).
export const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 1), Buffer.from([0xff, 0xd9])]);

export async function sql<T = any>(text: string, params: unknown[] = []): Promise<T[]> {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try { return (await c.query(text, params)).rows as T[]; } finally { await c.end(); }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** What the farm logs at "Mark Ready & Generate Pickup QR": package count and cold-storage holding temp. */
export const SEAL = { package_count: 1, farmer_verified_temp_f: 36 };
/** The courier's by-eye cross-check, used when no AI model answers. */
export const MANUAL = { label: true, count: true, seal: true, cooler: true };

/**
 * Fill in the Tier 1 and Tier 2 basics (verified phone, DOB, home state, government ID, selfie, W-9, emergency
 * contact, GPS permission) for test workers created with raw SQL, so claim tests exercise the gear rules they
 * are about. Work tracks (licence/insurance, farm labor) and background status stay as each test sets them.
 */
export async function makeTierReady(ids: string[], state = 'MD') {
  await sql(`update users set phone_verified_at = coalesce(phone_verified_at, now()), email_verified_at = coalesce(email_verified_at, now()),
               date_of_birth = coalesce(date_of_birth, date '1990-01-01'), state_code = coalesce(state_code, $2),
               w9_status = case when w9_status = 'not_started' then 'submitted' else w9_status end, w9_legal_name = coalesce(w9_legal_name, full_name)
             where id = any($1::uuid[])`, [ids, state]);
  await sql(`update worker_profiles set identity_status = 'approved', last_selfie_verified_at = coalesce(last_selfie_verified_at, now()),
               emergency_contact_name = coalesce(emergency_contact_name, 'Test Contact'), emergency_contact_phone = coalesce(emergency_contact_phone, '+15555550100'),
               gps_permission_granted = true, contractor_agreement_at = coalesce(contractor_agreement_at, now())
             where user_id = any($1::uuid[])`, [ids]);
}

/**
 * Turns two-step sign-in on for an account through the real enrolment API, so admin tools (which now need it)
 * can be used. Safe to call repeatedly; the session token stays valid.
 */
export async function enableTwoStep(token: string) {
  const { hotp, base32Decode, totpStep } = await import('@/domain/totp');
  const authRoute = await import('@/app/api/auth/[action]+api');
  const enrol = await call(authRoute.POST, 'POST', '/api/auth/mfa-enroll', { token, params: { action: 'mfa-enroll' } });
  if (enrol.status === 409) return; // already on from an earlier test file in this run
  if (enrol.status !== 200) throw new Error(`two-step enrolment failed: ${JSON.stringify(enrol.json)}`);
  const code = hotp(base32Decode(enrol.json.secret as string), totpStep(Date.now()));
  const done = await call(authRoute.POST, 'POST', '/api/auth/mfa-confirm', { token, params: { action: 'mfa-confirm' }, body: { code } });
  if (done.status !== 200) throw new Error(`two-step confirm failed: ${JSON.stringify(done.json)}`);
}

/** Clears two-step for every admin account so the next test file starts from plain password sign-in. */
export async function resetTwoStep() {
  await sql(`update users set totp_enabled_at = null, totp_secret_enc = null, totp_last_step = null
             where id in (select user_id from user_roles where role = 'admin')`);
}
