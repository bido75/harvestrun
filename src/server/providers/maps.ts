// Road distance/ETA (Mapbox Directions) and geocoding (Mapbox Geocoding).
// Without a token: straight-line distance × 1.25 road factor at 40 mph, flagged as 'estimate'.
import { distanceMeters, METERS_PER_MILE } from '@/domain/geo';
import type { GeoPoint } from '@/domain/types';
import { env } from '../env';
import { log } from '../http';

export interface Route {
  miles: number;
  minutes: number;
  source: 'mapbox' | 'estimate';
}

const ROAD_FACTOR = 1.25;
const cache = ((globalThis as { __hr_routes?: Map<string, Route> }).__hr_routes ??= new Map<string, Route>());

/** `minMinutes` floors short hops (5 min for planning; 1 min for the live "almost there" ETA). */
export function estimateRoute(from: GeoPoint, to: GeoPoint, minMinutes = 5): Route {
  const miles = Math.round(((distanceMeters(from, to) / METERS_PER_MILE) * ROAD_FACTOR) * 10) / 10;
  return { miles, minutes: Math.max(minMinutes, Math.round((miles / 40) * 60)), source: 'estimate' };
}

export async function route(from: GeoPoint, to: GeoPoint, minMinutes = 5): Promise<Route> {
  const key = `${from.lat.toFixed(4)},${from.lng.toFixed(4)}>${to.lat.toFixed(4)},${to.lng.toFixed(4)}`;
  const hit = cache.get(key);
  if (hit) return hit;
  if (!env.mapboxToken) return estimateRoute(from, to, minMinutes);
  try {
    const url = `https://api.mapbox.com/directions/v5/mapbox/driving/${from.lng},${from.lat};${to.lng},${to.lat}?overview=false&access_token=${env.mapboxToken}`;
    const r = await fetch(url);
    if (!r.ok) throw new Error(`mapbox ${r.status}`);
    const data = (await r.json()) as { routes?: { distance: number; duration: number }[] };
    const best = data.routes?.[0];
    if (!best) throw new Error('no route');
    const out: Route = { miles: Math.round((best.distance / METERS_PER_MILE) * 10) / 10, minutes: Math.round(best.duration / 60), source: 'mapbox' };
    cache.set(key, out);
    return out;
  } catch (e) {
    log('warn', { msg: 'mapbox directions failed, using estimate', error: String(e) });
    return estimateRoute(from, to, minMinutes);
  }
}

export async function geocode(address: string): Promise<{ lat: number; lng: number; label: string } | null> {
  if (!env.mapboxToken) return null;
  const url = `https://api.mapbox.com/search/geocode/v6/forward?q=${encodeURIComponent(address)}&country=us&limit=1&access_token=${env.mapboxToken}`;
  const r = await fetch(url);
  if (!r.ok) return null;
  const data = (await r.json()) as { features?: { geometry: { coordinates: [number, number] }; properties: { full_address?: string } }[] };
  const f = data.features?.[0];
  return f ? { lng: f.geometry.coordinates[0], lat: f.geometry.coordinates[1], label: f.properties.full_address ?? address } : null;
}

export interface PlaceSuggestion { label: string; lat: number; lng: number }

type V6Feature = { geometry: { coordinates: [number, number] }; properties: { full_address?: string; name?: string; place_formatted?: string } };
const toSuggestion = (f: V6Feature): PlaceSuggestion => ({
  lng: f.geometry.coordinates[0],
  lat: f.geometry.coordinates[1],
  label: f.properties.full_address ?? [f.properties.name, f.properties.place_formatted].filter(Boolean).join(', '),
});

/** Address suggestions while typing (Mapbox autocomplete, US only). Empty without a Mapbox token. */
export async function suggestAddresses(q: string, near?: { lat: number; lng: number }): Promise<PlaceSuggestion[]> {
  if (!env.mapboxToken) return [];
  const params = new URLSearchParams({ q, country: 'us', types: 'address,street,place,postcode', autocomplete: 'true', limit: '5', access_token: env.mapboxToken });
  if (near) params.set('proximity', `${near.lng},${near.lat}`);
  try {
    const r = await fetch(`https://api.mapbox.com/search/geocode/v6/forward?${params}`);
    if (!r.ok) throw new Error(`mapbox ${r.status}`);
    const data = (await r.json()) as { features?: V6Feature[] };
    return (data.features ?? []).map(toSuggestion).filter((s) => s.label);
  } catch (e) {
    log('warn', { msg: 'mapbox address suggestions failed', error: String(e) });
    return [];
  }
}

/** The street address at a GPS fix (Mapbox reverse geocoding). Null without a Mapbox token or a match. */
export async function reverseGeocode(lat: number, lng: number): Promise<PlaceSuggestion | null> {
  if (!env.mapboxToken) return null;
  const params = new URLSearchParams({ latitude: String(lat), longitude: String(lng), types: 'address', limit: '1', access_token: env.mapboxToken });
  try {
    const r = await fetch(`https://api.mapbox.com/search/geocode/v6/reverse?${params}`);
    if (!r.ok) throw new Error(`mapbox ${r.status}`);
    const f = ((await r.json()) as { features?: V6Feature[] }).features?.[0];
    return f ? { ...toSuggestion(f), lat, lng } : null;
  } catch (e) {
    log('warn', { msg: 'mapbox reverse geocoding failed', error: String(e) });
    return null;
  }
}
