#!/usr/bin/env node
// Database tooling: `node scripts/db.mjs migrate|seed|reset`.
// Reads DATABASE_URL from the environment (or .env). Migrations are tracked in app.schema_migrations.
// `migrate --local-only` (used by `npm run dev` and the git hooks) does nothing unless DATABASE_URL points
// at this machine, so a pull never changes a hosted database by itself.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { scryptSync, randomBytes } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
if (existsSync(join(root, '.env'))) {
  for (const line of readFileSync(join(root, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set (see .env.example)');
  process.exit(1);
}
const cmd = process.argv[2];
const localOnly = process.argv.includes('--local-only');
if (localOnly) {
  let host = '';
  try { host = new URL(url).hostname; } catch { /* unparsable: treat as not local */ }
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) {
    console.log(`[db] DATABASE_URL is not on this machine (${host || 'unknown host'}); skipping automatic migrations. Run \`npm run db:migrate\` yourself.`);
    process.exit(0);
  }
}
const client = new pg.Client({ connectionString: url, ssl: /sslmode=require|supabase\.co/.test(url) ? { rejectUnauthorized: false } : undefined });
try {
  await client.connect();
} catch (e) {
  if (!localOnly) throw e;
  console.error(`[db] could not reach the local database (${e.code ?? e.message}); is Postgres running? Then run \`npm run db:migrate\`.`);
  process.exit(1);
}

async function migrate() {
  await client.query('create schema if not exists app; create table if not exists app.schema_migrations (name text primary key, applied_at timestamptz not null default now())');
  const dir = join(root, 'supabase', 'migrations');
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const done = new Set((await client.query('select name from app.schema_migrations')).rows.map((r) => r.name));
  if (localOnly && files.every((f) => done.has(f))) console.log('[db] database schema is up to date');
  for (const f of files) {
    if (done.has(f)) continue;
    process.stdout.write(`applying ${f} … `);
    await client.query('begin');
    try {
      await client.query(readFileSync(join(dir, f), 'utf8'));
      await client.query('insert into app.schema_migrations (name) values ($1)', [f]);
      await client.query('commit');
      console.log('ok');
    } catch (e) {
      await client.query('rollback');
      console.log('FAILED');
      throw e;
    }
  }
}

export function hashPassword(pw) {
  const salt = randomBytes(16);
  const key = scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('base64')}$${key.toString('base64')}`;
}

async function seed() {
  await client.query(readFileSync(join(root, 'supabase', 'seed.sql'), 'utf8'));
  const pw = process.env.SEED_DEMO_PASSWORD;
  if (pw) {
    const { rows } = await client.query("select id from users where email like '%@demo.harvestrun.app' and password_hash is null");
    for (const r of rows) await client.query('update users set password_hash = $1 where id = $2', [hashPassword(pw), r.id]);
    console.log(`seeded; set demo passwords on ${rows.length} account(s)`);
  } else {
    console.log('seeded; SEED_DEMO_PASSWORD not set, demo accounts can sign in with an email code');
  }
}

async function reset() {
  if (process.env.NODE_ENV === 'production' || /supabase\.(co|com)/.test(url)) throw new Error('Refusing to reset a hosted or production database');
  await client.query('drop schema if exists public cascade; drop schema if exists app cascade; create schema public;');
  await migrate();
  await seed();
}

try {
  if (cmd === 'migrate') await migrate();
  else if (cmd === 'seed') await seed();
  else if (cmd === 'reset') await reset();
  else console.log('usage: node scripts/db.mjs migrate|seed|reset');
} finally {
  await client.end();
}
