#!/usr/bin/env node
// One clean Expo web dev server for this folder.
//
// Why: Metro keeps the server-render bundle (web.output "server") in memory. When a branch switch,
// pull or merge rewrites files under a server that is already running, or when two servers run
// from the same folder, that bundle can point at module ids that no longer exist and every page
// fails with `Requiring unknown module "1234"`. A restart with a cleared cache is the only fix.
//
//   npm run dev                      apply pending migrations to a local database, stop every Expo server
//                                    started from this folder, then start one on port 8081 (or --port N)
//                                    with a cleared cache
//   node scripts/dev-web.mjs --after-git
//                                    used by the post-checkout / post-merge hooks: apply pending migrations
//                                    to a local database, then, only if a server was running, stop it and
//                                    start a clean one in a new window
import { execFileSync, spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const afterGit = args.includes('--after-git');
const portArg = args.indexOf('--port');
const isWin = process.platform === 'win32';

/** Expo CLI processes whose command line points into this folder. */
function findExpoServers() {
  let rows = [];
  try {
    if (isWin) {
      const out = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          'Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, CommandLine | ConvertTo-Json -Compress',
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 },
      ).trim();
      const parsed = out ? JSON.parse(out) : [];
      rows = (Array.isArray(parsed) ? parsed : [parsed]).map((p) => ({
        pid: p.ProcessId,
        ppid: p.ParentProcessId,
        cmd: p.CommandLine ?? '',
      }));
      // A window this script opened (`npm run dev` / dev-web.mjs) is closed together with its server.
      const byPid = new Map(rows.map((r) => [r.pid, r]));
      for (const r of rows) {
        let top = r.pid;
        for (let p = byPid.get(r.ppid), hops = 0; p && hops < 8; p = byPid.get(p.ppid), hops++) {
          if (/npm run dev|dev-web\.mjs/.test(p.cmd)) top = p.pid;
        }
        r.treeRoot = top;
      }
    } else {
      const out = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' });
      rows = out
        .split('\n')
        .map((l) => l.trim().match(/^(\d+)\s+(.*)$/))
        .filter(Boolean)
        .map((m) => ({ pid: Number(m[1]), cmd: m[2] }));
    }
  } catch {
    return [];
  }
  const norm = (s) => s.replace(/\\+/g, '/').toLowerCase();
  const here = norm(root);
  return rows
    .filter((r) => r.pid !== process.pid)
    .filter((r) => norm(r.cmd).includes(here) && /expo[\\/]+bin[\\/]+cli|@expo[\\/]+cli/i.test(r.cmd) && /\sstart\b/.test(r.cmd))
    .map((r) => ({ ...r, port: Number(r.cmd.match(/--port[=\s]+(\d+)/)?.[1] ?? 8081) }));
}

function stop(pid) {
  try {
    if (isWin) execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(pid, 'SIGTERM');
  } catch {
    /* already gone */
  }
}

/**
 * Apply pending database migrations when the database is on this machine. A pull that brings a new
 * migration otherwise leaves the code ahead of the schema, and every request that touches the new
 * columns fails with "Something went wrong".
 */
function migrateLocalDb() {
  try {
    execFileSync(process.execPath, [join(root, 'scripts', 'db.mjs'), 'migrate', '--local-only'], { cwd: root, stdio: 'inherit' });
  } catch {
    console.error('[dev] automatic migration did not run; the app may fail until you run: npm run db:migrate');
  }
}

migrateLocalDb();

const running = findExpoServers();
for (const s of running) {
  console.log(`[dev] stopping Expo server pid ${s.pid} on port ${s.port}`);
  stop(s.treeRoot ?? s.pid);
}

if (afterGit) {
  if (running.length === 0) process.exit(0);
  const port = running[0].port;
  console.log(`[dev] files changed under a running Expo server; starting a clean one on port ${port}.`);
  if (isWin) {
    // A new visible window, so the hook returns and the server outlives the git command.
    spawn('cmd.exe', ['/c', 'start', '"HarvestRun Expo"', 'powershell', '-NoExit', '-Command', `npm run dev -- --port ${port}`], {
      cwd: root,
      detached: true,
      stdio: 'ignore',
      windowsVerbatimArguments: true,
    }).unref();
  } else {
    console.log(`[dev] run: npm run dev -- --port ${port}`);
  }
  process.exit(0);
}

const port = portArg >= 0 ? args[portArg + 1] : '8081';
// CI=1 turns Metro's file watching off: such a server never sees pulls or edits and goes stale.
const env = { ...process.env };
delete env.CI;
const child = spawn('npx', ['expo', 'start', '--web', '--port', String(port), '--clear'], {
  cwd: root,
  env,
  stdio: 'inherit',
  shell: isWin,
});
child.on('exit', (code) => process.exit(code ?? 0));

// Warm-up: build the server-render bundle with one request at a time before open browser tabs
// reconnect and all ask for it at once. Parallel first builds are what intermittently produce
// `Requiring unknown module` right after a restart.
const base = `http://localhost:${port}`;
const pages = ['/sign-in', '/', '/customer', '/worker', '/farmer', '/admin', '/onboarding', '/notifications', '/profile'];
void (async () => {
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(`${base}/sign-in`)).ok) break;
    } catch {
      /* not listening yet */
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  for (const p of pages) {
    try {
      await (await fetch(base + p)).text();
    } catch {
      /* page errors show in the Metro log */
    }
  }
  console.log(`[dev] warmed up ${pages.length} pages; open ${base}`);
})();
