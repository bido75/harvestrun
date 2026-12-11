#!/usr/bin/env node
// Scheduler client for the cron endpoints. Each job is one POST with `Authorization: Bearer $CRON_SECRET`
// to `$WATCHDOG_URL` (falls back to PUBLIC_APP_URL, then the local dev server). Production schedules and host
// options are in docs/OPERATIONS.md.
//   node scripts/cron.mjs                     watchdog every WATCHDOG_INTERVAL_SECONDS (60), forever
//   node scripts/cron.mjs --once              watchdog once, exit 1 if it failed
//   node scripts/cron.mjs --once --job daily  compliance watchdog + retention review once (run once a day)
//   --job watchdog | compliance-watchdog | retention-review | daily
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const JOBS = {
  watchdog: '/api/v1/cron/watchdog', // every 60 s
  'compliance-watchdog': '/api/cron/compliance-watchdog', // daily
  'retention-review': '/api/cron/retention-review', // daily
};
const GROUPS = { daily: ['compliance-watchdog', 'retention-review'] };

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
if (existsSync(join(root, '.env'))) {
  for (const line of readFileSync(join(root, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const argv = process.argv.slice(2);
const once = argv.includes('--once');
const jobArg = argv.includes('--job') ? argv[argv.indexOf('--job') + 1] : 'watchdog';
const jobs = GROUPS[jobArg] ?? (JOBS[jobArg] ? [jobArg] : null);
if (!jobs) {
  console.error(`Unknown --job ${jobArg}. Use one of: ${[...Object.keys(JOBS), ...Object.keys(GROUPS)].join(', ')}`);
  process.exit(2);
}
const base = (process.env.WATCHDOG_URL ?? process.env.PUBLIC_APP_URL ?? 'http://localhost:8081').replace(/\/$/, '');
const every = Number(process.env.WATCHDOG_INTERVAL_SECONDS ?? 60) * 1000;
if (!process.env.CRON_SECRET && !/^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(base)) {
  console.warn(`CRON_SECRET is not set; ${base} will answer 503 if it runs in production.`);
}

/** Calls one job; resolves true on a 2xx answer. */
async function call(job) {
  const started = Date.now();
  try {
    const r = await fetch(`${base}${JOBS[job]}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(process.env.CRON_SECRET ? { authorization: `Bearer ${process.env.CRON_SECRET}` } : {}) },
      body: '{}',
    });
    const text = await r.text();
    console.log(new Date().toISOString(), job, r.status, `${Date.now() - started}ms`, text.slice(0, 400));
    return r.ok;
  } catch (e) {
    console.error(new Date().toISOString(), job, 'call failed:', e instanceof Error ? e.message : e);
    return false;
  }
}

async function tick() {
  let ok = true;
  for (const job of jobs) ok = (await call(job)) && ok;
  return ok;
}

const ok = await tick();
if (once) process.exit(ok ? 0 : 1);
setInterval(tick, every);
