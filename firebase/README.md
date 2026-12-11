# Firebase native config

Put the files from the Firebase console here:

- `GoogleService-Info.plist` (iOS app `app.harvestrun`)
- `google-services.json` (Android app `app.harvestrun`)

`app.config.ts` adds the React Native Firebase plugins only when both files exist (or when
`GOOGLE_SERVICES_INFO_PLIST` / `GOOGLE_SERVICES_JSON` point at them, e.g. EAS file environment variables).
Without them the app builds exactly as before and the native apps skip the Firebase backup.

They are not committed: their Google API keys trip the repo's secret scan. Keep them here locally (git ignores
them) and upload them to EAS as file environment variables, once per environment you build:

```
npx eas-cli@latest env:create --name GOOGLE_SERVICES_INFO_PLIST --type file --value ./firebase/GoogleService-Info.plist --visibility sensitive --environment development --environment preview --environment production
npx eas-cli@latest env:create --name GOOGLE_SERVICES_JSON --type file --value ./firebase/google-services.json --visibility sensitive --environment development --environment preview --environment production
```

Never put a service account key in this folder.
See docs/OTP_FALLBACK.md for the full setup.
