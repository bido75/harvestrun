import pg from 'pg';
import { env } from './env';
import { fromPgError } from './errors';

export type Db = pg.PoolClient;

const KEY = '__harvestrun_pg_pool__';
type G = typeof globalThis & { [KEY]?: pg.Pool };

// numeric → number (amounts are integer cents; numerics are weights/miles/rates)
pg.types.setTypeParser(1700, (v) => (v === null ? null : Number(v)));
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));

export function pool(): pg.Pool {
  const g = globalThis as G;
  if (!g[KEY]) {
    if (!env.databaseUrl) throw new Error('DATABASE_URL is not set');
    g[KEY] = new pg.Pool({
      connectionString: env.databaseUrl,
      max: Number(process.env.DATABASE_POOL_SIZE ?? 10),
      ssl: /sslmode=require|supabase\.co|supabase\.com/.test(env.databaseUrl) ? { rejectUnauthorized: false } : undefined,
    });
  }
  return g[KEY]!;
}

async function tx<T>(setup: (c: Db) => Promise<unknown>, fn: (c: Db) => Promise<T>): Promise<T> {
  const c = await pool().connect();
  try {
    await c.query('begin');
    await setup(c);
    const out = await fn(c);
    await c.query('commit');
    return out;
  } catch (e) {
    await c.query('rollback').catch(() => {});
    throw fromPgError(e) ?? e;
  } finally {
    c.release();
  }
}

/** Run as the signed-in user: RLS policies apply to every statement. */
export function asUser<T>(userId: string, fn: (c: Db) => Promise<T>): Promise<T> {
  return tx(async (c) => {
    await c.query("select set_config('app.user_id', $1, true)", [userId]);
    await c.query('set local role harvestrun_api');
  }, fn);
}

/** Run with service privileges (settlement, dispatch locks, webhooks). Callers must authorize first. */
export function asService<T>(fn: (c: Db) => Promise<T>, actingUserId?: string): Promise<T> {
  return tx(async (c) => {
    if (actingUserId) await c.query("select set_config('app.user_id', $1, true)", [actingUserId]);
  }, fn);
}

export async function one<T = Record<string, unknown>>(c: Db, sql: string, params: unknown[] = []): Promise<T | undefined> {
  const r = await c.query(sql, params);
  return r.rows[0] as T | undefined;
}

export async function many<T = Record<string, unknown>>(c: Db, sql: string, params: unknown[] = []): Promise<T[]> {
  const r = await c.query(sql, params);
  return r.rows as T[];
}

export const point = (lng: number, lat: number) => `SRID=4326;POINT(${Number(lng)} ${Number(lat)})`;
/** SQL fragment for selecting a geography column as {lat,lng}. */
export const geoJson = (col: string) => `json_build_object('lat', st_y(${col}::geometry), 'lng', st_x(${col}::geometry))`;
