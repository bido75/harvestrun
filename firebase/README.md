# Firebase native config

Put the files from the Firebase console here:

- `GoogleService-Info.plist` (iOS app `app.harvestrun`)
- `google-services.json` (Android app `app.harvestrun`)

`app.config.ts` adds the React Native Firebase plugins only when both files exist (or when
`GOOGLE_SERVICES_INFO_PLIST` / `GOOGLE_SERVICES_JSON` point at them, e.g. EAS file environment variables).
Without them the app builds exactly as before and the native apps skip the Firebase backup.

These two files hold app identifiers, not secrets. Never put a service account key in this folder.
See docs/OTP_FALLBACK.md for the full setup.
