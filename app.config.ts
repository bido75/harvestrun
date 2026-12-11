// Extends app.json. Adds Firebase Phone Auth (the backup phone verification) to native builds only when the
// Firebase config files exist, so builds without them are unchanged. See firebase/README.md.
import type { ConfigContext, ExpoConfig } from 'expo/config';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const firebase = require('./firebase/native-config') as { iosFile: string; androidFile: string; enabled: boolean };

type PluginEntry = string | [string, Record<string, unknown>];

export default ({ config }: ConfigContext): ExpoConfig => {
  const base = config as ExpoConfig;
  if (!firebase.enabled) return base;
  const plugins = ((base.plugins ?? []) as PluginEntry[]).map((p): PluginEntry => {
    if (Array.isArray(p) && p[0] === 'expo-build-properties') {
      const props = p[1] as { ios?: Record<string, unknown> };
      // Firebase Apple SDK 13+ ships only through Swift Package Manager and needs dynamic frameworks.
      return ['expo-build-properties', { ...props, ios: { ...(props.ios ?? {}), useFrameworks: 'dynamic' } }];
    }
    return p;
  });
  return {
    ...base,
    ios: { ...base.ios, googleServicesFile: firebase.iosFile },
    android: { ...base.android, googleServicesFile: firebase.androidFile },
    plugins: [...plugins, '@react-native-firebase/app', '@react-native-firebase/auth'],
  };
};
