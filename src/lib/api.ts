// API client: bearer auth with transparent refresh, structured errors, idempotency keys and uploads.
import Constants from 'expo-constants';
import { Platform } from 'react-native';
import { deviceId, tokenStore } from './token-store';

// Where the API lives. On web the API is served from the same origin as the page, so a relative
// base always works. On a phone "localhost" is the phone itself, so in development we use the
// dev server's LAN host (the one Expo Go loaded the bundle from) unless a non-local URL is set.
// A private LAN address (10.x, 192.168.x, 172.16-31.x) counts as local: the PC's LAN IP changes
// between networks, and on web it would make every call cross-origin and fail the CORS preflight.
const LOCAL_HOST = /\/\/(localhost|127\.0\.0\.1|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:|\/|$)/;
function resolveApiBase(): string {
  const configured = (process.env.EXPO_PUBLIC_API_URL ?? '').replace(/\/$/, '');
  const isLocal = !configured || LOCAL_HOST.test(configured);
  if (Platform.OS === 'web') return isLocal ? '' : configured;
  if (!isLocal) return configured;
  const hostUri = Constants.expoConfig?.hostUri ?? (Constants as any).expoGoConfig?.debuggerHost;
  if (hostUri) return `http://${hostUri.split('/')[0]}`;
  return configured;
}

export const API_BASE = resolveApiBase();

export class ApiError extends Error {
  constructor(message: string, public status: number, public code?: string, public details?: unknown) {
    super(message);
  }
}

interface Tokens { access_token: string; refresh_token: string; expires_in: number }
let access: string | null = null;
let refreshing: Promise<boolean> | null = null;
const authListeners = new Set<(signedIn: boolean) => void>();

export const auth = {
  onChange(fn: (signedIn: boolean) => void) { authListeners.add(fn); return () => { authListeners.delete(fn); }; },
  accessToken: () => access,
  /** Swap in a fresh access token for the same session (e.g. after a verification updated its claims). */
  setAccess(token: string) { access = token; },
  async set(t: Tokens | null) {
    access = t?.access_token ?? null;
    await tokenStore.set(t?.refresh_token ?? null);
    authListeners.forEach((f) => f(!!t));
  },
  /** Exchange the stored refresh token for a new pair (single flight). */
  async refresh(): Promise<boolean> {
    if (refreshing) return refreshing;
    // Never rejects: callers fire this from effects and timers, where a rejection would go unhandled.
    // Secure storage can throw (locked keychain, corrupted keystore, storage disabled on web) and a proxy
    // can answer 200 with a non-JSON body; both count as a failed refresh.
    refreshing = (async () => {
      try {
        const rt = await tokenStore.get();
        if (!rt) return false;
        const res = await fetch(`${API_BASE}/api/auth/refresh`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refresh_token: rt }) }).catch(() => null);
        if (!res) return !!access; // offline: keep what we have
        if (!res.ok) { await auth.set(null); return false; }
        await auth.set(await res.json());
        return true;
      } catch {
        return false;
      }
    })().finally(() => { refreshing = null; });
    return refreshing;
  },
};

export const newIdempotencyKey = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;

async function request<T>(method: string, path: string, body?: unknown, opts: { idempotencyKey?: string; raw?: Blob | ArrayBuffer; contentType?: string } = {}, retried = false): Promise<T> {
  const headers: Record<string, string> = { 'x-device-id': await deviceId().catch(() => 'unknown') };
  if (access) headers.authorization = `Bearer ${access}`;
  if (opts.idempotencyKey) headers['idempotency-key'] = opts.idempotencyKey;
  if (opts.raw) headers['content-type'] = opts.contentType ?? 'application/octet-stream';
  else if (body !== undefined) headers['content-type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}`, { method, headers, body: opts.raw ?? (body !== undefined ? JSON.stringify(body) : undefined) });
  } catch (err) {
    // In development, name the address and the cause so a wrong API base is obvious on a phone.
    const detail = __DEV__ ? ` (${API_BASE || 'same origin'}${path}: ${err instanceof Error ? err.message : String(err)})` : '';
    throw new ApiError(`Can't reach HarvestRun. Check your connection.${detail}`, 0, 'network');
  }
  if (res.status === 401 && !retried && !path.startsWith('/api/auth/')) {
    if (await auth.refresh()) return request<T>(method, path, body, opts, true);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = (data as { error?: { message?: string; code?: string; details?: unknown } }).error;
    throw new ApiError(e?.message ?? `Request failed (${res.status})`, res.status, e?.code, e?.details);
  }
  return data as T;
}

export const api = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body?: unknown, idempotencyKey?: string) => request<T>('POST', path, body ?? {}, { idempotencyKey }),
  put: <T>(path: string, body: unknown) => request<T>('PUT', path, body),
  patch: <T>(path: string, body: unknown) => request<T>('PATCH', path, body),
  del: <T>(path: string) => request<T>('DELETE', path),
  /** Upload a local file (camera/picker URI) as the raw request body. Returns the upload id. */
  async upload(kind: string, uri: string, mime = 'image/jpeg'): Promise<string> {
    const blob = await (await fetch(uri)).blob();
    const r = await request<{ id: string }>('POST', `/api/uploads?kind=${kind}`, undefined, { raw: blob, contentType: blob.type || mime });
    return r.id;
  },
  /** URL for an <Image> source; the token rides in the query because images can't send headers. */
  /** Same idea for links that download (admin claim packets). */
  authedUrl: (path: string) => `${API_BASE}${path}${path.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(access ?? '')}`,
  fileUrl: (id: string) => `${API_BASE}/api/uploads/${id}?access_token=${encodeURIComponent(access ?? '')}`,
};
