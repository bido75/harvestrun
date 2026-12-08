# HarvestRun notes for coding agents

- Expo SDK 58 + Expo Router. Routes in `src/app`; never put components/utilities there.
- Business rules: `src/domain` (pure) and `src/server/services/*`. API routes stay thin and always go through `route()` in `src/server/http.ts` (roles, zod, rate limit, idempotency, structured errors).
- User-scoped DB access uses `asUser()` so RLS applies. `asService()` bypasses RLS: authorize in code first. Never throw inside a transaction after writing something that must persist (attempt counters, revocations, audit of failures): return a marker and throw after commit.
- Schema changes are new files in `supabase/migrations/` (never edit an applied one); keep `supabase/seed.sql` idempotent.
- Secrets only in `.env` (gitignored). `.env.example` documents every key.
- Before declaring done: `npm run typecheck && npm run test:unit && npm run test:integration` (needs Postgres+PostGIS).
- `npx expo install` needs api.expo.dev; use `EXPO_OFFLINE=1` if blocked.
- Dev server: run `npm run dev` (one server on 8081, cache cleared, file watching on). Do not start a second Expo server in this folder and do not use `CI=1 expo start`: a server without file watching, or one running while a pull, merge or branch switch rewrites files, serves `Requiring unknown module "NNNN"`. The post-checkout / post-merge hooks restart a running server automatically.

This is an Expo/React Native mobile application. Prioritize mobile-first patterns, performance, and cross-platform compatibility.

## Expo has changed — do not trust your training data

Expo ships breaking changes every SDK release. APIs you remember are likely renamed, moved, or removed. Before writing any code that touches an Expo, EAS, or React Native API:

1. Read the major version of the `expo` package in `package.json`.
2. Fetch the matching versioned docs: `https://docs.expo.dev/versions/v<major>.0.0/`
3. For anything else, fetch https://docs.expo.dev/llms.txt — an index of all Expo docs with corrections to common LLM misconceptions. Follow its links to the specific page you need; never answer from memory.

## Commands

Use `bunx` instead of `npx` if the project uses bun (`bun.lock` present).

```bash
npx expo install <package>  # ALWAYS use instead of npm/yarn/pnpm/bun add — resolves SDK-compatible versions
npx expo start              # start the dev server
npx expo lint               # lint
npx tsc --noEmit            # typecheck
npx expo-doctor             # diagnose dependency and config issues
npx expo install --fix      # fix incompatible package versions
```

Run lint and typecheck before declaring any task done.

## Navigation & Routing

- Use **Expo Router** for all navigation. Routes live in `src/app/` — every file there is a screen, `_layout.tsx` files define navigators. Keep non-route code (components, hooks, utils) outside `src/app/`.
- Import `Link`, `router`, and `useLocalSearchParams` from `expo-router`.
- Docs: https://docs.expo.dev/router/introduction.md

## Building with EAS

Use EAS to build, sign, and submit the app in the cloud (`eas build`, `eas submit`) and to ship over-the-air updates (`eas update`) — no local Xcode or Android Studio required. Run EAS CLI as `bunx eas-cli <command>` in Bun projects, or `npx eas-cli@latest <command>` otherwise; substitute that for bare `eas` in docs examples.
Docs: https://docs.expo.dev/eas/index.md

## Rules

- If `ios/` and `android/` directories do not exist, they are generated (Continuous Native Generation). Never create or edit them by hand — configure native behavior in `app.json` and config plugins.
- Expo Go only includes its bundled native modules. After adding a library with native code, the app needs a development build: `npx expo run:ios|android` locally, or `eas build --profile development`.
- Prefer recommended Expo modules over third-party libraries, and check your available skills before adding dependencies. Docs: https://docs.expo.dev/versions/latest/index.md
