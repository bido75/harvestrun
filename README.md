# HarvestRun

On-demand farm-to-door delivery and gig farm labor, as one Expo app for **web, phone and tablet**.
One account can hold several roles (**Customer**, **Farmer**, **Gig Worker**, plus **Admin**); the top bar switches between the views the account has.

Expo Router (SDK 58, TypeScript) for every screen, and Expo Router API routes (`src/app/api/**/+api.ts`) for the backend,
on **Postgres + PostGIS** with row-level security. Nothing in the core flows is mocked: every external service has a real
mode (when its keys are set) and an explicit local mode, and `/api/health` reports which one is active.

## Run it locally

```bash
npm install
cp .env.example .env                 # then fill in AUTH_SECRET and SEED_DEMO_PASSWORD (see comments)
docker compose up -d                 # Postgres 16 + PostGIS on localhost:5432 (or point DATABASE_URL at Supabase)
npm run db:reset                     # migrate + seed (local databases only)
npx expo start                       # w = web; scan the QR with Expo Go for phone/tablet
npm run cron                         # second terminal: watchdog every 60 s (re-dispatch, prep delays, shift escalation)
```

Sign in as `jordan@`, `sam@`, `lea@`, `marcus@`, `ana@`, `ray@` (pickup truck: live-animal hauls) or `admin@demo.harvestrun.app` with your `SEED_DEMO_PASSWORD`,
or use **Email code** (with `AUTH_DEV_CODES=1` the code is shown on screen until email is configured).

On a phone, set `EXPO_PUBLIC_API_URL=http://<your PC's LAN IP>:8081` in `.env` so the app can reach the API.

### Development build (background GPS, push, selfie camera)
Expo Go can't run background location or the native Gemma module. Build a dev client once with EAS (cloud build, no Android Studio needed):
```bash
npx eas-cli@latest login                                        # your Expo account
npx eas-cli@latest init                                         # links the project (adds projectId to app.json)
npx eas-cli@latest build --profile development --platform android   # installable APK link when done
npx expo start --dev-client                                     # then open the installed HarvestRun dev app
```
Android push also needs Firebase Cloud Messaging credentials uploaded with `npx eas-cli@latest credentials`. iPhone builds need an Apple Developer account.

### Tests
```bash
npm run test:unit            # pricing formulas and guardrails (no database)
npm run test:integration     # end-to-end API tests on a real database (creates harvestrun_test)
npm run typecheck
```
Set `TEST_DATABASE_URL` if your test database is not `postgres://postgres@localhost:54329/harvestrun_test`
(with Docker: `postgres://postgres:postgres@localhost:5432/harvestrun_test`).

## Providers and keys

| Service | With keys | Without keys (local mode) |
|---|---|---|
| Payments | Stripe test or live: manual-capture holds, Connect Express payouts, webhooks | Internal ledger: same flows and ledger rows, no card |
| Maps | Mapbox road miles, ETAs, geocoding | Straight line × 1.25 at 40 mph, labelled "Distance estimated" |
| SMS | Twilio texts for urgent alerts | In-app alerts only |
| Email | Resend for sign-in / reset codes | Codes shown on screen (dev only) |
| Push | Expo push service (no key needed) | n/a |
| Files | Any S3-compatible bucket | `./.storage` on disk |
| Live updates | Postgres LISTEN/NOTIFY → Server-Sent Events | Polling every 4 s if the stream drops |
| Background checks | Checkr (staging or live): candidate + hosted invitation, signed webhooks | Status stays "not started"; admin can mark clear/consider |
| Vehicle | NHTSA vPIC VIN decoder (free, no key) | n/a |
| Sales tax | Stripe Tax (`STRIPE_TAX_ENABLED=1`, paid Stripe feature) | No tax line |
| Masked chat / calls | Twilio Conversations mirror + masked voice bridge (paid) | In-app chat only, call button hidden |
| SOS | SMS to the emergency contact and `SAFETY_OPS_PHONE` | In-app alert to admins |
| On-device AI | Gemma 4 E2B / FunctionGemma 270M via LiteRT (dev build only) | Server Gemma, then deterministic rules |

Stripe webhook: `stripe listen --forward-to localhost:8081/api/webhooks/stripe` and copy the `whsec_…` into `STRIPE_WEBHOOK_SECRET`.
Handled: `payment_intent.amount_capturable_updated`, `payment_intent.succeeded`, `payment_intent.canceled`, `payment_intent.payment_failed`,
`charge.refunded`, `account.updated`, `transfer.created`, `transfer.reversed`, `checkout.session.completed` (saved cards).

## How the important rules are enforced

- **Auth**: scrypt passwords, 15-minute access tokens, rotating refresh tokens (reusing an old one revokes the session),
  6-digit email codes (10 min, 5 attempts), password reset revokes all sessions. Tokens live in SecureStore on phones.
- **RBAC + RLS**: every route declares its roles; every user query runs as the `harvestrun_api` Postgres role with
  `app.user_id` set, so the database refuses rows the user may not see even if a route has a bug.
- **Abuse**: per-IP/per-user rate limits (stricter on sign-in), Origin check on browser mutations, audit log of sensitive actions,
  `Idempotency-Key` required on order placement and refunds.
- **Checkout**: road miles → fee; the card is held for the estimate + 15% of weighed items; the order, its lines, the payment
  row and the stock decrement are one transaction (a failure voids the hold).
- **Weigh & capture**: the farmer enters exact weights; the final amount is captured (never above the hold, the rest is released)
  and a random 192-bit pickup QR is minted.
- **Dispatch**: gigs show only to eligible workers (cooler for cold chain, no sedans over 40 lb, Farm Labor for Pick & Deliver);
  claims are atomic with a lease: if the worker doesn't start the trip in `CLAIM_LEASE_MINUTES`, the gig is re-offered.
- **Pickup / drop-off**: QR must match; cold chain needs ≤ 40 °F and a cooler photo; delivery needs a door photo. Enforced in SQL triggers too.
- **Shifts**: posting requires WPS + water/shade confirmations; clock-in and clock-out must be within 200 m of the farm pin
  (checked by PostGIS in a trigger) with GPS accuracy ≤ 100 m; adjustments need a note; approval bills the farm wages + 15%.
- **Money**: every split lands in `payout_ledger` exactly once (unique index). Stripe transfers run after the transaction
  and stay pending until the recipient finishes Connect onboarding. Platform rows include card fees (2.9% + 30¢),
  a 1.2% insurance reserve on orders and $0.65/hr occupational accident cover on shifts, matching the unit-economics sheet.

Pricing (`src/domain/delivery-pricing.ts`): express `($8.99 + $0.95/mi) x peak multiplier` (1.00-1.50x: +0.15 peak window,
+0.10-0.25 when open gigs outnumber online drivers, +0.10 adverse weather via `pricing_zone_flags`), Neighborhood Batch
`$6.99 + $0.25/mi` of the order's route share (4–7 PM, never surge-priced), Pick & Deliver express + `$6` pick fee, service fee 6%,
commission 10%, labor markup 15%. Drivers are guaranteed `max($18/hr x active time, $0.65/mi [+ $1.25/stop on batches])`
+ `$3` rush bonus at peak, never less than the delivery fees, plus 100% of tips; the platform pays any top-up.
Each order snapshots its multiplier and guarantee, so later rate changes never move an existing order.

## Layout
```
supabase/migrations/   0001 core (users, sessions, codes, uploads, audit, notifications) · 0002 marketplace · 0003 rules,
                       claims, geofence, discovery, realtime triggers · 0004 row-level security · 0005 audit inserts
                       0006 AI engine · 0007–0009 MASTER_SPEC slices 1–3 · 0010 watchdog · 0011 cooler AI pre-screen
supabase/seed.sql      idempotent demo data
scripts/db.mjs         migrate | seed | reset
scripts/cron.mjs       scheduled-job runner (npm run cron / cron:once / cron:daily)
scripts/check-production-env.mjs  production preflight (npm run check:prod)
src/domain/            pure pricing, guardrails, geo (unit tested)
src/server/            env, db (asUser/asService), auth, http (route wrapper), providers/, services/, realtime
src/app/api/           API routes (see each file's header comment)
src/app/               sign-in, onboarding, customer/, farmer, worker, admin, notifications
tests/unit, tests/integration
```

## Known limits
- Needs an EAS development build (not Expo Go): background GPS while the app is closed, push on a real device, on-device Gemma (LiteRT).
  In Expo Go telemetry streams only while the app is open, and AI falls back to the server.
- Scheduled jobs are HTTP crons: the watchdog every 60 s, the compliance watchdog and retention review daily. Locally `npm run cron`;
  in production a host scheduler. See [docs/OPERATIONS.md](docs/OPERATIONS.md).
- With `NODE_ENV=production` the API refuses to start on dev-grade settings (weak or missing `AUTH_SECRET`/`CRON_SECRET`,
  ledger or test-mode payments, local-disk storage). See [docs/OPERATIONS.md](docs/OPERATIONS.md).
- Live updates use a long-lived LISTEN connection, so host the API on a Node server (`npx expo export` + `expo-server`), not a
  serverless edge. On Supabase you can switch the client to Supabase Realtime instead; the tables are added to its publication.
- Rate limits are in memory per server process; use Redis when running several instances.
