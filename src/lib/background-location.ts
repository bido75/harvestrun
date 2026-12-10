// Background trip tracking for development/production builds. While a driver has an active gig,
// Android runs a foreground service ("Sharing your trip") and iOS keeps location in the background,
// so telemetry keeps reaching /api/v1/telemetry with the screen off. In Expo Go and on web this is
// a no-op and the foreground watcher in the trip screen does the job while the app is open.
import * as Location from 'expo-location';
import * as SecureStore from 'expo-secure-store';
import * as TaskManager from 'expo-task-manager';
import { Platform } from 'react-native';
import { api } from './api';
import { getMockLocation } from './dev-location';

const TASK = 'harvestrun-trip-location';
const ORDER_KEY = 'hr.trip.order';

// Must be defined at module scope, before the app renders (imported from the root layout).
if (Platform.OS !== 'web') {
  TaskManager.defineTask<{ locations: Location.LocationObject[] }>(TASK, async ({ data, error }) => {
    if (error || !data?.locations?.length) return;
    if (getMockLocation()) return; // dev teleport is on: the foreground watcher sends the mock point
    const orderId = await SecureStore.getItemAsync(ORDER_KEY);
    if (!orderId) return;
    const p = data.locations[data.locations.length - 1];
    const { speed, heading } = p.coords;
    await api.post('/api/v1/telemetry', {
      order_id: orderId, lat: p.coords.latitude, lng: p.coords.longitude, accuracy_m: Math.round(p.coords.accuracy ?? 9999),
      speed_mph: speed != null && speed >= 0 ? Math.min(199, Math.round(speed * 2.23694 * 10) / 10) : undefined,
      heading: heading != null && heading >= 0 && heading < 360 ? Math.round(heading * 10) / 10 : undefined,
    }).catch(() => {}); // a dropped ping is fine; the next one follows in seconds
  });
}

/** Start background sharing for this gig. Returns false where it is not supported (Expo Go, web) or not allowed. */
export async function startBackgroundTrip(orderId: string): Promise<boolean> {
  if (Platform.OS === 'web' || !(await TaskManager.isAvailableAsync())) return false;
  const fg = await Location.requestForegroundPermissionsAsync();
  if (fg.status !== 'granted') return false;
  const bg = await Location.requestBackgroundPermissionsAsync().catch(() => null);
  if (bg?.status !== 'granted') return false;
  await SecureStore.setItemAsync(ORDER_KEY, orderId);
  if (await Location.hasStartedLocationUpdatesAsync(TASK).catch(() => false)) return true;
  await Location.startLocationUpdatesAsync(TASK, {
    accuracy: Location.Accuracy.High, timeInterval: 7000, distanceInterval: 10,
    pausesUpdatesAutomatically: false, showsBackgroundLocationIndicator: true,
    foregroundService: { notificationTitle: 'Sharing your trip', notificationBody: 'HarvestRun shares your location until the delivery is done.', killServiceOnDestroy: false },
  });
  return true;
}

/** Stop background sharing (gig delivered, cancelled or released). Safe to call any time. */
export async function stopBackgroundTrip(): Promise<void> {
  if (Platform.OS === 'web') return;
  await SecureStore.deleteItemAsync(ORDER_KEY).catch(() => {});
  if (await Location.hasStartedLocationUpdatesAsync(TASK).catch(() => false)) await Location.stopLocationUpdatesAsync(TASK).catch(() => {});
}
