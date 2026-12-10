# Backup phone verification (OTP fallback)

The primary path is unchanged: `POST /api/auth/request-phone-code` texts a 6-digit code from `TWILIO_FROM_NUMBER`,
`POST /api/auth/verify-phone` checks it. The backup takes over when that path fails.

## When the backup runs

The app logic is in `src/lib/auth/otp-fallback.ts` (`sendPhoneCode`). It falls over automatically when the primary call:

- throws a network or 5xx error,
- takes longer than 6 s (`timeoutMs`),
- or answers `sent: false` (the text did not go out, for example a toll-free number still waiting for carrier verification).

Caller errors (invalid number, number taken, too many codes) are shown as they are, because the backup would fail the same way.
"Use backup OTP verification" and "Call me with a code" let a stuck user switch by hand.
The same option is on the sign-in screen for account recovery and for a lost authenticator app.

## Providers (`src/server/providers/otp-fallback.ts`)

| Provider | Keys | How it proves the number |
|---|---|---|
| `twilio_verify` | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_VERIFY_SERVICE_SID` | Server starts a Verify check (SMS or voice call) and checks the code for that exact E.164 number. Uses Twilio's own senders. |
| `firebase_phone` | `FIREBASE_PROJECT_ID` | The app finishes Firebase Phone Auth and sends the ID token. The server verifies the RS256 signature against Google's keys, `iss`, `aud`, `exp`, `iat`, `auth_time`, `sub`, `sign_in_provider = phone` and an exact `phone_number` match. |

With no keys, `GET /api/auth/otp-fallback-options` returns no providers and the app hides the option.
The backup runs on the server, so it works the same on iOS, Android and web (no reCAPTCHA).
The app does not ship the Firebase native SDK yet; the server side is ready for when it does.

## Endpoints

- `GET /api/auth/otp-fallback-options`
- `POST /api/auth/otp-fallback-start` `{ phone, purpose, channel: 'sms' | 'call', mfa_ticket? }`
- `POST /api/auth/verify-otp-fallback` `{ phone, purpose, provider, code | id_token, mfa_ticket? }`

| Purpose | Needs | On success |
|---|---|---|
| `onboarding`, `phone_change` | Signed-in session | New access token for the same session with `phone_verified: true` |
| `recovery` | Nothing; the number must be verified on exactly one active account without two-step sign-in or admin rights | New session |
| `mfa_fallback` | MFA ticket from the password step; the number must be the account's verified number; not for admins | New session |

Recovery answers the same way for unknown numbers and texts nothing to them.

## Guardrails

Counted in Postgres (`otp_verification_events`): 30 s cooldown between sends per number, 5 sends per number per hour,
10 per user, 20 per IP, and 10 wrong codes per number (30 per IP) per hour. Every attempt is recorded with purpose,
provider, channel, status, reason, IP and user agent.

On success one transaction takes an advisory lock on the number, refuses it if another account already verified it,
sets `users.phone`, `phone_verified_at = now()`, `phone_verified_via = 'otp_fallback'` (`phone_verified` is a generated
column), re-evaluates worker tiers, writes the event and `audit_log` rows, and mints the tokens.
The token claim is a hint for the app: `authenticate()` still reads the user row on every request.
