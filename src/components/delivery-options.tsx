import { Pressable, View } from 'react-native';
import { colors, radius } from '@/constants/theme';
import { DELIVERY_PRICING } from '@/domain/delivery-pricing';
import { MODE_LABEL, money } from '@/lib/format';
import type { DeliveryOption } from '@/lib/types';
import { Badge, H3, P } from './ui';

type Mode = keyof typeof MODE_LABEL;

const D = DELIVERY_PRICING;
const BLURB: Record<Mode, string> = {
  scheduled_batch: `Lower fee (${money(D.BATCH_BASE_CENTS)} + ${money(D.BATCH_PER_MILE_CENTS)}/mi of the shared route). Delivered with neighbors between 4 and 7 PM.`,
  express_delivery: `Dispatched as soon as it is packed. ${money(D.EXPRESS_BASE_CENTS)} + ${money(D.EXPRESS_PER_MILE_CENTS)}/mi.`,
  hybrid_pick_deliver: 'A gig farm hand picks your order fresh, then delivers it. Includes the $6 pick fee + express delivery.',
};

/** Side-by-side fulfillment choices with their delivery fee; on-demand shows a Peak badge only when a multiplier applies. */
export function DeliveryOptions({ modes, options, value, onChange, note }: {
  modes: readonly Mode[]; options: DeliveryOption[] | undefined; value: Mode; onChange: (m: Mode) => void; note?: string | null;
}) {
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
      {modes.map((m) => {
        const o = options?.find((x) => x.mode === m);
        const on = m === value;
        return (
          <Pressable key={m} onPress={() => onChange(m)} accessibilityRole="radio" accessibilityState={{ selected: on }}
            style={{ flexGrow: 1, flexBasis: 200, padding: 12, gap: 4, borderRadius: radius.md, borderWidth: 2,
              borderColor: on ? colors.primary : colors.border, backgroundColor: on ? colors.primarySoft : colors.surface }}>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
              <H3>{MODE_LABEL[m]}</H3>
              <P style={{ fontWeight: '800' }}>{o ? money(o.delivery_fee_cents + (o.pick_fee_cents ?? 0)) : '…'}</P>
            </View>
            {o?.is_peak ? <Badge tone="amber">Peak demand ({o.multiplier.toFixed(2)}x)</Badge> : null}
            <P small muted>{m === 'express_delivery' && note ? note : BLURB[m]}</P>
          </Pressable>
        );
      })}
    </View>
  );
}
