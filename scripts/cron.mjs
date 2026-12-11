#!/usr/bin/env node
// Local scheduler for the HTTP cron jobs, called against the running app server.
//   - watchdog (POST /api/v1/cron/watchdog): every 60 s (re-dispatch, prep delays, shift escalation)
//   - compliance check (POST /api/cron/compliance-watchdog): once a day, at COMPLIANCE_RUN_HOUR local time
//     (default 6). It sends 30/14/3-day renewal reminders and revokes the capability of anything expired.
// In production use any scheduler (Supabase cron, GitHub Actions, Render/Fly cron, EAS Workflows,
// Windows Task Scheduler) with `Authorization: Bearer $CRON_SECRET`.
//   node scripts/cron.mjs                 run forever: watchdog every 60 s + compliance check daily
//   node scripts/cron.mjs --once          run the watchdog once and exit
//   node scripts/cron.mjs --compliance    run the compliance check once and exit (for a daily OS task)
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
if (existsSync(join(root, '.env'))) {
  for (const line of readFileSync(join(root, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
const base = (process.env.WATCHDOG_URL ?? process.env.PUBLIC_APP_URL ?? 'http://localhost:8081').replace(/\/$/, '');
const every = Number(process.env.WATCHDOG_INTERVAL_SECONDS ?? 60) * 1000;
const complianceHour = Number(process.env.COMPLIANCE_RUN_HOUR ?? 6);

// Server text goes to the log on one line with control characters stripped, so a response can't forge log lines.
const oneLine = (v) => String(v).replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 400);

async function call(path) {
  const started = Date.now();
  try {
    const r = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(process.env.CRON_SECRET ? { authorization: `Bearer ${process.env.CRON_SECRET}` } : {}) },
      body: '{}',
    });
    const text = await r.text();
    console.log(new Date().toISOString(), path, r.status, `${Date.now() - started}ms`, oneLine(text));
    return r.ok;
  } catch (e) {
    console.error(new Date().toISOString(), path, 'call failed:', oneLine(e instanceof Error ? e.message : e));
    return false;
  }
}

const watchdog = () => call('/api/v1/cron/watchdog');
const compliance = () => call('/api/cron/compliance-watchdog');

if (process.argv.includes('--compliance')) {
  process.exit((await compliance()) ? 0 : 1);
}
await watchdog();
if (process.argv.includes('--once')) process.exit(0);

// The compliance job is idempotent per day (reminders are de-duplicated in the database), so a
// missed or repeated run is safe. Run it once per calendar day, at or after COMPLIANCE_RUN_HOUR.
let lastComplianceDay = null;
async function maybeCompliance() {
  const now = new Date();
  const day = now.toDateString();
  if (day !== lastComplianceDay && now.getHours() >= complianceHour && (await compliance())) lastComplianceDay = day;
}
await maybeCompliance();
setInterval(() => { void watchdog(); void maybeCompliance(); }, every);
