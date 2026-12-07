import { Link, router, useLocalSearchParams } from 'expo-router';
import { Pressable, Text, View } from 'react-native';
import { Badge, Button, Card, Grid, H1, H3, Loading, Notice, P, Row, Screen } from '@/components/ui';
import { colors, radius } from '@/constants/theme';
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
  const { cart, setQty } = useSession();
  const inCart = cart.farm_id === id ? cart.lines : {};
  const otherFarmInCart = cart.farm_id && cart.farm_id !== id;
  const count = Object.values(inCart).reduce((a, b) => a + b, 0);

  if (!farm) return <Screen>{error ? <Notice>{error}</Notice> : <Loading />}</Screen>;

  return (
    <Screen>
      <Link href="/customer" style={{ color: colors.primary, fontWeight: '600' }}>
        ← All farms
      </Link>
      <View style={{ gap: 6 }}>
        <H1>{farm.name}</H1>
        <P muted>
          {farm.tagline}{farm.operating_hours ? ` · ${farm.operating_hours}` : ''}
        </P>
        <Row wrap gap={6}>
          {farm.badges.map((b) => (
            <Badge key={b} tone={b.startsWith('USDA') ? 'green' : b.startsWith('FSMA') ? 'amber' : 'cold'}>
              {b}
            </Badge>
          ))}
        </Row>
        <P>{farm.description}</P>
      </View>
      {otherFarmInCart ? <Notice tone="amber">Your basket has items from another farm. Adding here starts a new basket (one farm per order).</Notice> : null}

      <Grid min={300}>
        {farm.items.map((i) => {
          const qty = inCart[i.id] ?? 0;
          return (
            <Card key={i.id}>
              <Row style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
                <Text style={{ fontSize: 34 }}>{i.emoji ?? '🧺'}</Text>
                <Row gap={4} wrap style={{ justifyContent: 'flex-end', flex: 1 }}>
                  {i.requires_cold_chain ? <Badge tone="cold">❄️ Cold-chain</Badge> : null}
                  {i.is_variable_weight ? <Badge tone="amber">⚖️ Variable weight</Badge> : null}
                </Row>
              </Row>
              <H3>{i.name}</H3>
              <P>{priceLabel(i)}</P>
              <P small muted>
                Prep ~{i.prep_lead_minutes >= 60 ? `${Math.round(i.prep_lead_minutes / 60)} h` : `${i.prep_lead_minutes} min`} · {i.stock_quantity} left
              </P>
              {i.is_variable_weight ? (
                <P small muted>
                  Charged on the exact butchered weight. We hold 15% extra until the farmer weighs it.
                </P>
              ) : null}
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

      {count > 0 ? (
        <Card tone="alt" style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
          <P style={{ fontWeight: '700' }}>🧺 {count} in basket</P>
          <Button title="Go to checkout" onPress={() => router.push('/customer/checkout')} />
        </Card>
      ) : null}
    </Screen>
  );
}

function Stepper({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <Pressable onPress={onPress} accessibilityRole="button" style={{ width: 34, height: 34, borderRadius: radius.sm, borderWidth: 1, borderColor: colors.border, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surface }}>
      <Text style={{ fontSize: 18, fontWeight: '700', color: colors.primaryDark }}>{label}</Text>
    </Pressable>
  );
}
