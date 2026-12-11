# Offstage Cloud: iOS Simulator on a remote Mac

Builds and launches HarvestRun in the iOS Simulator on an Offstage macOS 27 sandbox (Xcode 27.2). No app code is touched.

1. Put `OFFSTAGE_API_KEY=sk_offstage_…` in your gitignored `.env` (or the shell / CI secret store). Never commit it.
2. `npm install` (installs the `offstage-cloud` dev dependency, pinned to the 0.3.6 tarball).
3. `npm run offstage:verify`: smoke test (creates a sandbox, checks macOS 27, kills it). About 10 s.
4. `npm run offstage:ios`: packs the working tree (without `.env*`, `node_modules`, `ios/`), runs `npm ci`,
   `expo prebuild --platform ios`, installs CocoaPods (via a portable Ruby, the Mac has no Homebrew), `pod install`,
   a Release simulator build, boots an iPhone 18 Pro (iOS 27.2), installs, launches, and saves
   `offstage-out/screenshot.png`, logs and `summary.json`. About 8 min, roughly $0.15.

The sandbox is always killed at the end (also on Ctrl-C). Set `OFFSTAGE_KEEP_SANDBOX=1` to keep it for debugging.
Set `EXPO_PUBLIC_API_URL` to a public API URL so sign-in works on the simulator; the default points at localhost.
Needs Node 22.9+ for `--env-file-if-exists`.

## CI

`.github/workflows/ios-simulator.yml` runs the same script from GitHub Actions on pushes to `main` that change native
config, and on demand (Actions → iOS Simulator → Run workflow). The screenshot and logs are uploaded as the
`ios-simulator` artifact. Add an Offstage **service key** as the repository secret `OFFSTAGE_API_KEY`
(Settings → Secrets and variables → Actions); until it exists the job is skipped, not failed.
