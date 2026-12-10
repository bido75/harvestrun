# Compliance upgrade: 3-tier worker verification and legal agreements

This builds the "Onboarding Gates & Legal Agreement Tracking" and "Compliance 3-Tier Verification & Legal Flows" specs
onto the checks HarvestRun already had (Checkr, licence/insurance review, VIN, Stripe Connect, farm labor, selfie checks).
Nothing was duplicated: every tier requirement reads an existing column where one existed.

## Tiers

| Tier | Badge | Requirements | Existing field it reads |
| --- | --- | --- | --- |
| 1 | Identity Verified | email, phone, legal name, DOB 18+, government ID, selfie | `users.email_verified_at`, `phone_verified_at`, `w9_legal_name`/`full_name`, new `users.date_of_birth`, new `worker_profiles.identity_status` (an approved driver's licence also approves it), `last_selfie_verified_at` |
| 2 | Approved Worker | Tier 1, W-9, payouts, emergency contact, GPS permission, contractor agreement, all enforced agreements, one work track | `users.w9_status`, `stripe_payouts_enabled` (always true in ledger mode), `emergency_contact_*`, new `gps_permission_granted`, `contractor_agreement_at`, `user_legal_acceptances` |
| 3 | Trusted Worker | Tier 2, 10 completed gigs or $1,000 earned, clean standing | `completed_gigs`, `payout_ledger`, `is_suspended`, `strike_count` (< 3), `background_status` not consider/suspended |

Work tracks (Tier 2 needs one):

- **Delivery:** licence and insurance approved and in date, VIN verified, driving not paused.
- **Farm shifts:** `farm_labor_approved`.
- **Equipment:** new `equipment_operator_approved`. Equipment gigs also need Tier 3.

Tier flags are cached on `worker_profiles` (`tier1_identity_verified`, `tier2_active_worker`, `tier3_trusted_worker`, `tier2_missing`).
They are refreshed before every claim and feed, on `/api/me`, after each admin review, and nightly by the compliance watchdog.
The database claim guards read the cache through `app.worker_tier_block_reason`, and the API role cannot write any of these columns.

## Background checks

"No upfront background check for Tier 1/2" is a policy switch, not a removed rule.
`compliance_settings.background_check_policy` is set in Admin → Workers → Agreements & policy (reason code and step-up required):

- `home_delivery_and_high_risk` (default, chosen by Vinny): home deliveries, pick-and-deliver, livestock hauls and equipment gigs need a clear Checkr report. Supervised farm shifts open at Tier 2.
- `all_paid_gigs`: the old behaviour.
- `high_risk_only`: livestock and equipment only.

### Progressive unlock (migration 0023)

The check is never a day-one blocker for standard work. An Approved Worker (Tier 2) can go online and take deliveries,
pick-and-deliver gigs and farm shifts right away. For the gig kinds the policy covers, a clear check is needed once the
worker has completed `compliance_settings.background_check_after_gigs` gigs (default 10, the same number that unlocks
Trusted Worker). A clear check is also part of Tier 3, so it is what unlocks the next level. Livestock hauls and equipment
gigs still need it from the first gig. `0` restores "check before the first gig". Admins change the number in
Admin → Workers → Agreements & policy (reason code and step-up required).

Going online, the shift-escalation push and admin force-assign now use the same tier gate instead of a blanket
"background clear" rule. The Digital ID Pass unlocks during the window with the label "ACTIVE • NEW WORKER";
after the threshold it needs the clear check again, and a "consider" or "suspended" report always locks it.

## Legacy grace period

Workers who were already approved under the old rules (contractor agreement signed and background clear) get `tier_grace_until = migration date + 30 days`.
Until then they keep working under the old rules, which still require a clear background check for every gig.
Suspensions and driving pauses still apply.
The worker home screen and onboarding show the deadline.
Nothing is loosened, and nobody loses work the day the migration runs.

## Legal agreements

- `legal_documents` are versioned. A version only blocks work once compliance marks it `enforced`.
- `user_legal_acceptances` records the exact version, timestamp, IP and user agent. It is unique per user, document and version.
- State addenda cover CA, NY, NJ, MA, WA, CO, VA, CT, TX and FL. Every other state gets `state_terms_default`. The worker's home state and each gig farm's state both count.
- Migration 0018 seeds 17 documents from `harvestRun compliance.txt` as **`2026-12-draft-1`, not enforced, marked "DRAFT, pending counsel review"**. Publish counsel-approved text as a new version (`POST /api/admin/legal-publish`), then enforce it.
- Farmers with an unaccepted enforced farmer document cannot post shifts until they accept it.

## Performance watchdog

The nightly compliance watchdog stores 90-day metrics on `worker_profiles`: `completion_rate`, `on_time_arrival_rate`, `cancellation_rate`, `customer_rating_avg`, `farmer_rating_avg` and `no_show_count_90d`.

- They read delivered orders, completed shifts, reviews and the new `worker_reliability_events` table.
- That table records no-shows (claim lapsed, route not started, shift not clocked in), late pickups and worker cancellations. It is backfilled from 90 days of `order_events`.
- A profile is flagged for review (`review_flagged_at`, `review_flag_reason`, `review_flag_source`) when either of these is true:
  - more than 2 no-shows in 90 days;
  - an average rating below 4.0, counted once there are at least 5 ratings.
- Fraud, safety and property-damage reports also flag the person reported.
- A flag removes clean standing, which costs Trusted Worker (Tier 3). It never blocks Tier 2 gigs.
- Performance flags clear themselves when the numbers recover. Incident and admin flags are closed by an admin with a reason code.

## Incidents (P1–P4)

| Severity | Respond | Default for |
| --- | --- | --- |
| P1 | immediately | SOS, injury, threats/violence |
| P2 | < 1 hour | harassment, identity fraud, fraud, theft, delivery tampering, safety or equipment violation |
| P3 | < 4 hours | vehicle, animal, property damage |
| P4 | < 24 hours | weather, other |

- **Reporting.** People on an order or shift can report the driver, customer, farm or worker (`POST /api/v1/safety/report`). SOS is unchanged.
- **Snapshots.** Every new incident, SOS included, gets an evidence snapshot in `incident_evidence_snapshots`:
  - Parts: the order and its events, the shift and timecards, GPS pings, masked messages, photos, and the verification records of both people.
  - Each part has a SHA-256 of the stored JSON (`sha256(payload::text)`).
  - The table is append-only. "Snapshot again" adds a new set.
- **Litigation hold.** New incidents start on legal hold. While it is on, the records can't be purged, and neither person's account can be deleted or anonymized. Compliance releases a hold with a reason code and step-up.
- **Immediate suspension.** Reports of identity fraud, theft, threats/violence or delivery tampering, and P1/P2 safety or equipment violations, pause the reported account at once:
  - The person is notified and their sessions are revoked.
  - Admins reinstate them from the incident card.
  - Turn this off in Admin → Workers → Agreements & policy ("Review first") if you'd rather review before pausing.
- **Re-grading.** Admins can re-grade severity with a reason code. The response deadline is recomputed from when the incident was filed.

## Data retention

`data_retention_records` classes: identity, financial/tax and gig telemetry 7 years; messages 3 years; incidents and legal/insurance 10+ years.
`purgeable()` fails closed and never purges while a litigation hold is active.

## Migrations

| File | What |
| --- | --- |
| `0017_worker_tiers_legal.sql` | Tier, identity, GPS, equipment and grace columns; `compliance_settings`, `legal_documents`, `user_legal_acceptances`, `data_retention_records`; tier-aware claim guards for orders and shifts |
| `0018_legal_document_drafts.sql` | Draft legal documents (not enforced) |
| `0019_performance_incidents.sql` | `worker_reliability_events` (with a 90-day backfill), performance metrics and review flag, incident severity/deadline/subject/hold, `incident_evidence_snapshots` (append-only), auto-suspend policy switch; shift no-shows are now logged |

Run `npm run db:migrate && npm run db:seed`.

## API

- `GET /api/compliance/status`: tiers, badges, what is missing, grace, policy.
- `GET /api/compliance/agreements?role=&state=`: documents with text and my acceptance.
- `GET /api/compliance/can-claim?order_id=|shift_id=`: dry-run claim check.
- `POST /api/compliance/accept-agreements {role, document_ids, agree: true}`
- `POST /api/onboarding/identity | identity-doc | gps-permission | equipment-operator | driver-docs`
- `POST /api/v1/safety/report {kind, subject, order_id | shift_id, notes}`
- Admin: `GET /api/admin/incident-detail?id=`, `POST /api/admin/incident-severity | incident-hold | incident-snapshot | review-flag-clear | auto-suspend-policy`
- Admin: `GET /api/admin/legal`, `POST /api/admin/legal-publish | legal-enforce | background-policy`. Gear review takes `identity` and `equipment`.
