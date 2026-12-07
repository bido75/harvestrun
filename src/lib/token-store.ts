// Persists the refresh token: Keychain/Keystore via SecureStore on native, localStorage on web.
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

const KEY = 'harvestrun.refresh';
const web = () => (typeof localStorage === 'undefined' ? null : localStorage);

const DEVICE_KEY = 'hr.device';
let deviceIdCache: string | null = null;

/** Stable per-install id: tags offline events and sessions (a new device triggers a selfie re-check). */
export async function deviceId(): Promise<string> {
  if (deviceIdCache) return deviceIdCache;
  let id = Platform.OS === 'web' ? web()?.getItem(DEVICE_KEY) ?? null : await SecureStore.getItemAsync(DEVICE_KEY);
  if (!id) {
    id = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
    if (Platform.OS === 'web') web()?.setItem(DEVICE_KEY, id);
    else await SecureStore.setItemAsync(DEVICE_KEY, id);
  }
  deviceIdCache = id;
  return id;
}

export const tokenStore = {
  async get(): Promise<string | null> {
    if (Platform.OS === 'web') return web()?.getItem(KEY) ?? null;
    return SecureStore.getItemAsync(KEY);
  },
  async set(v: string | null) {
    if (Platform.OS === 'web') {
      if (v) web()?.setItem(KEY, v);
      else web()?.removeItem(KEY);
      return;
    }
    if (v) await SecureStore.setItemAsync(KEY, v);
    else await SecureStore.deleteItemAsync(KEY);
  },
};
