import { useState, useSyncExternalStore, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Dimensions,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
  type StyleProp,
  type TextInputProps,
  type TextStyle,
  type ViewStyle,
} from 'react-native';
import { MAX_WIDTH, WIDE_BREAKPOINT, colors, radius, space } from '@/constants/theme';

const subscribeWidth = (cb: () => void) => {
  const sub = Dimensions.addEventListener('change', cb);
  return () => sub.remove();
};

/**
 * Window width. During web hydration React uses the server snapshot (0 = phone layout) so the
 * first client render matches the server HTML, then switches to the real width.
 */
export function useViewportWidth() {
  return useSyncExternalStore(subscribeWidth, () => Dimensions.get('window').width, () => 0);
}

export function useIsWide() {
  return useViewportWidth() >= WIDE_BREAKPOINT;
}

export function Screen({ children }: { children: ReactNode }) {
  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.bg }} contentContainerStyle={styles.screen}>
      <View style={styles.inner}>{children}</View>
    </ScrollView>
  );
}

/** Two columns on tablet/desktop, stacked on phones. */
export function Columns({ left, right, ratio = 1.4, stickyRight }: { left: ReactNode; right: ReactNode; ratio?: number; stickyRight?: boolean }) {
  const wide = useIsWide();
  if (!wide) {
    return (
      <View style={{ gap: space.lg }}>
        {left}
        {right}
      </View>
    );
  }
  return (
    <View style={{ flexDirection: 'row', gap: space.lg, alignItems: 'flex-start' }}>
      <View style={{ flex: ratio, gap: space.lg }}>{left}</View>
      <View style={[{ flex: 1, gap: space.lg }, stickyRight && Platform.OS === 'web' ? ({ position: 'sticky', top: space.lg } as unknown as ViewStyle) : null]}>{right}</View>
    </View>
  );
}

/** Responsive card grid that sizes columns from its own width (works inside side-by-side columns). */
export function Grid({ children, min = 300 }: { children: ReactNode; min?: number }) {
  const [width, setWidth] = useState(0);
  const cols = Math.max(1, Math.min(3, Math.floor((width || min) / min)));
  const items = (Array.isArray(children) ? children.flat() : [children]).filter(Boolean);
  return (
    <View onLayout={(e) => setWidth(e.nativeEvent.layout.width)} style={{ flexDirection: 'row', flexWrap: 'wrap', marginHorizontal: -space.sm }}>
      {items.map((c, i) => (
        <View key={i} style={{ width: `${100 / cols}%`, padding: space.sm }}>
          {c}
        </View>
      ))}
    </View>
  );
}

export function Card({ children, style, tone }: { children: ReactNode; style?: StyleProp<ViewStyle>; tone?: 'alt' | 'cold' | 'warn' }) {
  const bg = tone === 'alt' ? colors.surfaceAlt : tone === 'cold' ? colors.coldSoft : tone === 'warn' ? colors.warningSoft : colors.surface;
  return <View style={[styles.card, { backgroundColor: bg }, style]}>{children}</View>;
}

export function H1({ children }: { children: ReactNode }) {
  return <Text style={styles.h1}>{children}</Text>;
}
export function H2({ children }: { children: ReactNode }) {
  return <Text style={styles.h2}>{children}</Text>;
}
export function H3({ children }: { children: ReactNode }) {
  return <Text style={styles.h3}>{children}</Text>;
}
export function P({ children, muted, small, style }: { children: ReactNode; muted?: boolean; small?: boolean; style?: StyleProp<TextStyle> }) {
  return <Text style={[styles.p, muted && { color: colors.textMuted }, small && { fontSize: 13 }, style]}>{children}</Text>;
}

type BadgeTone = 'green' | 'amber' | 'cold' | 'red' | 'gray';
const BADGE: Record<BadgeTone, [string, string]> = {
  green: [colors.primarySoft, colors.primaryDark],
  amber: [colors.accentSoft, '#7A4A12'],
  cold: [colors.coldSoft, colors.cold],
  red: [colors.dangerSoft, colors.danger],
  gray: [colors.surfaceAlt, colors.textMuted],
};
export function Badge({ children, tone = 'green' }: { children: ReactNode; tone?: BadgeTone }) {
  const [bg, fg] = BADGE[tone];
  return (
    <View style={[styles.badge, { backgroundColor: bg }]}>
      <Text style={[styles.badgeText, { color: fg }]}>{children}</Text>
    </View>
  );
}

export function Row({ children, gap = space.sm, wrap, style }: { children: ReactNode; gap?: number; wrap?: boolean; style?: StyleProp<ViewStyle> }) {
  return <View style={[{ flexDirection: 'row', alignItems: 'center', gap, flexWrap: wrap ? 'wrap' : 'nowrap' }, style]}>{children}</View>;
}

export function Button({
  title,
  onPress,
  variant = 'primary',
  disabled,
  busy,
  small,
}: {
  title: string;
  onPress: () => void;
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost';
  disabled?: boolean;
  busy?: boolean;
  small?: boolean;
}) {
  const bg = { primary: colors.primary, secondary: colors.surface, danger: colors.danger, ghost: 'transparent' }[variant];
  const fg = variant === 'primary' || variant === 'danger' ? colors.white : colors.primaryDark;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      disabled={disabled || busy}
      style={({ pressed }) => [
        styles.button,
        small && styles.buttonSmall,
        { backgroundColor: bg, opacity: disabled ? 0.45 : pressed ? 0.8 : 1 },
        variant === 'secondary' && { borderWidth: 1, borderColor: colors.border },
      ]}>
      {busy ? <ActivityIndicator color={fg} /> : <Text style={[styles.buttonText, { color: fg }, small && { fontSize: 13 }]}>{title}</Text>}
    </Pressable>
  );
}

export function Segmented<T extends string>({ options, value, onChange }: { options: { value: T; label: string }[]; value: T; onChange: (v: T) => void }) {
  return (
    <View style={styles.segmented}>
      {options.map((o) => {
        const on = o.value === value;
        return (
          <Pressable key={o.value} onPress={() => onChange(o.value)} style={[styles.segment, on && styles.segmentOn]} accessibilityRole="tab" accessibilityState={{ selected: on }}>
            <Text style={[styles.segmentText, on && { color: colors.primaryDark }]}>{o.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function Chip({ label, on, onPress }: { label: string; on: boolean; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} style={[styles.chip, on && { backgroundColor: colors.primary, borderColor: colors.primary }]}>
      <Text style={[styles.chipText, on && { color: colors.white }]}>{label}</Text>
    </Pressable>
  );
}

export function ToggleRow({ label, hint, value, onChange, disabled }: { label: string; hint?: string; value: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <View style={styles.toggleRow}>
      <View style={{ flex: 1 }}>
        <Text style={styles.toggleLabel}>{label}</Text>
        {hint ? <P muted small>{hint}</P> : null}
      </View>
      <Switch value={value} onValueChange={onChange} disabled={disabled} trackColor={{ true: colors.primary, false: colors.border }} />
    </View>
  );
}

/** Text input. `cream` marks an editable weight / price the farmer fills in (amber-cream, per the design system). */
export function Field({ label, cream, ...props }: TextInputProps & { label: string; cream?: boolean }) {
  return (
    <View style={{ gap: space.xs, flex: 1, minWidth: 120 }}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <TextInput placeholderTextColor={colors.textMuted} style={[styles.input, cream && { backgroundColor: colors.cream, borderColor: colors.creamBorder, fontWeight: '700' }]} aria-label={label} {...props} />
    </View>
  );
}

/** Bottom drawer on phones, centered dialog on wide screens. */
export function Sheet({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: string; children: ReactNode }) {
  const wide = useIsWide();
  return (
    <Modal visible={open} transparent animationType={wide ? 'fade' : 'slide'} onRequestClose={onClose}>
      <View style={{ flex: 1, backgroundColor: 'rgba(15,23,42,0.45)', justifyContent: wide ? 'center' : 'flex-end', alignItems: 'center', padding: wide ? space.xl : 0 }}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityLabel="Close" />
        <View style={{ backgroundColor: colors.surface, width: '100%', maxWidth: 640, maxHeight: '92%', borderRadius: radius.lg, borderBottomLeftRadius: wide ? radius.lg : 0, borderBottomRightRadius: wide ? radius.lg : 0 }}>
          <Row style={{ justifyContent: 'space-between', padding: space.lg, paddingBottom: space.sm }}>
            <H2>{title}</H2>
            <Pressable onPress={onClose} accessibilityRole="button" accessibilityLabel="Close" hitSlop={10}><Text style={{ fontSize: 20, color: colors.textMuted }}>✕</Text></Pressable>
          </Row>
          <ScrollView contentContainerStyle={{ padding: space.lg, paddingTop: 0, gap: space.md }}>{children}</ScrollView>
        </View>
      </View>
    </Modal>
  );
}

export function MoneyRow({ label, value, bold, muted }: { label: string; value: string; bold?: boolean; muted?: boolean }) {
  return (
    <Row style={{ justifyContent: 'space-between' }}>
      <P muted={muted} style={bold && { fontWeight: '700' }}>{label}</P>
      <P muted={muted} style={[{ fontVariant: ['tabular-nums'] }, bold && { fontWeight: '700' }]}>{value}</P>
    </Row>
  );
}

export function Notice({ children, tone = 'red' }: { children: ReactNode; tone?: 'red' | 'amber' | 'green' }) {
  if (!children) return null;
  const [bg, fg] = tone === 'red' ? [colors.dangerSoft, colors.danger] : tone === 'amber' ? [colors.warningSoft, colors.warning] : [colors.primarySoft, colors.primaryDark];
  return (
    <View style={[styles.notice, { backgroundColor: bg }]}>
      <Text style={{ color: fg, fontSize: 14 }}>{children}</Text>
    </View>
  );
}

export function Loading() {
  return (
    <View style={{ padding: space.xxl, alignItems: 'center' }}>
      <ActivityIndicator color={colors.primary} />
    </View>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return (
    <View style={styles.empty}>
      <P muted>{children}</P>
    </View>
  );
}

export function Divider() {
  return <View style={{ height: 1, backgroundColor: colors.border, marginVertical: space.sm }} />;
}

const styles = StyleSheet.create({
  screen: { padding: space.lg, paddingBottom: 64, alignItems: 'center' },
  inner: { width: '100%', maxWidth: MAX_WIDTH, gap: space.lg },
  card: { borderRadius: radius.lg, padding: space.lg, borderWidth: 1, borderColor: colors.border, gap: space.sm },
  h1: { fontSize: 26, fontWeight: '800', color: colors.text, letterSpacing: -0.4 },
  h2: { fontSize: 19, fontWeight: '700', color: colors.text },
  h3: { fontSize: 16, fontWeight: '700', color: colors.text },
  p: { fontSize: 15, color: colors.text, lineHeight: 21 },
  badge: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: radius.pill, alignSelf: 'flex-start' },
  badgeText: { fontSize: 12, fontWeight: '700' },
  button: { minHeight: 44, paddingHorizontal: space.lg, borderRadius: radius.md, alignItems: 'center', justifyContent: 'center' },
  buttonSmall: { minHeight: 34, paddingHorizontal: space.md },
  buttonText: { fontSize: 15, fontWeight: '700' },
  segmented: { flexDirection: 'row', backgroundColor: colors.surfaceAlt, borderRadius: radius.md, padding: 4, gap: 4, flexWrap: 'wrap' },
  segment: { flexGrow: 1, paddingVertical: 8, paddingHorizontal: 12, borderRadius: radius.sm, alignItems: 'center' },
  segmentOn: { backgroundColor: colors.surface, shadowColor: '#000', shadowOpacity: 0.08, shadowRadius: 4, shadowOffset: { width: 0, height: 1 } },
  segmentText: { fontSize: 14, fontWeight: '600', color: colors.textMuted },
  chip: { paddingHorizontal: 14, paddingVertical: 7, borderRadius: radius.pill, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface },
  chipText: { fontSize: 14, fontWeight: '600', color: colors.text },
  toggleRow: { flexDirection: 'row', alignItems: 'center', gap: space.md, paddingVertical: space.sm },
  toggleLabel: { fontSize: 15, fontWeight: '600', color: colors.text },
  fieldLabel: { fontSize: 13, fontWeight: '600', color: colors.textMuted },
  input: { borderWidth: 1, borderColor: colors.border, borderRadius: radius.sm, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15, color: colors.text, backgroundColor: colors.surface },
  notice: { padding: space.md, borderRadius: radius.md },
  empty: { padding: space.xl, alignItems: 'center', borderRadius: radius.lg, borderWidth: 1, borderStyle: 'dashed', borderColor: colors.border },
});
