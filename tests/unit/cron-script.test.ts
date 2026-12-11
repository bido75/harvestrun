import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

// scripts/cron.mjs is what every scheduler (host cron, GitHub Actions) runs, so check the paths it calls,
// the bearer header, and that --once exits non-zero on a failed call so the scheduler shows the failure.

let server: Server | undefined;
afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

async function serve(status: number) {
  const calls: { path: string; auth: string | undefined }[] = [];
  server = createServer((req, res) => {
    calls.push({ path: req.url ?? '', auth: req.headers.authorization });
    res.writeHead(status, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return { calls, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

function run(args: string[], env: Record<string, string>) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile('node', ['scripts/cron.mjs', ...args], { env: { PATH: process.env.PATH, NODE_ENV: 'test', ...env } }, (err, stdout, stderr) =>
      resolve({ code: err ? Number((err as { code?: number }).code ?? 1) : 0, stdout, stderr }));
  });
}

const SECRET = 'c'.repeat(8) + '0123456789abcdef0123456789abcdef';

describe('scripts/cron.mjs', () => {
  it('--once runs the 60 s watchdog by default with the bearer secret', async () => {
    const s = await serve(200);
    const r = await run(['--once'], { WATCHDOG_URL: s.url, CRON_SECRET: SECRET });
    expect(r.code).toBe(0);
    expect(s.calls).toEqual([{ path: '/api/v1/cron/watchdog', auth: `Bearer ${SECRET}` }]);
  });

  it('--job daily runs the compliance watchdog and the retention review', async () => {
    const s = await serve(200);
    const r = await run(['--once', '--job', 'daily'], { WATCHDOG_URL: `${s.url}/`, CRON_SECRET: SECRET });
    expect(r.code).toBe(0);
    expect(s.calls.map((c) => c.path)).toEqual(['/api/cron/compliance-watchdog', '/api/cron/retention-review']);
  });

  it('--once exits 1 when the endpoint rejects the call', async () => {
    const s = await serve(401);
    const r = await run(['--once', '--job', 'retention-review'], { WATCHDOG_URL: s.url, CRON_SECRET: SECRET });
    expect(r.code).toBe(1);
    expect(s.calls).toHaveLength(1);
  });

  it('rejects an unknown job name', async () => {
    const r = await run(['--once', '--job', 'nightly'], { WATCHDOG_URL: 'http://127.0.0.1:9' });
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/Unknown --job nightly/);
  });
});
