import { Link, router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { AnimalCard, CutSheetSummary, FulfillmentSheet, harvestLabel } from '@/components/livestock';
import { Badge, Button, Card, Columns, Divider, Grid, H1, H2, H3, Loading, MoneyRow, Notice, P, Row, Screen } from '@/components/ui';
import { colors, radius } from '@/constants/theme';
import { FULFILLMENT_LABEL } from '@/domain/livestock';
import { estimatedLineCents, processingFeeCents } from '@/domain/pricing';
import type { InventoryItem } from '@/domain/types';
import { money } from '@/lib/format';
import { useSession } from '@/lib/session';
import { useApi } from '@/lib/use-api';
import type { Farm } from '@/lib/types';

function priceLabel(i: InventoryItem) {
  if (i.is_variable_weight) return `${money(i.unit_price_cents)}/lb · est. ${i.estimated_weight_lbs} lb ≈ ${money(Math.round(i.unit_price_cents * (i.estimated_weight_lbs ?? 0)))}`;
  return `${money(i.unit_price_cents)} ${i.unit === 'each' ? 'each' : `/ ${i.unit}`}`;
}

export default function FarmStorefront() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { data: farm, error } = useApi<Farm>(`/api/farms/${id}`, 60000);
  const { cart, setQty, selectAnimal, me } = useSession();
  const [picking, setPicking] = useState<InventoryItem | null>(null);
  const inCart = cart.farm_id === id ? cart.lines : {};
  const otherFarmInCart = cart.farm_id && cart.farm_id !== id;

  if (!farm) return <Screen>{error ? <Notice>{error}</Notice> : <Loading />}</Screen>;
  const animals = farm.items.filter((i) => i.animal);
  const goods = farm.items.filter((i) => !i.animal);
  const animalIdsInCart = animals.filter((i) => inCart[i.id]).map((i) => i.id);
  const lockedFulfillment = cart.farm_id === id && cart.livestock && animalIdsInCart.some((x) => x !== picking?.id) ? cart.livestock.fulfillment : null;

  const left = (
    <View style={{ gap: 16 }}>
      <Link href="/customer" style={{ color: colors.primary, fontWeight: '600' }}>← All farms</Link>
      <View style={{ gap: 6 }}>
        <H1>{farm.name}</H1>
        <P muted>{farm.tagline}{farm.distance_miles != null ? ` · ${farm.distance_miles} mi away` : ''}{farm.operating_hours ? ` · ${farm.operating_hours}` : ''}</P>
        <Row wrap gap={6}>
          {farm.badges.map((b) => <Badge key={b} tone={b.startsWith('USDA') ? 'green' : b.startsWith('FSMA') ? 'amber' : 'cold'}>{b}</Badge>)}
        </Row>
        <P>{farm.description}</P>
      </View>
      {otherFarmInCart ? <Notice tone="amber">Your basket has items from another farm. Adding here starts a new basket (one farm per order).</Notice> : null}

      {animals.length ? (
        <View style={{ gap: 10 }}>
          <H2>🐐 Pick your animal</H2>
          <P small muted>Live animals on the pasture right now. Choose one by its ear tag, then have it butchered to your cut sheet and delivered cold, or picked up live by a livestock hauler.</P>
          <Grid min={260}>
            {animals.map((i) => <AnimalCard key={i.id} item={i} selected={!!inCart[i.id]} onSelect={() => setPicking(i)} />)}
          </Grid>
        </View>
      ) : null}

      {goods.length ? (
        <View style={{ gap: 10 }}>
          <H2>{animals.length ? '🥩 Butcher boxes & farm goods' : '🧺 Fresh harvest & farm goods'}</H2>
          <Grid min={260}>
            {goods.map((i) => {
              const qty = inCart[i.id] ?? 0;
              const picked = harvestLabel(i.harvested_at);
              return (
                <Card key={i.id}>
                  <Row style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
                    <Text style={{ fontSize: 34 }}>{i.emoji ?? '🧺'}</Text>
                    <Row gap={4} wrap style={{ justifyContent: 'flex-end', flex: 1 }}>
                      {picked ? <Badge>🌅 {picked}</Badge> : null}
                      {i.requires_cold_chain ? <Badge tone="cold">❄️ Cold-chain</Badge> : null}
                      {i.is_variable_weight ? <Badge tone="amber">⚖️ Variable weight</Badge> : null}
                    </Row>
                  </Row>
                  <H3>{i.name}</H3>
                  <P>{priceLabel(i)}</P>
                  <P small muted>Prep ~{i.prep_lead_minutes >= 60 ? `${Math.round(i.prep_lead_minutes / 60)} h` : `${i.prep_lead_minutes} min`} · {i.stock_quantity} left</P>
                  {i.category === 'produce' ? (
                    <P small muted>📦 Pre-packed farm pickup{farm.supports_hybrid_pick ? ' or 🧺 Hybrid Pick & Deliver (a gig farm hand harvests your crate to order)' : ''}</P>
                  ) : null}
                  {i.is_variable_weight ? <P small muted>Charged on the exact butchered weight. We hold 15% extra until the farmer weighs it.</P> : null}
                  <Row style={{ justifyContent: 'space-between', marginTop: 4 }}>
                    {qty === 0 ? (
                      <Button title="Add to basket" small onPress={() => setQty(farm.id, i.id, 1)} disabled={i.stock_quantity < 1} />
                    ) : (
                      <Row gap={10}>
                        <Stepper label="−" onPress={() => setQty(farm.id, i.id, qty - 1)} />
                        <Text style={{ fontWeight: '800', fontSize: 16, minWidth: 20, textAlign: 'center' }}>{qty}</Text>
                        <Stepper label="+" onPress={() => setQty(farm.id, i.id, Math.min(qty + 1, i.stock_quantity))} />
                      </Row>
                    )}
                  </Row>
                </Card>
              );
            })}
          </Grid>
        </View>
      ) : null}
    </View>
  );

  return (
    <Screen>
      <Columns left={left} right={<CartPanel farm={farm} />} ratio={2.2} stickyRight />
      {picking ? (
        <FulfillmentSheet key={picking.id} item={picking} buyerName={me?.user.full_name ?? 'Buyer'} lockedFulfillment={lockedFulfillment}
          initial={cart.livestock && inCart[picking.id] ? { fulfillment: cart.livestock.fulfillment, cut_sheet: cart.livestock.cut_sheets[picking.id] ?? null } : null}
          onClose={() => setPicking(null)}
          onConfirm={(c) => { selectAnimal(farm.id, picking.id, c); setPicking(null); }} />
      ) : null}
    </Screen>
  );
}

/** Right-side cart: itemized estimate and the way to checkout. */
function CartPanel({ farm }: { farm: Farm }) {
  const { cart, setQty } = useSession();
  const lines = cart.farm_id === farm.id ? Object.entries(cart.lines) : [];
  const fulfillment = cart.livestock?.fulfillment ?? null;
  let subtotal = 0, processing = 0;
  const rows = lines.map(([id, qty]) => {
    const i = farm.items.find((x) => x.id === id);
    if (!i) return null;
    const butcher = i.animal && fulfillment === 'butcher_delivery';
    if (butcher) processing += processingFeeCents(i.animal!.est_dressed_weight_lbs);
    const line = i.animal ? i.unit_price_cents : estimatedLineCents({ unit_price_cents: i.unit_price_cents, quantity: qty, is_variable_weight: i.is_variable_weight, estimated_weight_lbs: i.estimated_weight_lbs });
    subtotal += line;
    return (
      <View key={id} style={{ gap: 2 }}>
        <Row style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <P style={{ flex: 1 }}>{i.emoji ?? ''} {i.animal ? `#${i.animal.ear_tag} ${i.animal.breed}` : `${i.name} × ${qty}`}</P>
          <P style={{ fontVariant: ['tabular-nums'] }}>{money(line)}</P>
        </Row>
        {i.animal ? <CutSheetSummary sheet={cart.livestock?.cut_sheets[id]} /> : null}
        <Pressable onPress={() => setQty(farm.id, id, 0)} accessibilityRole="button"><Text style={{ color: colors.textMuted, fontSize: 12 }}>Remove</Text></Pressable>
      </View>
    );
  });
  return (
    <Card>
      <H3>🧺 Your cart</H3>
      {!lines.length ? <P small muted>Select an animal or add farm goods to start an order from {farm.name}.</P> : (
        <View style={{ gap: 8 }}>
          {fulfillment ? <Badge tone={fulfillment === 'butcher_delivery' ? 'cold' : 'amber'}>{FULFILLMENT_LABEL[fulfillment]}</Badge> : null}
          {rows}
          <Divider />
          <MoneyRow label="Animal / produce subtotal" value={money(subtotal)} />
          {processing ? <MoneyRow label="Butcher processing (est.)" value={money(processing)} /> : null}
          <MoneyRow label="Delivery, 6% service fee & tip" value="at checkout" muted />
          <P small muted>100% of your tip goes to the driver.</P>
          <Button title="Go to checkout" onPress={() => router.push('/customer/checkout')} />
        </View>
      )}
    </Card>
  );
}

function Stepper({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} accessibilityRole="button" style={{ width: 34, height: 34, borderRadius: radius.sm, borderWidth: 1, borderColor: colors.border, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surface }}>
      <Text style={{ fontSize: 18, fontWeight: '700', color: colors.primaryDark }}>{label}</Text>
    </Pressable>
  );
}
