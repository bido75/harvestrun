# Firebase native config

Put the files from the Firebase console here:

- `GoogleService-Info.plist` (iOS app `app.harvestrun`)
- `google-services.json` (Android app `app.harvestrun`)

`app.config.ts` adds the React Native Firebase plugins only when both files exist (or when
`GOOGLE_SERVICES_INFO_PLIST` / `GOOGLE_SERVICES_JSON` point at them, e.g. EAS file environment variables).
Without them the app builds exactly as before and the native apps skip the Firebase backup.

They are not committed: their Google API keys trip the repo's secret scan. Keep them here locally (git ignores
them). For EAS builds, set one of these pairs as EAS environment variables (development, preview, production):

- `GOOGLE_SERVICES_INFO_PLIST_BASE64` and `GOOGLE_SERVICES_JSON_BASE64`: the files' contents in base64
  (`base64 -i firebase/google-services.json`), visibility Sensitive. `firebase/native-config.js` writes them back
  into this folder when the build reads the app config. This is what the project uses.
- or `GOOGLE_SERVICES_INFO_PLIST` and `GOOGLE_SERVICES_JSON` as File variables.

Never put a service account key in this folder.
See docs/OTP_FALLBACK.md for the full setup.
