// Street address input with suggestions while typing and a "use my current location" button that fills
// the address in. Both go through the server (Mapbox geocoding), so the token never reaches the device.
import * as Location from 'expo-location';
import { useEffect, useRef, useState } from 'react';
import { Platform, Pressable, Text, View } from 'react-native';
import { Button, Field, P } from '@/components/ui';
import { colors, radius, space } from '@/constants/theme';
import { api } from '@/lib/api';
import { currentFix } from '@/lib/device';

export interface Pin { lat: number; lng: number }
interface Suggestion { label: string; lat: number; lng: number }

const DEBOUNCE_MS = 300;

/** The address at a GPS fix: the server first, then the phone's own geocoder (not available on web). */
async function addressAt(pin: Pin): Promise<string | null> {
  const r = await api.get<{ place: Suggestion | null }>(`/api/v1/geo/reverse?lat=${pin.lat}&lng=${pin.lng}`).catch(() => null);
  if (r?.place?.label) return r.place.label;
  if (Platform.OS === 'web') return null;
  const [a] = await Location.reverseGeocodeAsync({ latitude: pin.lat, longitude: pin.lng }).catch(() => []);
  if (!a) return null;
  const street = [a.streetNumber, a.street].filter(Boolean).join(' ');
  return [street || a.name, a.city, [a.region, a.postalCode].filter(Boolean).join(' ')].filter(Boolean).join(', ') || null;
}

export function AddressField({ label = 'Street address', value, onChangeText, pin, onPin, locationLabel = '📍 Use my current location' }: {
  label?: string;
  value: string;
  onChangeText: (v: string) => void;
  pin: Pin | null;
  onPin: (p: Pin | null) => void;
  locationLabel?: string;
}) {
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [configured, setConfigured] = useState(true);
  const [locating, setLocating] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  // Only text the person typed asks for suggestions; a picked or located address does not.
  const typed = useRef(false);

  useEffect(() => {
    if (!typed.current) return;
    const q = value.trim();
    if (q.length < 3) return;
    let cancelled = false;
    const t = setTimeout(async () => {
      const near = pin ? `&lat=${pin.lat}&lng=${pin.lng}` : '';
      const r = await api.get<{ configured: boolean; suggestions: Suggestion[] }>(`/api/v1/geo/suggest?q=${encodeURIComponent(q)}${near}`).catch(() => null);
      if (cancelled || !r) return;
      setConfigured(r.configured);
      setSuggestions(r.suggestions);
    }, DEBOUNCE_MS);
    return () => { cancelled = true; clearTimeout(t); };
  }, [value, pin]);

  const pick = (s: Suggestion) => {
    typed.current = false;
    setSuggestions([]);
    setNote(null);
    onChangeText(s.label);
    onPin({ lat: s.lat, lng: s.lng });
  };

  const locate = async () => {
    setLocating(true); setNote(null);
    try {
      if (Platform.OS === 'web' && typeof window !== 'undefined' && !window.isSecureContext) {
        throw new Error('Your browser only shares location on https or localhost. Open the app at http://localhost:8081 on this computer, or type the address.');
      }
      const fix = await currentFix();
      const here = { lat: fix.lat, lng: fix.lng };
      onPin(here);
      const found = await addressAt(here);
      typed.current = false;
      setSuggestions([]);
      if (found) onChangeText(found);
      else setNote('Pin set from your location. We could not look up the street address here, so type it in.');
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setLocating(false);
    }
  };

  return (
    <View style={{ gap: space.xs }}>
      <Field label={label} value={value} autoComplete="street-address"
        onChangeText={(v) => {
          typed.current = true;
          if (v.trim().length < 3) setSuggestions([]);
          // A pin belongs to the address it came with: once the text is edited, the server geocodes the new text on save.
          if (pin) onPin(null);
          onChangeText(v);
        }} />
      {suggestions.length ? (
        <View accessibilityRole="list" style={{ borderWidth: 1, borderColor: colors.border, borderRadius: radius.md, backgroundColor: colors.surface, overflow: 'hidden' }}>
          {suggestions.map((s, i) => (
            <Pressable key={`${s.label}-${i}`} onPress={() => pick(s)} accessibilityRole="button" accessibilityLabel={`Use ${s.label}`}
              style={({ pressed }) => ({ paddingHorizontal: space.md, paddingVertical: space.sm, backgroundColor: pressed ? colors.surfaceAlt : colors.surface, borderTopWidth: i ? 1 : 0, borderTopColor: colors.border })}>
              <Text style={{ color: colors.text }}>📍 {s.label}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      {!configured && __DEV__ ? <P small muted>Address suggestions are off: set MAPBOX_ACCESS_TOKEN in .env and restart the server.</P> : null}
      <View style={{ flexDirection: 'row' }}>
        <Button small variant="secondary" title={pin ? '📍 Location set (tap to refresh)' : locationLabel} busy={locating} onPress={locate} />
      </View>
      {note ? <P small muted>{note}</P> : null}
    </View>
  );
}
