#!/usr/bin/env node
// Blocks secrets from reaching git.
//   node scripts/secret-scan.mjs --staged   scan what is staged for the next commit (pre-commit hook, npm run ship)
//   node scripts/secret-scan.mjs --all      scan every tracked file (CI)
// Exit code 1 when anything looks like a secret. To allow a known-safe line, add "secret-scan:allow" to it.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const mode = process.argv.includes('--all') ? 'all' : 'staged';
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

// Files that must never be committed, whatever they contain.
const FORBIDDEN_FILES = [
  [/(^|\/)\.env$/, '.env file'],
  [/(^|\/)\.env\.(?!example$)[^/]+$/, '.env.* file (only .env.example is allowed)'],
  [/\.(pem|key|p8|p12|pfx|jks|keystore|mobileprovision)$/i, 'key or certificate file'],
  [/(^|\/)(credentials|service-account[^/]*|.*-firebase-adminsdk-[^/]*)\.json$/i, 'credentials file'],
  [/(^|\/)\.claude\/settings\.local\.json$/, 'local Claude settings'],
  [/(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/, 'SSH private key'],
];

// Content patterns for real-looking keys and tokens.
const PATTERNS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'private key block'],
  [/\b(sk|rk)_(live|test)_[0-9A-Za-z]{16,}/, 'Stripe secret key'],
  [/\bwhsec_[0-9A-Za-z]{16,}/, 'Stripe webhook secret'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'AWS access key id'],
  [/\bSK[0-9a-f]{32}\b/, 'Twilio API key'],
  [/\bre_[0-9A-Za-z]{8,}_[0-9A-Za-z]{16,}/, 'Resend API key'],
  [/\bsk\.eyJ[0-9A-Za-z_-]{20,}/, 'Mapbox secret token'],
  [/\b(ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{30,}|\bgithub_pat_[0-9A-Za-z_]{40,}/, 'GitHub token'],
  [/\bxox[abprs]-[0-9A-Za-z-]{10,}/, 'Slack token'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, 'Google API key'],
  [/\bhf_[0-9A-Za-z]{30,}/, 'Hugging Face token'],
  [/\bsk-(ant-|proj-)?[0-9A-Za-z_-]{32,}/, 'OpenAI/Anthropic-style API key'],
  [/postgres(ql)?:\/\/[^:\s/'"]+:([^@\s'"]+)@(?!localhost|127\.0\.0\.1|db[:/]|postgres[:/])[^\s'"]+/, 'database URL with a password for a remote host'],
  // KEY=value assignments where the name says secret and the value is long and random-looking.
  [/\b[A-Z0-9_]*(SECRET|TOKEN|PASSWORD|API_KEY|AUTH_KEY|PRIVATE_KEY)[A-Z0-9_]*\s*[:=]\s*['"]?(?![^'"\s]*(test|example|demo|changeme|placeholder|your|xxx))[A-Za-z0-9+/_\-]{24,}/, 'secret-looking assignment'],
];

const files =
  mode === 'all'
    ? git('ls-files', '-z').split('\0').filter(Boolean)
    : git('diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z').split('\0').filter(Boolean);

const problems = [];
for (const file of files) {
  const unixPath = file.replace(/\\/g, '/');
  for (const [re, why] of FORBIDDEN_FILES) if (re.test(unixPath)) problems.push(`${file}: ${why} must not be committed`);
  if (unixPath === 'scripts/secret-scan.mjs') continue; // this file holds the patterns themselves
  let text;
  try {
    text = mode === 'all' ? readFileSync(file, 'utf8') : git('show', `:${file}`);
  } catch {
    continue;
  }
  if (text.includes('\0')) continue; // binary
  text.split(/\r?\n/).forEach((line, i) => {
    if (line.includes('secret-scan:allow')) return;
    for (const [re, why] of PATTERNS) if (re.test(line)) problems.push(`${file}:${i + 1}: possible ${why}`);
  });
}

if (problems.length) {
  console.error('\nSecret scan FAILED. Nothing was committed or pushed.\n');
  for (const p of problems) console.error('  - ' + p);
  console.error('\nRemove the secret (put it in .env, which git ignores), or unstage the file with: git restore --staged <file>');
  console.error('If a line is a known-safe example, add the comment "secret-scan:allow" to it.\n');
  process.exit(1);
}
console.log(`Secret scan passed (${files.length} file${files.length === 1 ? '' : 's'} checked).`);
