// Firebase Phone Auth client. Metro picks firebase-phone.native.ts on iOS/Android and firebase-phone.web.ts on web;
// this file is what TypeScript and Node (tests, server bundles) see: Firebase is not available there.
import type { FirebasePhoneClient } from './otp-fallback';

export const firebasePhone: FirebasePhoneClient = {
  available: () => false,
  send: async () => { throw new Error('Firebase Phone Auth is not available here'); },
};
