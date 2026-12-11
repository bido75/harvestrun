// Address suggestions and "use my current location" lookups: the server proxies Mapbox geocoding.
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as authRoute from '@/app/api/auth/[action]+api';
import * as suggestRoute from '@/app/api/v1/geo/suggest+api';
import * as reverseRoute from '@/app/api/v1/geo/reverse+api';
import { env } from '@/server/env';
import { call } from './helpers';

async function token() {
  const email = `geo-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
  const r = await call(authRoute.POST, 'POST', '/api/auth/signup', { params: { action: 'signup' }, body: { email, password: 'long-enough-password-1', full_name: 'Geo Tester', roles: ['customer'] } });
  expect(r.status, JSON.stringify(r.json)).toBe(201);
  return r.json.access_token as string;
}

const feature = (label: string, lng: number, lat: number) => ({ geometry: { coordinates: [lng, lat] }, properties: { full_address: label } });

describe('geo lookups', () => {
  const saved = env.mapboxToken;
  afterEach(() => { env.mapboxToken = saved; vi.unstubAllGlobals(); });

  it('needs a signed-in user', async () => {
    const r = await call(suggestRoute.GET, 'GET', '/api/v1/geo/suggest', { query: { q: '123 Main' } });
    expect(r.status).toBe(401);
  });

  it('says suggestions are off without a Mapbox token', async () => {
    env.mapboxToken = undefined;
    const t = await token();
    const s = await call(suggestRoute.GET, 'GET', '/api/v1/geo/suggest', { token: t, query: { q: '123 Main' } });
    expect(s.status).toBe(200);
    expect(s.json).toEqual({ configured: false, suggestions: [] });
    const r = await call(reverseRoute.GET, 'GET', '/api/v1/geo/reverse', { token: t, query: { lat: 39.1, lng: -84.5 } });
    expect(r.json).toEqual({ place: null });
  });

  it('returns Mapbox suggestions and the address at a fix', async () => {
    env.mapboxToken = 'pk.test';
    const fetchMock = vi.fn(async (url: string) => {
      const body = url.includes('/reverse?')
        ? { features: [feature('500 Vine St, Cincinnati, Ohio 45202', -84.51, 39.1)] }
        : { features: [feature('123 Main St, Cincinnati, Ohio 45202', -84.5, 39.11), feature('123 Main Ave, Dayton, Ohio 45402', -84.19, 39.76)] };
      return new Response(JSON.stringify(body), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const t = await token();
    const s = await call(suggestRoute.GET, 'GET', '/api/v1/geo/suggest', { token: t, query: { q: '123 Main', lat: 39.1, lng: -84.5 } });
    expect(s.json.configured).toBe(true);
    expect(s.json.suggestions).toEqual([
      { label: '123 Main St, Cincinnati, Ohio 45202', lat: 39.11, lng: -84.5 },
      { label: '123 Main Ave, Dayton, Ohio 45402', lat: 39.76, lng: -84.19 },
    ]);
    const forward = String(fetchMock.mock.calls[0][0]);
    expect(forward).toContain('autocomplete=true');
    expect(forward).toContain('proximity=-84.5%2C39.1');
    const r = await call(reverseRoute.GET, 'GET', '/api/v1/geo/reverse', { token: t, query: { lat: 39.1, lng: -84.51 } });
    expect(r.json.place).toEqual({ label: '500 Vine St, Cincinnati, Ohio 45202', lat: 39.1, lng: -84.51 });
  });

  it('rejects a too-short query', async () => {
    const t = await token();
    const s = await call(suggestRoute.GET, 'GET', '/api/v1/geo/suggest', { token: t, query: { q: 'ab' } });
    expect(s.status).toBe(400);
  });
});
