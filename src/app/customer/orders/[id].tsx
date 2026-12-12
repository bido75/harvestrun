import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Image, Linking, View } from 'react-native';
import { ChatPanel } from '@/components/chat';
import { RateCard, ReportProblem } from '@/components/safety';
import { CutSheetSummary } from '@/components/livestock';
import { StatusTracker } from '@/components/status-tracker';
import { FULFILLMENT_LABEL } from '@/domain/livestock';
import { Badge, Button, Card, Chip, Columns, Divider, Field, H1, H3, Loading, MoneyRow, Notice, P, Row, Screen } from '@/components/ui';
import { MarketingOptInCard } from '@/components/marketing-consent';
import { api, ApiError } from '@/lib/api';
import { ago, MODE_LABEL, money } from '@/lib/format';
import { useAction, useNow } from '@/lib/hooks';
import { useSession } from '@/lib/session';
import type { Order } from '@/lib/types';
import { useApi } from '@/lib/use-api';

const EVENT_TEXT: Record<string, string> = {
  substitution_proposed: 'The farm proposed a change', substitution_decided: 'Change answered',
  placed: 'Order placed, card hold authorized', payment_authorized: 'Card hold confirmed', preparing: 'Farm started preparing', ready_for_pickup: 'Weighed, charged and packed',
  claimed: 'Driver assigned', driver_en_route_to_farm: 'Driver heading to the farm', claim_expired_redispatched: 'Finding a new driver', driver_released: 'Finding a new driver',
  pickup_late_redispatched: 'Finding a new driver', prep_delayed: 'The farm is running late',
  cold_chain_rejected: 'Cooler check failed at pickup', in_transit: 'Picked up, on the way', delivered: 'Delivered', cancelled: 'Cancelled', disputed: 'Issue reported', refunded: 'Refund issued',
};
const DISPUTE = [{ v: 'missing_item', l: 'Missing item' }, { v: 'damaged', l: 'Damaged' }, { v: 'warm_item', l: 'Arrived warm' }, { v: 'weight_discrepancy', l: 'Weight looks wrong' }, { v: 'other', l: 'Other' }];

export default function OrderDetail() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { data: o, error } = useApi<Order>(`/api/orders/${id}`);
  const { setCart } = useSession();
  const { run, busy, error: actError } = useAction();
  const [issue, setIssue] = useState<string | null>(null);
  const [issueText, setIssueText] = useState('');
  const [refundAsk, setRefundAsk] = useState('');
  const [fee, setFee] = useState<{ cents: number; why: string } | null>(null);
  const now = useNow();
  if (!o) return <Screen>{error ? <Notice>{error}</Notice> : <Loading />}</Screen>;

  const post = (action: string, body: object = {}) => run(action, () => api.post(`/api/orders/${o.id}/${action}`, body));
  const canDispute = o.status === 'delivered' && o.delivered_at && now - Date.parse(o.delivered_at) < 72 * 3600_000;

  const left = (
    <View style={{ gap: 12 }}>
      <H1>{o.farm_name}</H1>
      <Row wrap gap={6}>
        <Badge tone="gray">{MODE_LABEL[o.mode]}</Badge>
        {o.requires_cold_chain ? <Badge tone="cold">❄️ Cold chain{o.pickup_temperature_f != null ? ` · picked up at ${o.pickup_temperature_f}°F` : ''}</Badge> : null}
        {o.livestock_fulfillment ? <Badge tone={o.livestock_fulfillment === 'butcher_delivery' ? 'cold' : 'amber'}>{FULFILLMENT_LABEL[o.livestock_fulfillment]}</Badge> : null}
        {o.eta_minutes != null && ['ready_for_pickup', 'in_transit', 'preparing', 'pending'].includes(o.status) ? <Badge tone="amber">ETA ~{o.eta_minutes >= 120 ? `${Math.round(o.eta_minutes / 60)} h` : `${o.eta_minutes} min`}</Badge> : null}
      </Row>
      {actError ? <Notice>{actError}</Notice> : null}
      {(o.items ?? []).filter((i) => i.substitution_status === 'proposed').map((i) => (
        <Card key={i.id} tone="alt">
          <H3>⚠️ {o.farm_name} needs your answer</H3>
          <P>{i.substitution_kind === 'remove' ? `${i.name} is out of stock and would be removed.`
            : i.substitution_kind === 'swap' ? `${i.name} is out. Swap for ${i.substitute_emoji ?? ''} ${i.substitute_name}${i.proposed_quantity ? ` × ${i.proposed_quantity}` : ''}${i.proposed_weight_lbs ? ` (${i.proposed_weight_lbs} lb)` : ''}?`
            : `${i.name} changed to ${i.proposed_weight_lbs ? `${i.proposed_weight_lbs} lb` : `× ${i.proposed_quantity}`}.`}</P>
          {i.substitution_note ? <P small muted>“{i.substitution_note}”</P> : null}
          <MoneyRow label="Was" value={money(i.final_line_total_cents)} />
          <MoneyRow label="Now" value={money(i.proposed_line_total_cents ?? 0)} bold />
          {i.substitution_expires_at ? <P small muted>Answer by {new Date(i.substitution_expires_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} or the item is refunded automatically.</P> : null}
          <Row wrap>
            {i.substitution_kind !== 'remove' ? <Button title="Approve swap" busy={busy === `sub-yes-${i.id}`} onPress={() => run(`sub-yes-${i.id}`, () => api.post(`/api/orders/${o.id}/substitution`, { order_item_id: i.id, approve: true }))} /> : null}
            <Button variant={i.substitution_kind === 'remove' ? 'primary' : 'secondary'} title={i.substitution_kind === 'remove' ? 'OK, refund it' : 'Refund item'} busy={busy === `sub-no-${i.id}`}
              onPress={() => run(`sub-no-${i.id}`, () => api.post(`/api/orders/${o.id}/substitution`, { order_item_id: i.id, approve: false }))} />
          </Row>
        </Card>
      ))}
      <Card><StatusTracker status={o.status} events={o.events ?? []} /></Card>
      {o.bill_of_sale ? (
        <Card tone="alt">
          <H3>📜 {o.livestock_fulfillment === 'butcher_delivery' ? 'Pre-slaughter ownership bill of sale' : 'Live animal bill of sale'}</H3>
          <P small>{o.bill_of_sale.statement}</P>
          <P small muted>Accepted {new Date(o.bill_of_sale.accepted_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</P>
        </Card>
      ) : null}
      {o.driver_name ? (
        <Card tone="alt">
          <H3>🚚 {o.driver_name}</H3>
          {o.driver_location ? (
            <>
              <P small muted>Last location {o.driver_location_at ? ago(o.driver_location_at) : ''}</P>
              <Button small variant="secondary" title="See driver on the map" onPress={() => Linking.openURL(`https://www.google.com/maps/search/?api=1&query=${o.driver_location!.lat},${o.driver_location!.lng}`)} />
            </>
          ) : <P small muted>Location appears once the trip starts.</P>}
        </Card>
      ) : null}
      {o.delivery_photo_upload_id ? (
        <Card>
          <H3>Drop-off photo</H3>
          <Image source={{ uri: api.fileUrl(o.delivery_photo_upload_id) }} style={{ width: '100%', aspectRatio: 4 / 3, borderRadius: 12 }} resizeMode="cover" accessibilityLabel="Photo of your delivery at the door" />
        </Card>
      ) : null}
      <Card>
        <H3>Activity</H3>
        {(o.events ?? []).slice().reverse().map((e) => (
          <Row key={e.id} style={{ justifyContent: 'space-between' }}>
            <P small>{EVENT_TEXT[e.type] ?? e.type}</P>
            <P small muted>{new Date(e.created_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</P>
          </Row>
        ))}
      </Card>
    </View>
  );
  const right = (
    <View style={{ gap: 12 }}>
      <Card>
        <H3>Receipt</H3>
        {(o.items ?? []).map((i) => i.ear_tag ? (
          <View key={i.id} style={{ gap: 2 }}>
            <MoneyRow label={`${i.emoji ?? ''} Tag #${i.ear_tag} · ${i.breed ?? i.name}`} value={money(i.animal_price_cents ?? i.unit_price_cents)} />
            {i.est_dressed_weight_lbs != null ? (
              <MoneyRow muted label={`Butcher processing · ${i.final_dressed_weight_lbs != null ? `${i.final_dressed_weight_lbs} lb dressed` : `est. ${i.est_dressed_weight_lbs} lb dressed`}`} value={money(i.processing_fee_cents ?? 0)} />
            ) : null}
            <CutSheetSummary sheet={i.cut_sheet} />
          </View>
        ) : (
          <MoneyRow key={i.id}
            label={`${i.emoji ?? ''} ${i.substitution_status === 'approved' && i.substitution_kind === 'swap' ? `${i.substitute_name} (for ${i.name})` : i.name} × ${i.quantity}${i.final_weight_lbs ? ` · ${i.final_weight_lbs} lb` : i.is_variable_weight ? ` · ~${i.estimated_weight_lbs} lb` : ''}${i.substitution_status === 'rejected_refunded' || (i.substitution_status === 'approved' && i.substitution_kind === 'remove') ? ' · refunded' : ''}`}
            value={money(i.final_line_total_cents)} />
        ))}
        <Divider />
        <MoneyRow label="Subtotal" value={money(o.subtotal_cents)} />
        <MoneyRow label={`Delivery · ${o.distance_miles} mi`} value={money(o.delivery_fee_cents)} />
        {o.pick_fee_cents ? <MoneyRow label={o.requires_livestock_hauler ? 'Livestock hauler fee' : 'Pick fee'} value={money(o.pick_fee_cents)} /> : null}
        <MoneyRow label="Service fee" value={money(o.service_fee_cents)} />
        <MoneyRow label="Tip" value={money(o.tip_cents)} />
        {o.tax_cents ? <MoneyRow label="Sales tax" value={money(o.tax_cents)} /> : null}
        {o.cancellation_fee_cents ? <MoneyRow label="Cancellation fee" value={money(o.cancellation_fee_cents)} /> : null}
        <Divider />
        {o.captured_amount_cents != null ? <MoneyRow label="Charged" value={money(o.captured_amount_cents)} bold /> : <MoneyRow label="Card hold (not charged yet)" value={money(o.authorized_amount_cents)} bold />}
        {o.captured_amount_cents != null && o.authorized_amount_cents > o.captured_amount_cents ? <P small muted>{money(o.authorized_amount_cents - o.captured_amount_cents)} of the hold was released.</P> : null}
        {o.refunded_amount_cents ? <MoneyRow label="Refunded" value={`−${money(o.refunded_amount_cents)}`} /> : null}
      </Card>
      {['pending', 'substitution_pending', 'preparing', 'ready_for_pickup'].includes(o.status) ? (
        fee == null ? (
          <Button variant="danger" title="Cancel order" busy={busy === 'cancel'} onPress={() => run('cancel', async () => {
            try { await api.post(`/api/orders/${o.id}/cancel`, { reason: 'Cancelled by customer' }); }
            catch (e) { if (e instanceof ApiError && e.code === 'cancellation_fee') { setFee({ cents: (e.details as { fee_cents: number }).fee_cents, why: e.message }); return; } throw e; }
          })} />
        ) : (
          <Card tone="alt">
            <P>{fee.why}</P>
            <Row wrap>
              <Button variant="danger" title={`Cancel and pay ${money(fee.cents)}`} busy={busy === 'cancel-fee'} onPress={() => run('cancel-fee', () => api.post(`/api/orders/${o.id}/cancel`, { reason: 'Cancelled by customer', accept_fee_cents: fee.cents }))} />
              <Button variant="secondary" title="Keep my order" onPress={() => setFee(null)} />
            </Row>
          </Card>
        )
      ) : null}
      {!['cancelled'].includes(o.status) ? <ChatPanel orderId={o.id} title={o.driver_id ? 'Message the farm or driver' : 'Message the farm'} /> : null}
      {o.status === 'delivered' ? (
        <MarketingOptInCard source="order_delivered" title="Want first pick of next week's harvest?" onlyMarketing dismissKey="hr-optin-delivered-dismissed" />
      ) : null}
      {['delivered', 'refunded', 'disputed'].includes(o.status) ? (
        <RateCard orderId={o.id} targets={o.driver_id ? ['farm', 'worker'] : ['farm']} existing={o.my_reviews ?? []} />
      ) : null}
      {o.status !== 'cancelled' ? <ReportProblem orderId={o.id} subjects={o.driver_id ? ['driver', 'farmer'] : ['farmer']} /> : null}
      {canDispute ? (
        <Card>
          <H3>Something wrong?</H3>
          <Row wrap>{DISPUTE.map((d) => <Chip key={d.v} label={d.l} on={issue === d.v} onPress={() => setIssue(d.v)} />)}</Row>
          {issue ? (
            <>
              <Field label="What happened?" value={issueText} onChangeText={setIssueText} multiline />
              <Field label="Refund you're asking for ($, optional)" value={refundAsk} onChangeText={setRefundAsk} keyboardType="decimal-pad" />
              <Button title="Report issue" busy={busy === 'dispute'} disabled={issueText.trim().length < 3}
                onPress={() => post('dispute', { category: issue, description: issueText, requested_refund_cents: refundAsk ? Math.round(Number(refundAsk) * 100) : null })} />
            </>
          ) : null}
        </Card>
      ) : o.status === 'disputed' ? <Notice tone="amber">We are reviewing your report and will update you here.</Notice> : null}
      {['delivered', 'refunded', 'cancelled'].includes(o.status) ? (
        <Button variant="secondary" title="Order again" busy={busy === 'reorder'} onPress={async () => {
          const r = await run('reorder', () => api.post<{ farm_id: string; lines: { item_id: string; quantity: number }[]; unavailable: string[] }>(`/api/orders/${o.id}/reorder`));
          if (!r) return;
          setCart({ farm_id: r.lines.length ? r.farm_id : null, lines: Object.fromEntries(r.lines.map((l) => [l.item_id, l.quantity])) });
          router.push(r.lines.length ? '/customer/checkout' : `/customer/farm/${r.farm_id}`);
        }} />
      ) : null}
    </View>
  );
  return <Screen><Columns left={left} right={right} /></Screen>;
}
