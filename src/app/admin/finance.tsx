import { useState } from 'react';
import { View } from 'react-native';
import { Feedback, ReasonPicker, Stat, pretty, useAdminAction, useAdminMe } from '@/components/admin/shell';
import { Badge, Button, Card, Chip, Field, H3, Loading, MoneyRow, P, Row } from '@/components/ui';
import { api } from '@/lib/api';
import { ago, money } from '@/lib/format';
import { useApi } from '@/lib/use-api';

type Totals = Record<'order_gmv_cents' | 'labor_gmv_cents' | 'refunds_cents' | 'platform_revenue_cents' | 'commission_cents' | 'stripe_fees_cents' | 'insurance_reserve_cents'
  | 'sales_tax_liability_cents' | 'platform_net_cents' | 'payouts_pending_cents' | 'payouts_held_cents' | 'payouts_settled_cents' | 'payouts_failing', number>;
type Finance = {
  days: number; totals: Totals; w9_threshold_cents: number;
  ledger: { id: string; kind: string; amount_cents: number; status: string; provider: string; full_name: string | null; order_number: number | null; hold_reason: string | null; last_error: string | null; created_at: string }[];
  farms: { id: string; name: string; commission_rate: number; w9_status: string; gmv_cents: number }[];
  w9: { id: string; full_name: string; email: string; w9_status: string; roles: string[]; stripe_payouts_enabled: boolean; ytd_payout_cents: number; needs_w9: boolean }[];
};

export default function AdminFinance() {
  const [days, setDays] = useState(30);
  const { data } = useApi<Finance>(`/api/admin/finance?days=${days}`);
  const { perms } = useAdminMe();
  const [ledgerFilter, setLedgerFilter] = useState<'all' | 'pending' | 'held' | 'failing'>('all');
  if (!data) return <Loading />;
  const t = data.totals;
  const n = (k: keyof Totals) => Number(t[k] ?? 0);
  const ledger = data.ledger.filter((l) => ledgerFilter === 'all' || (ledgerFilter === 'failing' ? !!l.last_error : l.status === ledgerFilter));
  return (
    <View style={{ gap: 12 }}>
      <Row>{[7, 30, 90, 365].map((d) => <Chip key={d} label={`${d} days`} on={days === d} onPress={() => setDays(d)} />)}</Row>
      <Row wrap>
        <Stat label="GMV (orders + labor)" value={money(n('order_gmv_cents') + n('labor_gmv_cents'))} />
        <Stat label="Platform commissions & fees" value={money(n('platform_revenue_cents'))} />
        <Stat label="Stripe processing fees" value={money(n('stripe_fees_cents'))} />
        <Stat label="Platform net" value={money(n('platform_net_cents'))} />
        <Stat label="Refunds" value={money(n('refunds_cents'))} />
      </Row>
      <Row wrap>
        <Stat label="Payouts settled" value={money(n('payouts_settled_cents'))} />
        <Stat label="Payouts pending" value={money(n('payouts_pending_cents'))} />
        <Stat label="Payouts on hold" value={money(n('payouts_held_cents'))} tone={n('payouts_held_cents') ? 'warn' : undefined} />
        <Stat label="Failing transfers" value={n('payouts_failing')} tone={n('payouts_failing') ? 'warn' : undefined} />
        <Stat label="Sales tax collected (liability)" value={money(n('sales_tax_liability_cents'))} tone="cold" />
      </Row>
      <Card>
        <MoneyRow label="Order GMV" value={money(n('order_gmv_cents'))} />
        <MoneyRow label="Labor GMV (shift billing)" value={money(n('labor_gmv_cents'))} />
        <MoneyRow label="Commission on food" value={money(n('commission_cents'))} />
        <MoneyRow label="Insurance reserve" value={`−${money(n('insurance_reserve_cents'))}`} muted />
      </Card>
      <Card>
        <Row style={{ justifyContent: 'space-between' }} wrap><H3>Ledger</H3><Row wrap>{(['all', 'pending', 'held', 'failing'] as const).map((f) => <Chip key={f} label={f} on={ledgerFilter === f} onPress={() => setLedgerFilter(f)} />)}</Row></Row>
        {ledger.slice(0, 150).map((l) => (
          <MoneyRow key={l.id} label={`${ago(l.created_at)} · ${l.full_name ?? 'Platform'} · ${pretty(l.kind)}${l.order_number ? ` · #${l.order_number}` : ''} · ${l.status}${l.hold_reason ? ` (${pretty(l.hold_reason)})` : ''}${l.last_error ? ` ⚠ ${l.last_error}` : ''}`}
            value={money(l.amount_cents)} muted={l.status === 'settled'} />
        ))}
      </Card>
      <Card>
        <H3>Per-farm commission</H3>
        <P small muted>Overrides apply to new orders. {perms.has('finance.commission') ? 'Changes need a reason and a fresh step-up.' : 'Only super admins can change rates.'}</P>
        {data.farms.map((f) => <CommissionRow key={f.id} f={f} canEdit={perms.has('finance.commission')} />)}
      </Card>
      <Card>
        <H3>W-9 & 1099 readiness</H3>
        <P small muted>Payees at or above {money(data.w9_threshold_cents)} this year need a W-9 on file (1099-NEC threshold for 2026 payments). Full TINs stay in Stripe Connect.</P>
        {data.w9.map((u) => (
          <Row key={u.id} style={{ justifyContent: 'space-between' }} wrap>
            <P small>{u.full_name} · {u.roles.map(pretty).join(', ')} · YTD {money(Number(u.ytd_payout_cents))}{u.stripe_payouts_enabled ? '' : ' · Stripe payouts not set up'}</P>
            <Row><Badge tone={u.w9_status === 'verified' ? 'green' : u.needs_w9 ? 'red' : u.w9_status === 'submitted' ? 'amber' : 'gray'}>{pretty(u.w9_status)}{u.needs_w9 ? ' · required' : ''}</Badge>
              {perms.has('finance.commission') && u.w9_status === 'submitted' ? <W9Verify userId={u.id} /> : null}</Row>
          </Row>
        ))}
      </Card>
    </View>
  );
}

function CommissionRow({ f, canEdit }: { f: Finance['farms'][number]; canEdit: boolean }) {
  const { run, busy, error, notice } = useAdminAction();
  const [rate, setRate] = useState('');
  const [reason, setReason] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  return (
    <View style={{ gap: 6, paddingVertical: 4 }}>
      <Row style={{ justifyContent: 'space-between' }} wrap>
        <P small>{f.name} · GMV {money(Number(f.gmv_cents))} · W-9 {pretty(f.w9_status)}</P>
        <Row><Badge tone="gray">{(f.commission_rate * 100).toFixed(1)}%</Badge>{canEdit ? <Button small variant="ghost" title={open ? 'Close' : 'Override'} onPress={() => setOpen(!open)} /> : null}</Row>
      </Row>
      {open ? (
        <>
          <ReasonPicker group="commission" value={reason} onChange={setReason} />
          <Row><Field label="New rate %" value={rate} onChangeText={setRate} keyboardType="decimal-pad" placeholder="8.5" />
            <Button small title="Save" disabled={!reason || !(Number(rate) >= 0 && Number(rate) <= 50 && rate !== '')} busy={busy === 'c'}
              onPress={() => run('c', () => api.post('/api/admin/commission', { farm_id: f.id, rate: Number(rate) / 100, reason_code: reason }), 'Commission updated')} /></Row>
        </>
      ) : null}
      <Feedback error={error} notice={notice} />
    </View>
  );
}

function W9Verify({ userId }: { userId: string }) {
  const { run, busy } = useAdminAction();
  return <Button small variant="ghost" title="Mark verified" busy={busy === 'w'} onPress={() => run('w', () => api.post('/api/admin/w9-status', { user_id: userId, verified: true }))} />;
}
