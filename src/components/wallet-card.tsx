import { View } from 'react-native';
import { api } from '@/lib/api';
import { money } from '@/lib/format';
import { openHosted } from '@/lib/hooks';
import type { Wallet } from '@/lib/types';
import { useApi } from '@/lib/use-api';
import { Badge, Button, Card, Divider, H3, MoneyRow, P, Row } from './ui';

const KIND: Record<string, string> = { delivery_fee: 'Delivery', tip: 'Tip', farm_wage: 'Shift wages', farmer_payout: 'Order payout', reversal: 'Refund adjustment' };

/** Pending vs settled earnings from the payout ledger. */
export function WalletCard() {
  const { data: w } = useApi<Wallet>('/api/wallet');
  if (!w) return null;
  return (
    <Card>
      <H3>Earnings</H3>
      <MoneyRow label="Pending" value={money(w.pending)} />
      <MoneyRow label="Paid out" value={money(w.settled)} bold />
      {w.by_kind && (w.by_kind.deliveries || w.by_kind.shifts || w.by_kind.tips) ? (
        <Row wrap gap={6}>
          <Badge tone="gray">🚚 Deliveries {money(w.by_kind.deliveries)}</Badge>
          <Badge tone="gray">🌾 Farm shifts {money(w.by_kind.shifts)}</Badge>
          <Badge>💚 Tips {money(w.by_kind.tips)}</Badge>
        </Row>
      ) : null}
      {!w.payouts_ready && w.provider === 'stripe' ? <P small muted>Finish Stripe payout setup to receive pending money.</P> : null}
      {w.provider === 'stripe' ? <Button small variant="secondary" title="Open Stripe payouts dashboard" onPress={() => api.post<{ url: string | null }>('/api/onboarding/payouts-dashboard').then((r) => openHosted(r.url))} /> : <P small muted>Test-ledger mode: payouts settle instantly on paper.</P>}
      <Divider />
      <View style={{ gap: 4 }}>
        {w.entries.slice(0, 12).map((e) => (
          <Row key={e.id} style={{ justifyContent: 'space-between' }}>
            <View style={{ flex: 1 }}>
              <P small>{KIND[e.kind] ?? e.kind} · {e.farm_name ?? ''}{e.shift_title ? ` · ${e.shift_title}` : ''}</P>
              {e.last_error ? <P small muted>{e.last_error}</P> : null}
            </View>
            <Badge tone={e.status === 'settled' ? 'green' : e.status === 'pending' ? 'amber' : 'red'}>{e.status}</Badge>
            <P small style={{ width: 70, textAlign: 'right' }}>{money(e.amount_cents)}</P>
          </Row>
        ))}
        {w.entries.length === 0 ? <P small muted>No earnings yet.</P> : null}
      </View>
    </Card>
  );
}
