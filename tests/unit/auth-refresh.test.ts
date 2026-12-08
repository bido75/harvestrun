// auth.refresh() is fired without awaiting from effects and timers (session start-up, the live stream's
// reconnect), so it must never reject: a rejection there is unhandled and leaves the app stuck loading.
import { afterEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn() }));
vi.mock('expo-constants', () => ({ default: { expoConfig: null } }));
vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('@/lib/token-store', () => ({ tokenStore: store, deviceId: async () => 'test-device' }));

const { auth } = await import('@/lib/api');

afterEach(() => { vi.unstubAllGlobals(); store.get.mockReset(); store.set.mockReset(); });

describe('auth.refresh never rejects', () => {
  it('reports a failed refresh when secure storage cannot be read', async () => {
    store.get.mockRejectedValue(new Error('keystore unavailable'));
    await expect(auth.refresh()).resolves.toBe(false);
  });

  it('reports a failed refresh when a 200 response is not JSON', async () => {
    store.get.mockResolvedValue('rt');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>captive portal</html>', { status: 200 })));
    await expect(auth.refresh()).resolves.toBe(false);
  });

  it('reports a failed refresh when saving the new token fails', async () => {
    store.get.mockResolvedValue('rt');
    store.set.mockRejectedValue(new Error('disk full'));
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 900 })));
    await expect(auth.refresh()).resolves.toBe(false);
  });

  it('still succeeds on a good response', async () => {
    store.get.mockResolvedValue('rt');
    store.set.mockResolvedValue(undefined);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 900 })));
    await expect(auth.refresh()).resolves.toBe(true);
    expect(auth.accessToken()).toBe('a');
  });
});
