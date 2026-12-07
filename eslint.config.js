// https://docs.expo.dev/guides/using-eslint/
const { defineConfig } = require('eslint/config');
const expoConfig = require('eslint-config-expo/flat');

module.exports = defineConfig([
  expoConfig,
  {
    ignores: ['dist/*'],
  },
  {
    // Server-only code reads its configuration at runtime. The rule guards client bundles, where
    // only static EXPO_PUBLIC_* references are inlined; these files never ship to the app.
    files: ['src/server/**', 'scripts/**', 'tests/**'],
    rules: { 'expo/no-dynamic-env-var': 'off' },
  },
]);
