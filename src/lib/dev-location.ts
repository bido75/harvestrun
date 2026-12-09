// DEV ONLY: "teleport" the device to a fixed point so a whole delivery or farm shift can be tested
// from a desk. Every reader checks __DEV__, so release builds (and `expo export`) always use real GPS.
import { useSyncExternalStore } from 'react';

export interface MockPoint { lat: number; lng: number; label: string }

/** Near the seeded demo farms in Cecil County, MD (see supabase/seed.sql). */
export const DEMO_AREA: MockPoint = { lat: 39.65, lng: -75.83, label: 'Demo area (Elkton, MD)' };

let current: MockPoint | null = null;
const listeners = new Set<() => void>();

export const devMockEnabled = __DEV__;

export function getMockLocation(): MockPoint | null {
  return devMockEnabled ? current : null;
}

export function setMockLocation(p: MockPoint | null) {
  if (!devMockEnabled) return;
  current = p;
  listeners.forEach((l) => l());
}

export function subscribeMockLocation(l: () => void) {
  listeners.add(l);
  return () => { listeners.delete(l); };
}

export function useMockLocation(): MockPoint | null {
  return useSyncExternalStore(subscribeMockLocation, getMockLocation, getMockLocation);
}
