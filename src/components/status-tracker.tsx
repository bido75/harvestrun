import { Text, View } from 'react-native';
import { ORDER_STEPS } from '@/domain/guardrails';
import type { OrderStatus } from '@/domain/types';
import { colors, space } from '@/constants/theme';

const EVENT_STATUS: Record<string, OrderStatus> = { placed: 'pending', preparing: 'preparing', ready_for_pickup: 'ready_for_pickup', in_transit: 'in_transit', delivered: 'delivered' };

/** Vertical timeline driven by the order's event log. */
export function StatusTracker({ status, events }: { status: string; events: { type: string; created_at: string }[] }) {
  if (status === 'cancelled') return <Text style={{ color: colors.danger, fontWeight: '700' }}>Order cancelled</Text>;
  const shown = (['refunded', 'disputed'].includes(status) ? 'delivered' : status === 'substitution_pending' ? 'preparing' : status) as OrderStatus;
  const current = ORDER_STEPS.findIndex((s) => s.status === shown);
  return (
    <View>
      {ORDER_STEPS.map((step, i) => {
        const done = i <= current;
        const at = events.find((e) => EVENT_STATUS[e.type] === step.status)?.created_at;
        return (
          <View key={step.status} style={{ flexDirection: 'row', gap: space.md }}>
            <View style={{ alignItems: 'center', width: 22 }}>
              <View style={{ width: 22, height: 22, borderRadius: 11, backgroundColor: done ? colors.primary : colors.surfaceAlt, borderWidth: i === current ? 3 : 0, borderColor: colors.primarySoft, alignItems: 'center', justifyContent: 'center' }}>
                {done ? <Text style={{ color: colors.white, fontSize: 12, fontWeight: '800' }}>✓</Text> : null}
              </View>
              {i < ORDER_STEPS.length - 1 ? <View style={{ width: 2, flex: 1, minHeight: 22, backgroundColor: i < current ? colors.primary : colors.border }} /> : null}
            </View>
            <View style={{ paddingBottom: space.md, flex: 1 }}>
              <Text style={{ fontWeight: i === current ? '800' : '600', color: done ? colors.text : colors.textMuted, fontSize: 15 }}>{step.label}</Text>
              {at ? <Text style={{ color: colors.textMuted, fontSize: 12 }}>{new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</Text> : null}
            </View>
          </View>
        );
      })}
    </View>
  );
}

const SHORT = ['Confirmed', 'Harvest / Butcher', 'Ready & QR', 'In transit', 'Delivered'];
/** Compact 5-segment progress bar for order lists. */
export function MiniTracker({ status }: { status: string }) {
  if (status === 'cancelled') return null;
  const shown = (['refunded', 'disputed'].includes(status) ? 'delivered' : status === 'substitution_pending' ? 'preparing' : status) as OrderStatus;
  const current = ORDER_STEPS.findIndex((s) => s.status === shown);
  return (
    <View style={{ flexDirection: 'row', gap: 4, marginTop: 4 }}>
      {ORDER_STEPS.map((step, i) => (
        <View key={step.status} style={{ flex: 1, gap: 2 }}>
          <View style={{ height: 5, borderRadius: 3, backgroundColor: i <= current ? colors.primaryDark : colors.border }} />
          <Text numberOfLines={1} style={{ fontSize: 9, color: i <= current ? colors.primaryDark : colors.textMuted, fontWeight: i === current ? '800' : '500' }}>{SHORT[i]}</Text>
        </View>
      ))}
    </View>
  );
}
