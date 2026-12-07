import type { GeoPoint } from './types';

const EARTH_RADIUS_M = 6_371_000;
export const METERS_PER_MILE = 1609.344;
export const DISCOVERY_RADIUS_MILES = 25;
export const FARM_GEOFENCE_METERS = 200;

/** Great-circle distance; matches PostGIS ST_Distance on geography closely enough for UI. */
export function distanceMeters(a: GeoPoint, b: GeoPoint): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h));
}

export function distanceMiles(a: GeoPoint, b: GeoPoint): number {
  return Math.round((distanceMeters(a, b) / METERS_PER_MILE) * 10) / 10;
}

export function withinGeofence(worker: GeoPoint, farm: GeoPoint, meters = FARM_GEOFENCE_METERS) {
  return distanceMeters(worker, farm) <= meters;
}
