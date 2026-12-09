// DEV ONLY: buttons that set a mock device location (see src/lib/dev-location.ts). Renders nothing in release builds.
import { DEMO_AREA, devMockEnabled, setMockLocation, useMockLocation, type MockPoint } from '@/lib/dev-location';
import type { Point } from '@/lib/types';
import { Chip, P, Row } from './ui';
import { View } from 'react-native';

export function DevTeleport({ targets = [], onChange }: { targets?: { label: string; point: Point | null | undefined }[]; onChange?: () => void }) {
  const mock = useMockLocation();
  if (!devMockEnabled) return null;
  const options: MockPoint[] = [DEMO_AREA, ...targets.filter((t) => t.point).map((t) => ({ lat: t.point!.lat, lng: t.point!.lng, label: t.label }))];
  const pick = (p: MockPoint | null) => { setMockLocation(p); onChange?.(); };
  return (
    <View style={{ gap: 6, padding: 8, borderRadius: 10, borderWidth: 1, borderStyle: 'dashed', borderColor: '#b45309' }}>
      <P small muted>🧪 Dev only: pretend I’m at… {mock ? `(now: ${mock.label})` : '(now: real GPS)'}</P>
      <Row wrap gap={6}>
        <Chip label="📡 Real GPS" on={!mock} onPress={() => pick(null)} />
        {options.map((o) => <Chip key={o.label} label={o.label} on={mock?.label === o.label && mock.lat === o.lat} onPress={() => pick(o)} />)}
      </Row>
    </View>
  );
}
