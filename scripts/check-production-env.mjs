#!/usr/bin/env node
// Production preflight: `npm run check:prod` exits 1 and lists every problem when the environment is not
// production-ready (same rules as the server's startup guard, src/server/production-guard.ts). Run it in the
// host's release/pre-deploy step so a bad config fails the deploy instead of the first request.
// It checks the variables in its own environment, whatever NODE_ENV says. It does not read .env.
import { productionConfigProblems } from '../src/server/production-guard.ts';

const problems = productionConfigProblems(process.env);
if (problems.length) {
  console.error(`Production config check failed:\n${problems.map((p) => `  - ${p}`).join('\n')}\nSee docs/OPERATIONS.md.`);
  process.exit(1);
}
console.log('Production config check passed: AUTH_SECRET, CRON_SECRET, live Stripe and S3 storage are set.');
