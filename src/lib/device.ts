// Device capabilities: GPS fixes (with accuracy) and camera/library photos.
import * as ImagePicker from 'expo-image-picker';
import * as Location from 'expo-location';
import { Linking, Platform } from 'react-native';
import { getMockLocation, subscribeMockLocation } from './dev-location';

export interface Fix { lat: number; lng: number; accuracy_m: number }

export async function currentFix(): Promise<Fix> {
  const mock = getMockLocation(); // dev builds only
  if (mock) return { lat: mock.lat, lng: mock.lng, accuracy_m: 5 };
  const perm = await Location.requestForegroundPermissionsAsync();
  if (perm.status !== 'granted') throw new Error('Location permission is needed for this step');
  const p = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
  return { lat: p.coords.latitude, lng: p.coords.longitude, accuracy_m: Math.round(p.coords.accuracy ?? 9999) };
}

export interface TelemetryFix extends Fix { speed_mph?: number; heading?: number }

/**
 * Watch position while on a trip (every ~7 s, spec: 5-10 s); returns an unsubscribe function.
 * Foreground only: tracking with the screen off needs a development build with background location.
 */
export async function watchFix(onFix: (f: TelemetryFix) => void): Promise<() => void> {
  if (__DEV__) return watchFixDev(onFix);
  return watchFixReal(onFix);
}

/** Dev builds: while a mock location is set it is sent every 7 s at driving speed and real fixes are dropped. */
async function watchFixDev(onFix: (f: TelemetryFix) => void): Promise<() => void> {
  const sendMock = () => {
    const m = getMockLocation();
    if (m) onFix({ lat: m.lat, lng: m.lng, accuracy_m: 5, speed_mph: 25 });
  };
  sendMock();
  const timer = setInterval(sendMock, 7000);
  const unsub = subscribeMockLocation(sendMock);
  const stopReal = await watchFixReal((f) => { if (!getMockLocation()) onFix(f); }).catch((e) => {
    if (!getMockLocation()) { clearInterval(timer); unsub(); throw e; }
    return () => {};
  });
  return () => { clearInterval(timer); unsub(); stopReal(); };
}

async function watchFixReal(onFix: (f: TelemetryFix) => void): Promise<() => void> {
  const perm = await Location.requestForegroundPermissionsAsync();
  if (perm.status !== 'granted') throw new Error('Location permission is needed to share your trip');
  const sub = await Location.watchPositionAsync({ accuracy: Location.Accuracy.High, timeInterval: 7000, distanceInterval: 10 }, (p) => {
    const { speed, heading } = p.coords;
    onFix({
      lat: p.coords.latitude, lng: p.coords.longitude, accuracy_m: Math.round(p.coords.accuracy ?? 9999),
      // m/s → mph; platforms report -1/null when unknown.
      speed_mph: speed != null && speed >= 0 ? Math.min(199, Math.round(speed * 2.23694 * 10) / 10) : undefined,
      heading: heading != null && heading >= 0 && heading < 360 ? Math.round(heading * 10) / 10 : undefined,
    });
  });
  return () => sub.remove();
}

/** Live selfie with the front camera. Web falls back to a file picker (fine for testing, not a liveness check). */
export async function takeSelfie(): Promise<string | null> {
  if (Platform.OS !== 'web') {
    const perm = await ImagePicker.requestCameraPermissionsAsync();
    if (perm.status !== 'granted') throw new Error('Camera permission is needed for the selfie check');
    const r = await ImagePicker.launchCameraAsync({ quality: 0.6, mediaTypes: ['images'], cameraType: ImagePicker.CameraType.front });
    return r.canceled ? null : r.assets[0].uri;
  }
  const r = await ImagePicker.launchImageLibraryAsync({ quality: 0.6, mediaTypes: ['images'] });
  return r.canceled ? null : r.assets[0].uri;
}

/** Take a photo (camera on phones; file picker on web). Returns a local URI or null if cancelled. */
export async function takePhoto(): Promise<string | null> {
  if (Platform.OS !== 'web') {
    const perm = await ImagePicker.requestCameraPermissionsAsync();
    if (perm.status === 'granted') {
      const r = await ImagePicker.launchCameraAsync({ quality: 0.6, mediaTypes: ['images'] });
      return r.canceled ? null : r.assets[0].uri;
    }
  }
  const r = await ImagePicker.launchImageLibraryAsync({ quality: 0.6, mediaTypes: ['images'] });
  return r.canceled ? null : r.assets[0].uri;
}

export async function pickDocument(): Promise<{ uri: string; mime: string } | null> {
  const r = await ImagePicker.launchImageLibraryAsync({ quality: 0.8, mediaTypes: ['images'] });
  return r.canceled ? null : { uri: r.assets[0].uri, mime: r.assets[0].mimeType ?? 'image/jpeg' };
}

/** Turn-by-turn in the phone's maps app (Apple Maps / Google Maps), or Google Maps on web. */
export function openNavigation(to: { lat: number; lng: number }, label: string) {
  const q = `${to.lat},${to.lng}`;
  const web = `https://www.google.com/maps/dir/?api=1&destination=${q}`;
  const url = Platform.select({
    ios: `http://maps.apple.com/?daddr=${q}&q=${encodeURIComponent(label)}`,
    android: `google.navigation:q=${q}`,
    default: web,
  });
  // openURL rejects when no app handles the link (an Android phone without Google Maps): use the browser.
  void Linking.openURL(url!).catch(() => Linking.openURL(web).catch(() => undefined));
}

/**
 * Profile portrait, cropped square. A cleared gig worker's portrait is their pass photo, so it must be a
 * live front-camera selfie (reviewed before it replaces the old one); everyone else may pick from the library.
 */
export async function pickPortrait(liveSelfie: boolean): Promise<string | null> {
  if (Platform.OS !== 'web' && liveSelfie) {
    const perm = await ImagePicker.requestCameraPermissionsAsync();
    if (perm.status !== 'granted') throw new Error('Camera permission is needed for a live selfie');
    const r = await ImagePicker.launchCameraAsync({ quality: 0.7, mediaTypes: ['images'], cameraType: ImagePicker.CameraType.front, allowsEditing: true, aspect: [1, 1] });
    return r.canceled ? null : r.assets[0].uri;
  }
  const r = await ImagePicker.launchImageLibraryAsync({ quality: 0.7, mediaTypes: ['images'], allowsEditing: true, aspect: [1, 1] });
  return r.canceled ? null : r.assets[0].uri;
}

/** Asks for foreground location permission (gig check-ins, geofenced clock-ins, SOS). Returns whether it was granted. */
export async function locationPermission(): Promise<boolean> {
  const perm = await Location.requestForegroundPermissionsAsync();
  return perm.status === 'granted';
}
