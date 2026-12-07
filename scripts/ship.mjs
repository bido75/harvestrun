#!/usr/bin/env node
// One command to stage, secret-scan, commit and push:   npm run ship -- "what changed"
// Stages everything git doesn't ignore, refuses to continue if the secret scan finds anything,
// then commits and pushes the current branch. Nothing is committed if the scan fails.
import { execFileSync, spawnSync } from 'node:child_process';

const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { stdio: 'inherit', shell: false, ...opts });
  if (r.status !== 0) process.exit(r.status ?? 1);
};
const out = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();

const message = process.argv.slice(2).join(' ').trim();
if (!message) {
  console.error('Usage: npm run ship -- "short description of the change"');
  process.exit(1);
}

const branch = out('rev-parse', '--abbrev-ref', 'HEAD');
run('git', ['add', '-A']);
if (!out('diff', '--cached', '--name-only')) {
  console.log('Nothing to commit.');
  process.exit(0);
}
console.log('\nStaged files:\n' + out('diff', '--cached', '--name-status') + '\n');

const scan = spawnSync(process.execPath, ['scripts/secret-scan.mjs', '--staged'], { stdio: 'inherit' });
if (scan.status !== 0) process.exit(1);

run('git', ['commit', '-m', message]);
let pushed = false;
for (let attempt = 1; attempt <= 4 && !pushed; attempt++) {
  const r = spawnSync('git', ['push', '-u', 'origin', branch], { stdio: 'inherit' });
  pushed = r.status === 0;
  if (!pushed && attempt < 4) {
    console.log(`Push failed, retrying in ${attempt * 2}s…`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 2000);
  }
}
if (!pushed) {
  console.error('Push failed. Your commit is saved locally; run "git push" when you are back online.');
  process.exit(1);
}
console.log(`\nPushed ${branch}.`);
