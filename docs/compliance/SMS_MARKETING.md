# Marketing opt-in, opt-out and lead capture

How HarvestRun collects marketing consent, honors opt-outs and keeps proof, built to pass US toll-free SMS
verification (Twilio, CTIA, TCPA) and email bulk-sender rules (CAN-SPAM, Gmail/Yahoo one-click unsubscribe).

## Before you submit toll-free verification

1. Set these in the server environment (`.env.example` documents each):

   | Setting | Example | Where it shows |
   |---|---|---|
   | `PUBLIC_APP_URL` | `https://harvestrun.app` | Every link in texts and emails, the Twilio signature check. Production refuses to start without an https value. |
   | `MARKETING_LEGAL_NAME` | `HarvestRun LLC` | `/sms-terms`, email footers. Must match your EIN / Trust Hub name exactly. |
   | `SUPPORT_EMAIL`, `SUPPORT_PHONE` | `support@harvestrun.app`, `+1 (855) 555-0123` | HELP reply, `/sms-terms`, `/sms-opt-in` |
   | `MARKETING_POSTAL_ADDRESS` | street or PO box | Every marketing email (CAN-SPAM), `/sms-terms` |
   | `MARKETING_SMS_MAX_PER_MONTH` | `6` | "Up to 6 msgs/month" in every disclosure; the sender enforces it |
   | `MARKETING_EMAIL_FROM` | `HarvestRun <hello@news.harvestrun.app>` | Sender of marketing email (use a separate verified subdomain). Unset = no marketing email goes out. |
   | `RESEND_WEBHOOK_SECRET` | `whsec_...` | `/api/webhooks/resend` (complaints, bounces). Unset = that webhook refuses everything. |
   | `TWILIO_ADVANCED_OPT_OUT` | `1` | See "Keyword replies" below |

   Until a value is set it shows on the public pages as `[SUPPORT_EMAIL not set]`, and Admin › Marketing lists what is missing.
2. Publish counsel-approved versions of `privacy_policy` and `tos` (the current ones are `2026-12-draft-1` and say DRAFT at the top;
   reviewers read them).
3. In Twilio Console, point the toll-free number's (or its Messaging Service's) "A message comes in" webhook to
   `POST {PUBLIC_APP_URL}/api/webhooks/twilio/sms`.
4. In Resend › Webhooks, add `{PUBLIC_APP_URL}/api/webhooks/resend` for `email.complained`, `email.bounced`, `email.opened`, `email.clicked`.
5. Paste the keyword replies below into Twilio › Messaging Service › Opt-Out Management (Advanced Opt-Out).
6. Fill in the verification form (see the appendix of the build prompt in project files) with the URLs below.

## Public pages (no login)

| URL | What |
|---|---|
| `/sms-opt-in` | The page to give carrier reviewers: form, both SMS boxes, sample messages, JOIN keyword, rates, STOP/HELP, links |
| `/welcome` | Landing page with the lead form. Signed-out web visitors to `/` land here. |
| `/subscribe` | Lead form for customers, farmers and gig workers |
| `/unsubscribe` | Opt out by email/phone, or one tap from an email link (`?t=`) |
| `/privacy` | Privacy policy plus the "Text messaging and mobile information" section (no sharing of SMS opt-in data) |
| `/terms` | Terms of service, links to `/sms-terms` |
| `/sms-terms` | SMS program terms: program, how to opt in, frequency, rates, **STOP**/**HELP**, support, carrier liability, privacy |

Every web page also has a footer with Privacy · Terms · SMS Terms · Get texts · Unsubscribe.

## Where people opt in

Three **separate, optional, unchecked** boxes, each with its full disclosure right beside it (`src/domain/marketing.ts` → `disclosures()`):

| Channel | Box | Used for |
|---|---|---|
| `sms_transactional` | "Text me order and delivery updates from HarvestRun…" | Order confirmations, driver on the way, delivered, substitutions |
| `sms_marketing` | "Yes, text me HarvestRun offers, seasonal farm drops and new-farm alerts…" | Offers (capped, 8 am–8 pm local only) |
| `email_marketing` | "Email me HarvestRun offers, seasonal picks and farm news…" | Marketing email |

They appear on `/sms-opt-in`, `/welcome`, `/subscribe`, signup (`/sign-in` → Create account; SMS boxes appear once a number is entered),
checkout (a separate "Save my choices" card; placing the order never depends on it), the delivered-order screen (offers only, dismissible)
and Profile › Preferences (switches showing current status and the wording). Nothing is ever pre-checked, and an unchecked box at
signup or checkout never opts anyone out; only the profile switches, STOP and unsubscribe do.

The wording is served by `GET /api/marketing/program` with a version (`CONSENT_VERSION`); the server rejects a form built from an older
version, so the stored wording always matches what was on screen. Change the wording only together with a new `CONSENT_VERSION`.

## Keyword replies

Inbound texts hit `POST /api/webhooks/twilio/sms`. The `X-Twilio-Signature` is verified against `PUBLIC_APP_URL` + path before anything
is stored, and each `MessageSid` is handled once.

| Text | Effect | Reply |
|---|---|---|
| STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT, REVOKE, OPT OUT, or a clear "stop texting me" | Both SMS channels off, number suppressed, the account's SMS switches off | `HarvestRun: You're unsubscribed and will receive no more texts from us. Reply START to resubscribe.` |
| START, UNSTOP, YES | Order texts back on; offers back on only if they were on before STOP | `HarvestRun: You're resubscribed to HarvestRun texts. Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to cancel.` |
| HELP, INFO, SUPPORT | Logged | `HarvestRun: Help at {SUPPORT_EMAIL} or {SUPPORT_PHONE}. Order & delivery texts and optional offers. Msg & data rates may apply. Reply STOP to cancel.` |
| JOIN, SUBSCRIBE | Offers on (keyword opt-in) | `HarvestRun: You're subscribed to offers & farm drops. Up to N msgs/month. Msg & data rates may apply. Reply HELP for help, STOP to cancel.` (always sent by the app) |
| anything else | Stored only, never treated as consent | none |

With `TWILIO_ADVANCED_OPT_OUT=1` (default) Twilio sends the STOP/START/HELP replies, so the app returns empty TwiML to avoid double texts.
Admin › Marketing shows the exact texts to paste, with your support details filled in.

## Sending rules

All marketing goes through `sendProgramSms` / `sendProgramEmail` in `src/server/services/marketing.ts`:

- Only to `opted_in` and not suppressed.
- Texts: 8:00 am to 8:00 pm in the person's time zone, at most `MARKETING_SMS_MAX_PER_MONTH` per 30 days. Opt-in confirmations go out
  at once (consent and suppression still apply).
- Emails: `List-Unsubscribe` + `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, a signed unsubscribe link, the reason they get it,
  the legal name and postal address.
- Every attempt is logged in `marketing_sends` (sent, skipped, failed or blocked with the reason).
- Order/delivery texts (`src/server/services/notify.ts`) stop for anyone who opted out of order texts or texted STOP.

No campaign sender is included yet: when one is built it must call these two functions per recipient.

## Data

Migration `supabase/migrations/0024_marketing_consent.sql`:

- `marketing_contacts`: one row per person (the qualified lead): names, email, E.164 phone, ZIP, in delivery area (null when no
  geocoder is configured), interested as, interests, source, UTM, lead score (0–100) and status (new, engaged, customer, waitlist,
  unsubscribed), and current status per channel. Linked to the account when the person signs up with the same email or phone.
- `consent_events`: **append-only and hash-chained**. One row per opt-in, opt-out, HELP and confirmation: channel, method, consent version,
  the exact text shown or sent, its SHA-256, phone/email at the time, page URL, IP, user agent, Twilio MessageSid, admin and reason.
  Updates and deletes are refused by the database. Kept after account deletion as proof.
- `marketing_suppressions`: SHA-256 of a phone or email that must not be contacted (STOP, unsubscribe, complaint, hard bounce, account deleted).
- `marketing_sends`, `sms_inbound_messages`: send log and inbound text log.

Existing users who gave a phone at signup ("Mobile (for delivery texts)") and have order texts on are imported with
`sms_transactional = opted_in`, method `import`. Nobody is opted into marketing by the migration.

## Answering a "proof of opt-in" request

Admin › Marketing › search the number › **Consent history** shows every event with the wording, time, page, IP and browser, plus whether the
hash chain is intact. The same data is at `GET /api/admin/marketing-contact?id=…` (needs `marketing.read`).

## Admin

Admin › Marketing (`/admin/marketing`): counts, last-30-day opt-ins and opt-outs, sources, send results, missing settings, webhook URLs,
keyword replies, the lead list with filters, consent history and manual opt-out (support calls), and CSV export of people who can be
messaged on one channel right now. Permissions: `marketing.read` (super admin, compliance officer, support agent), `marketing.manage`
(same), `marketing.export` (super admin, compliance officer; needs step-up; every export is in the admin audit log).

## API

| Route | Who | |
|---|---|---|
| `GET /api/marketing/program` | public | Disclosures, version, SMS terms details |
| `POST /api/marketing/subscribe` | public, 10/min per IP, honeypot | Lead form |
| `GET`/`POST /api/marketing/me` | signed in | My status and history / change from checkout, delivered order, profile |
| `POST /api/marketing/unsubscribe` | public, 10/min per IP | Same answer whether or not the address is known |
| `POST /api/marketing/one-click?t=` | public | RFC 8058 target (`GET` only redirects to `/unsubscribe`) |
| `POST /api/webhooks/twilio/sms` | Twilio (signed) | Inbound texts |
| `POST /api/webhooks/resend` | Resend (Svix-signed) | Complaints, bounces, engagement |
| `GET /api/legal/privacy`, `/api/legal/terms` | public | Latest active legal text |
| `GET /api/admin/marketing`, `marketing-contacts`, `marketing-contact`, `marketing-export`; `POST /api/admin/marketing-opt-out` | admin | See above |
