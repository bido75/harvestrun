#!/usr/bin/env node
// Local scheduler for the watchdog: `npm run cron` calls POST /api/v1/cron/watchdog every 60 s
// against the running dev server. In production use any scheduler (Supabase cron, GitHub Actions,
// Render/Fly cron, EAS Workflows) with `Authorization: Bearer $CRON_SECRET`.
//   node scripts/cron.mjs           run forever, every 60 s
//   node scripts/cron.mjs --once    run once and exit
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
const url = `${base}/api/v1/cron/watchdog`;
const every = Number(process.env.WATCHDOG_INTERVAL_SECONDS ?? 60) * 1000;
const once = process.argv.includes('--once');

async function tick() {
  const started = Date.now();
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(process.env.CRON_SECRET ? { authorization: `Bearer ${process.env.CRON_SECRET}` } : {}) },
      body: '{}',
    });
    const text = await r.text();
    console.log(new Date().toISOString(), r.status, `${Date.now() - started}ms`, text.slice(0, 400));
  } catch (e) {
    console.error(new Date().toISOString(), 'watchdog call failed:', e instanceof Error ? e.message : e);
  }
}

await tick();
if (!once) setInterval(tick, every);
