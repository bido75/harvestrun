import { useState } from 'react';
import { Linking, Pressable, View } from 'react-native';
import { AuditHistory, type AuditRow } from '@/components/admin/audit-history';
import { DocViewer, Feedback, ReasonPicker, pretty, useAdminAction, useAdminMe } from '@/components/admin/shell';
import { Badge, Button, Card, Chip, Columns, Divider, Empty, Field, Grid, H2, H3, Loading, MoneyRow, Notice, P, Row } from '@/components/ui';
import { colors } from '@/constants/theme';
import { api, newIdempotencyKey } from '@/lib/api';
import { ago, money } from '@/lib/format';
import { useApi } from '@/lib/use-api';

type Row_ = { id: string; category: string; status: string; description: string; requested_refund_cents: number | null; created_at: string; reporter_name: string; order_number: number | null;
  farm_name: string | null; captured_amount_cents: number | null; refunded_amount_cents: number | null; payouts_held: boolean };
type Detail = {
  dispute: { id: string; category: string; status: string; description: string; requested_refund_cents: number | null; reporter_name: string; reporter_email: string; resolution_note: string | null; created_at: string };
  order: null | { id: string; order_number: number; status: string; mode: string; requires_cold_chain: boolean; pickup_temperature_f: number | null; captured_amount_cents: number | null; refunded_amount_cents: number;
    farm_name: string; driver_id: string | null; driver_name: string | null; customer_name: string; driver_strikes: number | null; picked_up_at: string | null; delivered_at: string | null };
  items: { id: string; name: string; category: string; quantity: number; is_variable_weight: boolean; estimated_weight_lbs: number | null; final_weight_lbs: number | null; final_line_total_cents: number; substitution_status: string }[];
  ai: { id: string; feature: string; source: string; model: string; output: { verdict?: string; result?: { confidence?: number; warnings?: string[]; detected_items?: string[]; summary?: string } } | null; created_at: string }[];
  chat: { id: string; body: string | null; created_at: string; sender_name: string }[];
  ledger: { id: string; kind: string; amount_cents: number; status: string; full_name: string | null; hold_reason: string | null }[];
  refunds: { amount_cents: number; reason: string; status: string; created_at: string }[];
  photos: { label: string; upload_id: string }[];
  history: AuditRow[];
};

export default function AdminDisputes() {
  const [status, setStatus] = useState<'open' | 'closed' | 'all'>('open');
  const [selected, setSelected] = useState<string | null>(null);
  const { data } = useApi<Row_[]>(`/api/admin/disputes?status=${status}`);
  return (
    <View style={{ gap: 12 }}>
      <Row>{(['open', 'closed', 'all'] as const).map((s) => <Chip key={s} label={pretty(s)} on={status === s} onPress={() => { setStatus(s); setSelected(null); }} />)}</Row>
      <Columns ratio={0.7}
        left={!data ? <Loading /> : data.length === 0 ? <Empty>No disputes here.</Empty> : (
          <View style={{ gap: 8 }}>
            {data.map((d) => (
              <Pressable key={d.id} onPress={() => setSelected(d.id)}>
                <Card tone={selected === d.id ? 'alt' : d.category === 'warm_item' ? 'cold' : undefined}>
                  <Row style={{ justifyContent: 'space-between' }}><H3>{pretty(d.category)}</H3><Badge tone={['open', 'investigating'].includes(d.status) ? 'amber' : 'gray'}>{pretty(d.status)}</Badge></Row>
                  <P small muted>{d.reporter_name}{d.order_number ? ` · #${d.order_number}` : ''}{d.farm_name ? ` · ${d.farm_name}` : ''} · {ago(d.created_at)}</P>
                  <Row wrap>{d.requested_refund_cents ? <Badge tone="amber">asks {money(d.requested_refund_cents)}</Badge> : null}{d.payouts_held ? <Badge tone="red">payouts held</Badge> : null}</Row>
                </Card>
              </Pressable>
            ))}
          </View>
        )}
        right={selected ? <Workbench id={selected} /> : <Empty>Pick a dispute to open the evidence.</Empty>}
      />
    </View>
  );
}

function Workbench({ id }: { id: string }) {
  const { data } = useApi<Detail>(`/api/admin/dispute?id=${id}`);
  const { perms } = useAdminMe();
  const { run, busy, error, notice } = useAdminAction();
  const [amount, setAmount] = useState('');
  const [refundReason, setRefundReason] = useState<string | null>(null);
  const [holdReason, setHoldReason] = useState<string | null>(null);
  const [strikeReason, setStrikeReason] = useState<string | null>(null);
  const [note, setNote] = useState('');
  if (!data) return <Loading />;
  const { dispute: d, order: o } = data;
  const refundable = o ? (o.captured_amount_cents ?? 0) - (o.refunded_amount_cents ?? 0) : 0;
  const open = ['open', 'investigating'].includes(d.status);
  const held = data.ledger.some((l) => l.status === 'held');
  const holdable = data.ledger.some((l) => l.status === 'pending' && l.full_name);
  const temp = o?.pickup_temperature_f;
  return (
    <View style={{ gap: 12 }}>
      <Card>
        <Row style={{ justifyContent: 'space-between' }} wrap><H2>{pretty(d.category)}{o ? ` · order #${o.order_number}` : ''}</H2><Badge tone={open ? 'amber' : 'gray'}>{pretty(d.status)}</Badge></Row>
        <P small muted>{d.reporter_name} ({d.reporter_email}) · {ago(d.created_at)}</P>
        <P>{d.description}</P>
        {d.resolution_note ? <P small muted>Resolution: {d.resolution_note}</P> : null}
        {o ? (
          <>
            <P small>{o.farm_name} → {o.customer_name} · {o.driver_name ? `driver ${o.driver_name} (${o.driver_strikes ?? 0} strikes)` : 'no driver'} · {pretty(o.status)}</P>
            <MoneyRow label="Captured / refunded" value={`${money(o.captured_amount_cents ?? 0)} / ${money(o.refunded_amount_cents ?? 0)}`} />
            {d.requested_refund_cents ? <MoneyRow label="Customer asks" value={money(d.requested_refund_cents)} /> : null}
            {o.requires_cold_chain ? (
              <Notice tone={temp == null ? 'amber' : temp <= 40 ? 'green' : 'red'}>Pickup cooler temperature: {temp == null ? 'not recorded' : `${temp}°F`} (limit 40°F)</Notice>
            ) : null}
          </>
        ) : null}
        <Feedback error={error} notice={notice} />
      </Card>
      {data.items.length ? (
        <Card>
          <H3>Order items & final weights</H3>
          {data.items.map((i) => (
            <MoneyRow key={i.id} label={`${i.quantity}× ${i.name}${i.is_variable_weight ? ` · est ${i.estimated_weight_lbs ?? '–'} lb → final ${i.final_weight_lbs ?? '–'} lb` : ''}${i.substitution_status !== 'none' ? ` · ${pretty(i.substitution_status)}` : ''}`} value={money(i.final_line_total_cents)} />
          ))}
        </Card>
      ) : null}
      {data.ai.length ? (
        <Card>
          <H3>Gemma vision inspections</H3>
          {data.ai.map((a) => (
            <View key={a.id} style={{ gap: 2 }}>
              <P small><P small style={{ fontWeight: '700' }}>{pretty(a.feature)}</P> · {a.model} ({a.source}) · {ago(a.created_at)}</P>
              <P small muted>verdict {pretty(a.output?.verdict) || '–'}{a.output?.result?.confidence != null ? ` · confidence ${a.output.result.confidence.toFixed(2)}` : ''}{a.output?.result?.detected_items?.length ? ` · saw ${a.output.result.detected_items.join(', ')}` : ''}</P>
              {(a.output?.result?.warnings ?? []).map((w, k) => <P key={k} small muted>• {w}</P>)}
            </View>
          ))}
        </Card>
      ) : null}
      {data.photos.length ? <Grid min={220}>{data.photos.map((p) => <Card key={p.upload_id}><P small style={{ fontWeight: '700' }}>{p.label}</P><DocViewer uploadId={p.upload_id} height={200} label={p.label} /></Card>)}</Grid> : null}
      <Card>
        <H3>Masked chat (read only)</H3>
        {data.chat.length === 0 ? <P small muted>No messages.</P> : data.chat.map((m) => <P key={m.id} small><P small style={{ fontWeight: '700' }}>{m.sender_name}</P> · {new Date(m.created_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}: {m.body ?? '[photo]'}</P>)}
      </Card>
      <Card>
        <H3>Payouts on this job</H3>
        {data.ledger.filter((l) => l.full_name).map((l) => <MoneyRow key={l.id} label={`${l.full_name} · ${pretty(l.kind)} · ${l.status}${l.hold_reason ? ` (${pretty(l.hold_reason)})` : ''}`} value={money(l.amount_cents)} />)}
        {data.refunds.map((r, k) => <MoneyRow key={k} muted label={`Refund · ${r.reason} · ${r.status}`} value={`−${money(r.amount_cents)}`} />)}
      </Card>
      <Card>
        <H3>Resolution</H3>
        {o && refundable > 0 && perms.has('refunds.issue') ? (
          <>
            <ReasonPicker group="refund" value={refundReason} onChange={setRefundReason} label="Refund reason" />
            <Row wrap>
              <Field label={`Partial refund $ (max ${(refundable / 100).toFixed(2)})`} value={amount} onChangeText={setAmount} keyboardType="decimal-pad" />
              <Button small title="Partial refund" disabled={!refundReason || !(Number(amount) > 0)} busy={busy === 'pr'}
                onPress={() => run('pr', () => api.post('/api/admin/dispute-refund', { dispute_id: id, amount_cents: Math.round(Number(amount) * 100), reason_code: refundReason, note: note || null }, newIdempotencyKey()), 'Refund issued')} />
              <Button small variant="secondary" title={`Full refund ${money(refundable)}`} disabled={!refundReason} busy={busy === 'fr'}
                onPress={() => run('fr', () => api.post('/api/admin/dispute-refund', { dispute_id: id, amount_cents: refundable, reason_code: refundReason, note: note || null }, newIdempotencyKey()), 'Full refund issued')} />
            </Row>
            <Divider />
          </>
        ) : null}
        {perms.has('payouts.hold') && (holdable || held) ? (
          <>
            <ReasonPicker group="payout_hold" value={holdReason} onChange={setHoldReason} label="Payout hold reason" />
            <Row wrap>
              {holdable ? <Button small variant="danger" title="Hold farmer/worker transfers" disabled={!holdReason} busy={busy === 'hold'} onPress={() => run('hold', () => api.post('/api/admin/payout-hold', { order_id: o?.id, hold: true, reason_code: holdReason, note: note || null }), 'Transfers held')} /> : null}
              {held ? <Button small variant="secondary" title="Release held transfers" disabled={!holdReason} busy={busy === 'rel'} onPress={() => run('rel', () => api.post('/api/admin/payout-hold', { order_id: o?.id, hold: false, reason_code: holdReason, note: note || null }), 'Transfers released')} /> : null}
            </Row>
            <Divider />
          </>
        ) : null}
        {o?.driver_id && perms.has('strikes.manage') ? (
          <>
            <ReasonPicker group="strike" value={strikeReason} onChange={setStrikeReason} label="Reliability strike" />
            <Button small variant="secondary" title={`Add strike to ${o.driver_name}`} disabled={!strikeReason} busy={busy === 'st'} onPress={() => run('st', () => api.post('/api/admin/strike', { worker_id: o.driver_id, delta: 1, reason_code: strikeReason, dispute_id: id, note: note || null }), 'Strike recorded')} />
            <Divider />
          </>
        ) : null}
        <Field label="Resolution note (sent to the customer)" value={note} onChangeText={setNote} multiline />
        <Row wrap>
          {open && perms.has('disputes.resolve') ? (
            <>
              <Button small title="Close: refunded" disabled={note.length < 3 || !(o?.refunded_amount_cents)} busy={busy === 'cr'} onPress={() => run('cr', () => api.post('/api/admin/dispute-resolve', { dispute_id: id, outcome: 'resolved_refund', note }), 'Closed')} />
              <Button small variant="secondary" title="Close: no action" disabled={note.length < 3} busy={busy === 'cn'} onPress={() => run('cn', () => api.post('/api/admin/dispute-resolve', { dispute_id: id, outcome: 'resolved_no_action', note }), 'Closed')} />
              <Button small variant="ghost" title="Reject claim" disabled={note.length < 3} busy={busy === 'cj'} onPress={() => run('cj', () => api.post('/api/admin/dispute-resolve', { dispute_id: id, outcome: 'rejected', note }), 'Rejected')} />
            </>
          ) : null}
          {perms.has('disputes.resolve') ? <Button small variant="ghost" title="⬇ Cold-chain claim packet" onPress={() => Linking.openURL(api.authedUrl(`/api/admin/claim-packet?id=${id}`))} /> : null}
        </Row>
        <P small muted style={{ color: colors.textMuted }}>The claim packet bundles the claim, items, temperatures, AI inspections, photos, timeline, chat and ledger into one JSON file with a SHA-256 for the insurer.</P>
      </Card>
      <AuditHistory rows={data.history} />
    </View>
  );
}
