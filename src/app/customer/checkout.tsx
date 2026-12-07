import { router } from 'expo-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { View } from 'react-native';
import { Badge, Button, Card, Chip, Columns, Divider, Field, H1, H3, Loading, MoneyRow, Notice, P, Row, Screen } from '@/components/ui';
import { api, newIdempotencyKey } from '@/lib/api';
import { MODE_LABEL, money } from '@/lib/format';
import { useSession } from '@/lib/session';
import type { Address, Farm, Order, Quote } from '@/lib/types';
import { useApi } from '@/lib/use-api';

type Mode = keyof typeof MODE_LABEL;
const TIPS = [0, 300, 500, 800];

export default function Checkout() {
  const { cart, clearCart, me } = useSession();
  const { data: farm } = useApi<Farm>(cart.farm_id ? `/api/farms/${cart.farm_id}` : null, 0);
  const { data: addresses } = useApi<Address[]>('/api/addresses', 0);
  const [pickedAddress, setAddressId] = useState<string | null>(null);
  const [pickedMode, setMode] = useState<Mode>('express_delivery');
  const [tip, setTip] = useState(500);
  const [notes, setNotes] = useState('');
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // One key per checkout attempt: a double tap or a retry after a timeout can never create two orders.
  const idemKey = useRef(newIdempotencyKey());

  // Defaults are derived, not copied into state: the default address, and the first mode the farm offers.
  const addressId = pickedAddress ?? (addresses?.find((a) => a.is_default) ?? addresses?.[0])?.id ?? null;
  const modes = useMemo(() => (farm ? ([['express_delivery', farm.supports_express], ['scheduled_batch', farm.supports_batch], ['hybrid_pick_deliver', farm.supports_hybrid_pick]] as const).filter(([, ok]) => ok).map(([m]) => m) : []), [farm]);
  const mode: Mode = modes.length && !modes.includes(pickedMode) ? modes[0] : pickedMode;

  const body = useMemo(() => cart.farm_id && addressId ? ({
    farm_id: cart.farm_id, mode, address_id: addressId, tip_cents: tip, delivery_notes: notes || null,
    lines: Object.entries(cart.lines).map(([item_id, quantity]) => ({ item_id, quantity })),
  }) : null, [cart, addressId, mode, tip, notes]);

  useEffect(() => {
    if (!body) return;
    let live = true;
    api.post<Quote>('/api/quote', body).then((q) => live && (setQuote(q), setQuoteError(null)), (e) => live && (setQuote(null), setQuoteError(e.message)));
    idemKey.current = newIdempotencyKey(); // the order changed, so this is a new attempt
    return () => { live = false; };
  }, [body]);

  if (!cart.farm_id) return <Screen><Notice tone="amber">Your basket is empty.</Notice><Button title="Browse farms" onPress={() => router.replace('/customer')} /></Screen>;
  if (!farm || !addresses) return <Screen><Loading /></Screen>;

  const place = async () => {
    if (!body) return;
    setBusy(true); setError(null);
    try {
      const o = await api.post<Order & { payment_action: { client_secret: string } | null }>('/api/orders', body, idemKey.current);
      clearCart();
      router.replace(`/customer/orders/${o.id}`);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  const left = (
    <View style={{ gap: 12 }}>
      <H1>Checkout · {farm.name}</H1>
      <Card>
        <H3>Basket</H3>
        {Object.entries(cart.lines).map(([id, qty]) => {
          const i = farm.items.find((x) => x.id === id);
          return i ? <MoneyRow key={id} label={`${i.emoji ?? ''} ${i.name} × ${qty}${i.is_variable_weight ? ` (~${(i.estimated_weight_lbs ?? 0) * qty} lb)` : ''}`} value={money(i.is_variable_weight ? Math.round(i.unit_price_cents * (i.estimated_weight_lbs ?? 0) * qty) : i.unit_price_cents * qty)} /> : null;
        })}
      </Card>
      <Card>
        <H3>Deliver to</H3>
        <Row wrap>{addresses.map((a) => <Chip key={a.id} label={`📍 ${a.label}`} on={addressId === a.id} onPress={() => setAddressId(a.id)} />)}</Row>
        <P small muted>{addresses.find((a) => a.id === addressId)?.address}</P>
        <Field label="Notes for the driver (optional)" value={notes} onChangeText={setNotes} />
      </Card>
      <Card>
        <H3>Delivery</H3>
        <Row wrap>{modes.map((m) => <Chip key={m} label={MODE_LABEL[m]} on={mode === m} onPress={() => setMode(m)} />)}</Row>
        <P small muted>{mode === 'express_delivery' ? '$4.99 + $0.95 per road mile, delivered as soon as it is packed.' : mode === 'scheduled_batch' ? 'Flat $4.99, delivered with neighbors between 4 and 7 PM.' : 'A gig farm hand picks your order fresh, then delivers it ($6 pick fee + express delivery).'}</P>
      </Card>
      <Card>
        <H3>Tip your driver</H3>
        <Row wrap>{TIPS.map((t) => <Chip key={t} label={t ? money(t) : 'No tip'} on={tip === t} onPress={() => setTip(t)} />)}</Row>
        <P small muted>100% of the tip goes to your driver.</P>
      </Card>
    </View>
  );
  const right = (
    <Card>
      <H3>Summary</H3>
      {quoteError ? <Notice>{quoteError}</Notice> : !quote ? <Loading /> : (
        <View style={{ gap: 4 }}>
          <MoneyRow label="Subtotal (estimated)" value={money(quote.subtotal_cents)} />
          <MoneyRow label={`Delivery · ${quote.distance_miles} mi`} value={money(quote.delivery_fee_cents)} />
          {quote.pick_fee_cents ? <MoneyRow label="Pick fee" value={money(quote.pick_fee_cents)} /> : null}
          <MoneyRow label="Service fee (6%)" value={money(quote.service_fee_cents)} />
          <MoneyRow label="Driver tip" value={money(quote.tip_cents)} />
          <Divider />
          <MoneyRow label="Estimated total" value={money(quote.total_cents)} bold />
          {quote.hold_buffer_cents ? (
            <Notice tone="amber">Meat is priced by exact weight. We place a temporary hold of {money(quote.authorized_amount_cents)} (estimate + 15%) and charge only the final weighed total. The rest is released.</Notice>
          ) : <P small muted>Your card is held now and charged when the farm packs your order.</P>}
          <Row wrap gap={6}>
            {quote.requires_cold_chain ? <Badge tone="cold">❄️ Cold-chain driver with cooler</Badge> : null}
            <Badge tone="gray">ETA ~{quote.eta_minutes} min</Badge>
            {quote.distance_source === 'estimate' ? <Badge tone="gray">Distance estimated</Badge> : <Badge tone="gray">Road miles</Badge>}
          </Row>
          {me?.onboarding.customer?.payment_method_label ? <P small muted>Paying with {me.onboarding.customer.payment_method_label}</P> : null}
          {error ? <Notice>{error}</Notice> : null}
          <Button title={`Place order · hold ${money(quote.authorized_amount_cents)}`} busy={busy} onPress={place} />
        </View>
      )}
    </Card>
  );
  return <Screen><Columns left={left} right={right} ratio={1.3} /></Screen>;
}
