// Route wrapper: auth + RBAC, zod validation, rate limiting, idempotency keys,
// origin checks, structured JSON errors and request logging.
import { createHash, randomUUID } from 'node:crypto';
import { z, ZodError, type ZodType } from 'zod';
import type { UserRole } from '@/domain/types';
import { permissionsFor, STEP_UP_PERMISSIONS, stepUpFresh, type AdminPermission } from '@/domain/admin';
import { GuardrailError } from '@/domain/guardrails';
import { assertRole, authenticate, type AuthContext } from './auth';
import { asService, one, type Db } from './db';
import { env } from './env';
import { HttpError, fromPgError, unauthorized } from './errors';
import { assertProductionConfig } from './production-guard';

// Every API route is built with route(), so loading this module is the server's startup. In production it
// throws (and every route fails closed) until AUTH_SECRET, CRON_SECRET, live Stripe and S3 are configured.
assertProductionConfig();

export { z };

type Limit = 'auth' | 'mutation' | 'read' | 'none';
const LIMITS: Record<Exclude<Limit, 'none'>, { max: number; windowMs: number }> = {
  auth: { max: 10, windowMs: 60_000 },
  mutation: { max: 120, windowMs: 60_000 },
  read: { max: 600, windowMs: 60_000 },
};
const buckets: Map<string, number[]> = ((globalThis as { __hr_rl?: Map<string, number[]> }).__hr_rl ??= new Map<string, number[]>());

function rateLimit(kind: Limit, key: string) {
  if (kind === 'none') return;
  const { max, windowMs } = LIMITS[kind];
  const now = Date.now();
  const hits = (buckets.get(`${kind}:${key}`) ?? []).filter((t) => now - t < windowMs);
  if (hits.length >= max) throw new HttpError(429, 'Too many requests, slow down', 'rate_limited');
  hits.push(now);
  buckets.set(`${kind}:${key}`, hits);
}

export function clientIp(request: Request) {
  return (request.headers.get('x-forwarded-for') ?? '').split(',')[0].trim() || request.headers.get('x-real-ip') || 'local';
}

function checkOrigin(request: Request) {
  if (request.method === 'GET' || request.method === 'HEAD') return;
  const origin = request.headers.get('origin');
  if (!origin) return; // native apps and server-to-server calls send no Origin
  const self = new URL(request.url).origin;
  const allowed = new Set([self, env.publicUrl, ...env.appOrigins]);
  if (!allowed.has(origin)) throw new HttpError(403, 'Cross-origin request blocked', 'bad_origin');
}

export interface Handler<B, Q> {
  request: Request;
  params: Record<string, string>;
  body: B;
  query: Q;
  ctx: AuthContext;
  ip: string;
  /** Present on routes guarded with `admin:`: the caller's sub-roles and permissions. */
  admin: AdminInfo;
}

export interface AdminInfo { subRoles: string[]; permissions: Set<AdminPermission>; stepUpAt: Date | null }

interface Options<B, Q> {
  /** Roles allowed (admin always passes). Omit for any signed-in user; `public: true` for no auth. */
  roles?: UserRole[];
  public?: boolean;
  body?: ZodType<B>;
  query?: ZodType<Q>;
  limit?: Limit;
  /** Honour (and on money routes require) an Idempotency-Key header. */
  idempotent?: boolean | 'required';
  status?: number;
  /** Leave the request body unread (binary uploads, webhooks that verify the raw payload). */
  raw?: boolean;
  /** Admin console permission (RBAC by sub-role). Implies the 'admin' role; step-up is enforced for sensitive permissions. */
  admin?: AdminPermission;
  /** Force (or waive) step-up for this route regardless of the permission's default. */
  stepUp?: boolean;
}

export function route<B = undefined, Q = undefined>(
  opts: Options<B, Q>,
  fn: (h: Handler<B, Q>) => Promise<unknown> | unknown,
) {
  return async (request: Request, params: Record<string, string> = {}) => {
    const requestId = randomUUID();
    const started = Date.now();
    const ip = clientIp(request);
    let userId: string | undefined;
    try {
      checkOrigin(request);
      const ctx = opts.public ? null : await authenticate(request);
      if (!opts.public && !ctx) throw unauthorized();
      if (ctx && opts.roles) assertRole(ctx, opts.roles);
      userId = ctx?.userId;
      const admin = ctx && opts.admin ? await authorizeAdmin(ctx, opts.admin, opts.stepUp) : (undefined as unknown as AdminInfo);
      rateLimit(opts.limit ?? (request.method === 'GET' ? 'read' : 'mutation'), userId ?? ip);

      const rawBody = opts.raw || request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.text();
      let json: unknown = undefined;
      if (rawBody) {
        try {
          json = JSON.parse(rawBody);
        } catch {
          throw new HttpError(400, 'Request body must be JSON', 'bad_json');
        }
      }
      const body = opts.body ? opts.body.parse(json ?? {}) : (undefined as B);
      const query = opts.query
        ? opts.query.parse(Object.fromEntries(new URL(request.url).searchParams))
        : (undefined as Q);

      const run = () => fn({ request, params, body, query, ctx: ctx!, ip, admin });
      const key = request.headers.get('idempotency-key');
      if (opts.idempotent === 'required' && !key) throw new HttpError(400, 'Idempotency-Key header is required', 'idempotency_required');
      const data = opts.idempotent && key && ctx ? await idempotent(ctx.userId, key, new URL(request.url).pathname, rawBody ?? '', run) : await run();
      log('info', { requestId, method: request.method, path: new URL(request.url).pathname, status: data instanceof Response ? data.status : opts.status ?? 200, ms: Date.now() - started, userId });
      if (data instanceof Response) return data;
      return Response.json(data ?? { ok: true }, { status: opts.status ?? 200, headers: { 'x-request-id': requestId } });
    } catch (e) {
      return errorResponse(e, { requestId, request, userId, started });
    }
  };
}

export function errorResponse(e: unknown, meta: { requestId: string; request: Request; userId?: string; started: number }) {
  let status = 500;
  let body: { error: { code: string; message: string; details?: unknown; request_id: string } };
  const mapped = e instanceof GuardrailError ? e : fromPgError(e);
  if (e instanceof ZodError) {
    status = 400;
    body = { error: { code: 'validation', message: e.issues[0]?.message ?? 'Invalid input', details: e.issues.map((i) => ({ path: i.path.join('.'), message: i.message })), request_id: meta.requestId } };
  } else if (mapped) {
    status = mapped.status;
    body = { error: { code: (mapped as HttpError).code ?? 'guardrail', message: mapped.message, details: (mapped as HttpError).details, request_id: meta.requestId } };
  } else {
    body = { error: { code: 'internal', message: 'Something went wrong. Try again.', request_id: meta.requestId } };
  }
  log(status >= 500 ? 'error' : 'warn', {
    requestId: meta.requestId, method: meta.request.method, path: new URL(meta.request.url).pathname, status,
    ms: Date.now() - meta.started, userId: meta.userId, error: status >= 500 ? String((e as Error)?.stack ?? e) : body.error.message,
  });
  return Response.json(body, { status, headers: { 'x-request-id': meta.requestId } });
}

/** Admin console RBAC: needs the 'admin' role, a sub-role that grants the permission, and (for sensitive actions) a fresh step-up. */
export async function authorizeAdmin(ctx: AuthContext, permission: AdminPermission, stepUp?: boolean): Promise<AdminInfo> {
  if (!ctx.roles.has('admin')) throw new HttpError(403, 'This needs a HarvestRun admin account', 'forbidden');
  const row = await asService((c) => one<{ sub_roles: string[]; step_up_at: Date | null; two_step_on: boolean }>(c,
    `select coalesce((select array_agg(sub_role order by sub_role) from admin_roles where user_id = $1), '{}') as sub_roles,
            (select step_up_at from sessions where id = $2) as step_up_at,
            coalesce((select totp_enabled_at is not null from users where id = $1), false) as two_step_on`, [ctx.userId, ctx.sessionId]));
  // Every admin action needs two-step sign-in switched on: a stolen password alone can't reach the console.
  if (!row?.two_step_on) {
    throw new HttpError(403, 'Turn on two-step sign-in in your profile before using admin tools', 'two_step_required', { permission });
  }
  const subRoles = row?.sub_roles ?? [];
  const permissions = permissionsFor(subRoles);
  if (!permissions.has(permission)) {
    throw new HttpError(403, subRoles.length ? `Your admin role (${subRoles.join(', ').replace(/_/g, ' ')}) cannot do this` : 'Ask a super admin to assign you an admin role', 'admin_forbidden', { permission });
  }
  const needsStepUp = stepUp ?? STEP_UP_PERMISSIONS.has(permission);
  if (needsStepUp && !stepUpFresh(row?.step_up_at ?? null)) {
    throw new HttpError(403, 'Confirm it is you: re-enter your password or a one-time code to continue', 'step_up_required', { permission });
  }
  return { subRoles, permissions, stepUpAt: row?.step_up_at ?? null };
}

async function idempotent(userId: string, key: string, path: string, raw: string, run: () => Promise<unknown> | unknown) {
  const hash = createHash('sha256').update(`${path}\n${raw}`).digest('hex');
  const existing = await asService(async (c) => {
    const inserted = await one(c, `insert into idempotency_keys (user_id, key, route, request_hash) values ($1, $2, $3, $4)
                                   on conflict do nothing returning key`, [userId, key, path, hash]);
    if (inserted) return null;
    return one<{ request_hash: string; response_status: number | null; response_body: unknown }>(
      c, 'select request_hash, response_status, response_body from idempotency_keys where user_id = $1 and key = $2', [userId, key]);
  });
  if (existing) {
    if (existing.request_hash !== hash) throw new HttpError(422, 'Idempotency-Key was reused with a different request', 'idempotency_mismatch');
    if (existing.response_status == null) throw new HttpError(409, 'This request is already being processed', 'idempotency_in_flight');
    return existing.response_body;
  }
  try {
    const data = await run();
    await asService((c) => c.query('update idempotency_keys set response_status = 200, response_body = $3 where user_id = $1 and key = $2', [userId, key, JSON.stringify(data ?? { ok: true })]));
    return data;
  } catch (e) {
    await asService((c) => c.query('delete from idempotency_keys where user_id = $1 and key = $2', [userId, key])).catch(() => {});
    throw e;
  }
}

export function log(level: 'info' | 'warn' | 'error', data: Record<string, unknown>) {
  const line = JSON.stringify({ level, at: new Date().toISOString(), ...data });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else if (process.env.LOG_REQUESTS !== '0') console.log(line);
}

export async function audit(c: Db, actorId: string | null, action: string, entityType: string, entityId: string | null, data: object = {}, ip?: string) {
  await c.query('insert into audit_log (actor_id, action, entity_type, entity_id, data, ip) values ($1, $2, $3, $4, $5, $6)', [
    actorId, action, entityType, entityId, JSON.stringify(data), ip ?? null,
  ]);
}

// Common zod pieces
export const zId = z.string().uuid();
export const zLat = z.number().min(-90).max(90);
export const zLng = z.number().min(-180).max(180);
export const zCents = z.number().int().min(0).max(10_000_000);
