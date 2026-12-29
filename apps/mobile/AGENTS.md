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

Navigation is selected in the approved project baseline (TB-8, owner decision 2026-12-29, `docs/decisions/OWNER_DECISIONS.md` Part 14): `expo-router` for routing, `zustand` for state management, React Native primitives + a minimal own theme module (`src/ui/theme.ts`, `src/ui/primitives.tsx`) for UI. Routes live in `apps/mobile/src/app/` (expo-router file-based routing; entry point `index.ts` → `expo-router/entry`). Do not add alternative navigation libraries, state-management libraries, or third-party UI kits — they are not part of the approved stack. Generic Expo Router guidance applies, but version-pinned to the installed `expo-router` (~58.x, SDK 58).

## EAS build and submit

The EAS/iOS pipeline is not selected in the approved project baseline (TB-8: Open / not selected). Do not add EAS configuration or make cloud builds, submission, or OTA updates part of a task until the product owner selects a pipeline.

## Rules

- If `ios/` and `android/` directories do not exist, they are generated (Continuous Native Generation). Never create or edit them by hand — configure native behavior in `app.json` and config plugins.
- Expo Go only includes its bundled native modules. After adding a library with native code, the app needs a development build: `npx expo run:ios|android` locally, or `eas build --profile development`.
- Prefer recommended Expo modules over third-party libraries, and check your available skills before adding dependencies. Docs: https://docs.expo.dev/versions/latest/index.md
