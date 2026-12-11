// Firebase Phone Auth on the web through the Firebase JS SDK with an invisible reCAPTCHA.
// Needs the EXPO_PUBLIC_FIREBASE_* web config; without it (or when reCAPTCHA can't load, e.g. blocked by the
// network or a content blocker) the app falls back to Twilio Verify, then to email sign-in.
import { getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import { getAuth, RecaptchaVerifier, signInWithPhoneNumber, signOut } from 'firebase/auth';
import type { FirebasePhoneClient } from './otp-fallback';

// Static references so Expo inlines them at build time.
const config = {
  apiKey: process.env.EXPO_PUBLIC_FIREBASE_API_KEY,
  authDomain: process.env.EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN,
  projectId: process.env.EXPO_PUBLIC_FIREBASE_PROJECT_ID,
  appId: process.env.EXPO_PUBLIC_FIREBASE_APP_ID,
};
const configured = !!(config.apiKey && config.authDomain && config.projectId && config.appId);
const APP_NAME = 'harvestrun-phone';

function app(): FirebaseApp {
  return getApps().find((a) => a.name === APP_NAME) ?? initializeApp(config, APP_NAME);
}

let verifier: RecaptchaVerifier | null = null;

/** One hidden container and verifier per page; cleared after a failure so the next try gets a fresh widget. */
function recaptcha() {
  if (verifier) return verifier;
  let el = document.getElementById('firebase-recaptcha');
  if (!el) {
    el = document.createElement('div');
    el.id = 'firebase-recaptcha';
    document.body.appendChild(el);
  }
  verifier = new RecaptchaVerifier(getAuth(app()), el, { size: 'invisible' });
  return verifier;
}

export const firebasePhone: FirebasePhoneClient = {
  available: () => configured && typeof document !== 'undefined',
  async send(phone) {
    const auth = getAuth(app());
    let confirmation;
    try {
      confirmation = await signInWithPhoneNumber(auth, phone, recaptcha());
    } catch (e) {
      verifier?.clear();
      verifier = null;
      throw e;
    }
    return {
      async confirm(code) {
        const cred = await confirmation.confirm(code);
        const token = await cred.user.getIdToken(true);
        await signOut(auth).catch(() => undefined);
        return token;
      },
    };
  },
};
