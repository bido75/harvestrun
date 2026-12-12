# Production operations

Two things must be in place before HarvestRun serves real customers: a production-grade environment (enforced by the
startup guard) and a scheduler that calls the cron endpoints.

## Production startup guard

With `NODE_ENV=production` the API refuses to start while any of these is true
(`src/server/production-guard.ts`, loaded by `src/server/http.ts`, which every API route uses):

| Setting | Refused when | Why |
|---|---|---|
| `AUTH_SECRET` | missing, under 32 characters, a placeholder (`change-me`, the test secret…), or fewer than 10 distinct characters | It signs every access token, pickup QR and ID pass |
| `CRON_SECRET` | missing, under 32 characters, a placeholder, low variety, or equal to `AUTH_SECRET` | Without it the cron endpoints answer 503; a guessable one lets anyone trigger them |
| `STRIPE_SECRET_KEY` | missing (internal ledger mode) or not a live key (`sk_live_…` / `rk_live_…`) | Ledger and test mode take no real money |
| `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | any of them missing (local-disk mode) | Container disks are wiped on redeploy, losing photos and documents |
| `PUBLIC_APP_URL` | missing, not `https://`, or localhost | Links in texts and emails, unsubscribe links and the Twilio webhook signature check use it (docs/compliance/SMS_MARKETING.md) |

What happens on a bad config:

- Every API route returns 500 and the server log shows `Refusing to start in production:` with one line per problem.
  Variable names only, never values.
- `GET /api/health` returns 503 with `config.problems`, so a host health check holds the deploy back.
- `npm run check:prod` (Node 22.18+) runs the same check against its own environment and exits 1. Put it in the host's
  release / pre-deploy command so a bad config fails the deploy before traffic moves:
  `npm run check:prod && <your build or start command>`.

`development` and `test` are never blocked, so local runs and CI keep using ledger payments, `./.storage` and dev codes.

## Scheduled jobs

Each job is a `POST` with `Authorization: Bearer $CRON_SECRET` to `$WATCHDOG_URL` (the public API origin, e.g.
`https://api.yourdomain.com`). Every job takes a Postgres advisory lock, so an overlapping or doubled call is a no-op.

| Job | Endpoint | Cadence | Command |
|---|---|---|---|
| Watchdog: re-dispatch, prep delays, shift escalation, chat close, batch routes | `/api/v1/cron/watchdog` | every 60 s | `npm run cron` (loop) or `npm run cron:once` |
| Compliance watchdog: renewal reminders, expired-capability revocation, 90-day metrics | `/api/cron/compliance-watchdog` | daily | `npm run cron:daily` |
| Retention review: report only, deletes nothing | `/api/cron/retention-review` | daily | `npm run cron:daily` |

`scripts/cron.mjs` reads `WATCHDOG_URL` and `CRON_SECRET` from the environment (or `.env`). With `--once` it exits 1
when a call fails, so the scheduler records the failure. `--job` takes `watchdog`, `compliance-watchdog`,
`retention-review` or `daily` (the two daily jobs).

### The 60-second watchdog needs a host scheduler

CI schedulers are too slow for it: GitHub Actions runs scheduled workflows at most every 5 minutes, often starts them
late under load, and turns them off in public repositories after 60 days without activity. Use one of these:

1. **Always-on worker process** next to the API (Render background worker, Fly process group, Railway service,
   a systemd unit): `npm run cron` with `WATCHDOG_URL` and `CRON_SECRET` set. It loops every `WATCHDOG_INTERVAL_SECONDS` (60).
2. **Host cron, every minute**: `* * * * *  cd /srv/harvestrun && npm run -s cron:once`
   (or the same `curl -fsS -X POST -H "Authorization: Bearer $CRON_SECRET" "$WATCHDOG_URL/api/v1/cron/watchdog"`).
3. **Supabase `pg_cron` + `pg_net`** on the same database, every minute: schedule `net.http_post` to the watchdog URL
   with the `Authorization` header. Keep the secret in Supabase Vault, not in the job text.

Whichever you choose, add a second schedule for the daily jobs (`npm run cron:daily`, or the two endpoints by curl).

### Daily jobs on GitHub Actions

`.github/workflows/cron.yml` runs `cron:daily` every day at 07:23 UTC and has a **Run workflow** button for any single job.
It needs repository secrets `WATCHDOG_URL` and `CRON_SECRET`. Until both exist each run skips with a notice.
If your host already runs the daily jobs, leave the secrets unset or disable the workflow.

## Deploy checklist for this part

1. Generate `AUTH_SECRET` and a different `CRON_SECRET`:
   `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` (twice).
2. Set them, a live `STRIPE_SECRET_KEY` (plus `STRIPE_WEBHOOK_SECRET`) and the `S3_*` values on the host.
3. Add `npm run check:prod` to the release command and point the health check at `/api/health`.
4. Start the 60 s watchdog (option 1, 2 or 3 above) and the daily jobs.
5. Confirm: `/api/health` answers 200, and the scheduler log shows `200` lines for each job.
