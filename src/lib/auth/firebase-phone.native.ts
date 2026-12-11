// Firebase Phone Auth on iOS and Android through React Native Firebase.
// The native module is linked only when the Firebase config files were present at build time (app.config.ts,
// react-native.config.js). Builds without them, and Expo Go, report "not available" and the app uses Twilio Verify.
import type { FirebasePhoneClient } from './otp-fallback';

type AppModule = typeof import('@react-native-firebase/app');
type AuthModule = typeof import('@react-native-firebase/auth');

let loaded: { auth: AuthModule } | null | undefined;

function load() {
  if (loaded !== undefined) return loaded;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const app = require('@react-native-firebase/app') as AppModule;
    // The default app is created natively from GoogleService-Info.plist / google-services.json.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    loaded = app.getApps().length ? { auth: require('@react-native-firebase/auth') as AuthModule } : null;
  } catch {
    loaded = null;
  }
  return loaded;
}

export const firebasePhone: FirebasePhoneClient = {
  available: () => !!load(),
  async send(phone) {
    const m = load();
    if (!m) throw new Error('Firebase Phone Auth is not set up in this build');
    const auth = m.auth.getAuth();
    // iOS: silent APNs push, falling back to a reCAPTCHA page. Android: Play Integrity, falling back to reCAPTCHA.
    const confirmation = await m.auth.signInWithPhoneNumber(auth, phone);
    return {
      async confirm(code) {
        const cred = await confirmation.confirm(code);
        if (!cred?.user) throw Object.assign(new Error('Firebase did not finish the sign-in'), { code: 'auth/internal-error' });
        // Fresh token for our server, then leave Firebase: HarvestRun's own session is the one that counts.
        const token = await cred.user.getIdToken(true);
        await m.auth.signOut(auth).catch(() => undefined);
        return token;
      },
    };
  },
};
