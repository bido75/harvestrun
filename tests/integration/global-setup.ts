import { execFileSync } from 'node:child_process';
import pg from 'pg';

/** Creates (if needed), resets, migrates and seeds the test database once per run. */
export default async function setup() {
  const url = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:54329/harvestrun_test';
  const u = new URL(url);
  const name = u.pathname.slice(1);
  if (!/test/.test(name)) throw new Error(`Refusing to reset ${name}: the test database name must contain "test"`);
  const admin = new pg.Client({ connectionString: Object.assign(new URL(url), { pathname: '/postgres' }).toString() });
  try {
    await admin.connect();
  } catch (e) {
    console.warn(`\n[integration] Postgres not reachable at ${u.host}; integration tests will fail. Set TEST_DATABASE_URL.\n`);
    throw e;
  }
  const exists = await admin.query('select 1 from pg_database where datname = $1', [name]);
  if (!exists.rowCount) await admin.query(`create database "${name}"`);
  await admin.end();
  execFileSync('node', ['scripts/db.mjs', 'reset'], { env: { ...process.env, DATABASE_URL: url, SEED_DEMO_PASSWORD: 'harvest-demo-2026', NODE_ENV: 'test' }, stdio: 'pipe' });
}
