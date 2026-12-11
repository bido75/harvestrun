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

## Providers, in order

| Order | Provider | Keys | How it proves the number |
|---|---|---|---|
| 1 | `firebase_phone` | Server: `FIREBASE_PROJECT_ID` (optional `FIREBASE_SERVICE_ACCOUNT_JSON`). App: `firebase/GoogleService-Info.plist`, `firebase/google-services.json`, `EXPO_PUBLIC_FIREBASE_*` | The app tells the server first (`otp-fallback-start`, so limits apply), then Firebase Authentication Phone Auth sends and checks the code: React Native Firebase on iOS/Android, the Firebase JS SDK with an invisible reCAPTCHA on web. The app sends the Firebase ID token; the server runs Firebase Admin `verifyIdToken` (signature, `exp`, `iss`, `aud` = project ID, plus revocation when a service account is set) and then requires `sign_in_provider = phone`, a sign-in in the last 10 minutes and an exact E.164 `phone_number` match. |
| 2 | `twilio_verify` | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_VERIFY_SERVICE_SID` | Server starts a Verify check (SMS or voice call) and checks the code for that exact E.164 number. Used when Firebase isn't set up on that build or server, when Firebase refuses to send (reCAPTCHA blocked, quota, network), and for every "Call me" request. Optional. |

With no keys, `GET /api/auth/otp-fallback-options` returns no providers and the app hides the option.
On web, when neither backup can run (no Firebase web config and no Twilio Verify, or reCAPTCHA can't load and there's
no Twilio Verify), the app points the user to email and to the mobile app for phone verification.

App code: `src/lib/auth/otp-fallback.ts` (order and failover, no React Native imports), `src/lib/auth/firebase-phone.native.ts`
and `firebase-phone.web.ts` (Metro picks one per platform). The app signs out of Firebase right after it has the token:
HarvestRun's own session is the only one that matters.

Server code: `src/server/providers/otp-fallback.ts`. firebase-admin is loaded with Node's `require` at runtime (not
bundled by Metro), so the API server must run with `node_modules` installed, as it already does (`expo-server`).

## Firebase setup

1. Create a Firebase project (or use an existing Google Cloud project) at console.firebase.google.com.
2. Authentication > Sign-in method: enable **Phone**. Add test numbers with fixed codes there for QA.
3. Authentication > Settings > Authorized domains: add every web origin that serves the app (production domain,
   preview domains, `localhost` for development).
4. Project settings > Your apps:
   - **iOS app**, bundle ID `app.harvestrun`. Download `GoogleService-Info.plist` into `firebase/`.
     Cloud Messaging: upload the APNs auth key (.p8) so Firebase can verify silently; without it iOS shows a reCAPTCHA page.
   - **Android app**, package `app.harvestrun`. Add the SHA-1 and SHA-256 of the signing keys (the EAS keystore from
     `eas credentials`, plus the Play App Signing key once on Google Play). Download `google-services.json` into `firebase/`.
     Enable the Play Integrity API in the linked Google Cloud project.
   - **Web app**. Copy `apiKey`, `authDomain`, `projectId` and `appId` into `EXPO_PUBLIC_FIREBASE_API_KEY`,
     `EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN`, `EXPO_PUBLIC_FIREBASE_PROJECT_ID`, `EXPO_PUBLIC_FIREBASE_APP_ID`.
5. Server `.env`: `FIREBASE_PROJECT_ID=<project id>`. Optional: Project settings > Service accounts > Generate new
   private key, and put the JSON on one line in `FIREBASE_SERVICE_ACCOUNT_JSON` (never commit it).
6. Builds: with both files in `firebase/` (or EAS file environment variables `GOOGLE_SERVICES_INFO_PLIST` and
   `GOOGLE_SERVICES_JSON`), `app.config.ts` adds the `@react-native-firebase/app` and `/auth` plugins and turns on
   dynamic iOS frameworks (Firebase's Apple SDK is Swift Package Manager only), and `react-native.config.js` links
   the native modules. Then make a new development build (`eas build --profile development`); Expo Go can't run it.
   Without the files the build is unchanged and native apps use Twilio Verify as the backup.
7. Recommended: Firebase App Check and SMS region policy (Authentication > Settings > SMS region policy) to allow
   only the countries you serve, which cuts SMS fraud.

## Endpoints

- `GET /api/auth/otp-fallback-options`
- `POST /api/auth/otp-fallback-start` `{ phone, purpose, provider: 'firebase_phone' | 'twilio_verify', channel: 'sms' | 'call', mfa_ticket? }` (Firebase: checks eligibility and limits and records the start; the app sends the text)
- `POST /api/auth/verify-otp-fallback` `{ phone, purpose, provider, code | id_token, mfa_ticket? }`

| Purpose | Needs | On success |
|---|---|---|
| `onboarding`, `phone_change` | Signed-in session | New access token for the same session with `phone_verified: true` |
| `recovery` | Nothing; the number must be verified on exactly one active account without two-step sign-in or admin rights | New session |
| `mfa_fallback` | MFA ticket from the password step; the number must be the account's verified number; not for admins | New session |

Recovery answers the same way for unknown numbers. Twilio Verify texts nothing to them; with Firebase the app sends
the text anyway so the answer can't reveal which numbers have accounts, and Firebase's app checks plus our per-IP limit cap it.

## Guardrails

Counted in Postgres (`otp_verification_events`): 30 s cooldown between sends per number, 5 sends per number per hour,
10 per user, 20 per IP, and 10 wrong codes per number (30 per IP) per hour. Every attempt is recorded with purpose,
provider, channel, status, reason, IP and user agent.

On success one transaction takes an advisory lock on the number, refuses it if another account already verified it,
sets `users.phone`, `phone_verified_at = now()`, `phone_verified_via = 'otp_fallback'` (`phone_verified` is a generated
column), re-evaluates worker tiers, writes the event and `audit_log` rows, and mints the tokens.
The token claim is a hint for the app: `authenticate()` still reads the user row on every request.
