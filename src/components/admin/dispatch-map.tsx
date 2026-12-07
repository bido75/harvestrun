// Schematic operations map (no tile provider needed): farms, online drivers, active assignments and SOS
// alerts plotted on a lat/lng grid.
import { View } from 'react-native';
import Svg, { Circle, Line, Rect, Text as SvgText, Polygon } from 'react-native-svg';
import { Row, Badge, P } from '@/components/ui';
import { colors } from '@/constants/theme';

type Pt = { lat: number; lng: number };
export interface MapData {
  farms: { id: string; name: string; at: Pt }[];
  drivers: { id: string; name: string; at: Pt; stalled: boolean }[];
  links: { from: Pt; to: Pt; warn: boolean }[];
  sos: { id: string; at: Pt }[];
}

const W = 640, H = 360, PAD = 24;

export function DispatchMap({ data }: { data: MapData }) {
  const pts = [...data.farms.map((f) => f.at), ...data.drivers.map((d) => d.at), ...data.sos.map((s) => s.at)];
  if (!pts.length) return <P small muted>Nothing on the map right now.</P>;
  let [minLat, maxLat, minLng, maxLng] = [Math.min(...pts.map((p) => p.lat)), Math.max(...pts.map((p) => p.lat)), Math.min(...pts.map((p) => p.lng)), Math.max(...pts.map((p) => p.lng))];
  const padLat = Math.max((maxLat - minLat) * 0.1, 0.01), padLng = Math.max((maxLng - minLng) * 0.1, 0.01);
  minLat -= padLat; maxLat += padLat; minLng -= padLng; maxLng += padLng;
  const x = (p: Pt) => PAD + ((p.lng - minLng) / (maxLng - minLng)) * (W - 2 * PAD);
  const y = (p: Pt) => PAD + ((maxLat - p.lat) / (maxLat - minLat)) * (H - 2 * PAD);
  return (
    <View style={{ gap: 6 }}>
      <View style={{ width: '100%', maxWidth: 760, alignSelf: 'center', aspectRatio: W / H, backgroundColor: colors.surfaceAlt, borderRadius: 12, overflow: 'hidden' }}>
        <Svg width="100%" height="100%" viewBox={`0 0 ${W} ${H}`} accessibilityLabel="Operations map">
          {[0.25, 0.5, 0.75].map((t) => <Line key={`h${t}`} x1={0} x2={W} y1={H * t} y2={H * t} stroke={colors.border} strokeWidth={1} />)}
          {[0.25, 0.5, 0.75].map((t) => <Line key={`v${t}`} y1={0} y2={H} x1={W * t} x2={W * t} stroke={colors.border} strokeWidth={1} />)}
          {data.links.map((l, i) => <Line key={i} x1={x(l.from)} y1={y(l.from)} x2={x(l.to)} y2={y(l.to)} stroke={l.warn ? colors.danger : colors.cold} strokeWidth={2} strokeDasharray={l.warn ? '6 4' : undefined} />)}
          {data.farms.map((f) => (
            <Rect key={f.id} x={x(f.at) - 6} y={y(f.at) - 6} width={12} height={12} rx={2} fill={colors.primary} />
          ))}
          {data.farms.map((f) => <SvgText key={`t${f.id}`} x={x(f.at) + 9} y={y(f.at) + 4} fontSize={11} fill={colors.text}>{f.name}</SvgText>)}
          {data.drivers.map((d) => <Circle key={d.id} cx={x(d.at)} cy={y(d.at)} r={7} fill={d.stalled ? colors.danger : colors.cold} stroke={colors.white} strokeWidth={2} />)}
          {data.sos.map((s) => {
            const cx = x(s.at), cy = y(s.at);
            return <Polygon key={s.id} points={`${cx},${cy - 11} ${cx - 10},${cy + 8} ${cx + 10},${cy + 8}`} fill={colors.danger} stroke={colors.white} strokeWidth={2} />;
          })}
        </Svg>
      </View>
      <Row wrap><Badge tone="green">■ farm</Badge><Badge tone="cold">● driver</Badge><Badge tone="red">● stalled GPS</Badge><Badge tone="red">▲ SOS</Badge><Badge tone="gray">schematic, not to road scale</Badge></Row>
    </View>
  );
}
