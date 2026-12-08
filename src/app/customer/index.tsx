import { router } from 'expo-router';
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { Badge, Button, Card, Chip, Columns, Empty, Grid, H1, H3, Loading, Notice, P, Row, Screen } from '@/components/ui';
import { NotificationsCard } from '@/components/notifications';
import { MiniTracker } from '@/components/status-tracker';
import { colors } from '@/constants/theme';
import { currentFix } from '@/lib/device';
import { MODE_LABEL, STATUS_LABEL, money } from '@/lib/format';
import { useSession } from '@/lib/session';
import type { Address, Farm, Order } from '@/lib/types';
import { useApi } from '@/lib/use-api';

// Farm-to-table filters. "Dairy & Eggs" spans two categories, so it is filtered here rather than by the API.
const CATS = [{ v: '', l: '🌾 All Farms' }, { v: 'livestock', l: '🐐 Live Livestock (Goats, Lamb, Cattle, Poultry)' }, { v: 'produce', l: '🍓 Fresh Harvest Produce' }, { v: 'dairy_eggs', l: '🥚 Dairy & Eggs' }];
const MODES = [{ v: '', l: 'Any delivery' }, { v: 'express_delivery', l: '⚡ Express' }, { v: 'scheduled_batch', l: '🕓 Batch' }, { v: 'hybrid_pick_deliver', l: '🧺 Pick & Deliver' }];

export default function CustomerHome() {
  const { me } = useSession();
  const { data: addresses } = useApi<Address[]>('/api/addresses');
  const [picked, setOrigin] = useState<{ lat: number; lng: number; label: string } | null>(null);
  // Until the customer picks a spot, search around their default address.
  const home = addresses?.find((x) => x.is_default) ?? addresses?.[0];
  const origin = picked ?? (home ? { ...home.location, label: home.label } : null);
  const [category, setCategory] = useState('');
  const [mode, setMode] = useState('');
  const [radius, setRadius] = useState(25);
  const [locError, setLocError] = useState<string | null>(null);


  const apiCategory = category === 'dairy_eggs' ? '' : category;
  const qs = origin ? `lat=${origin.lat}&lng=${origin.lng}&radius_miles=${radius}${apiCategory ? `&category=${apiCategory}` : ''}${mode ? `&mode=${mode}` : ''}` : null;
  const { data: allFarms, error } = useApi<Farm[]>(qs ? `/api/farms?${qs}` : null, 60000);
  const farms = category === 'dairy_eggs' ? allFarms?.filter((f) => f.categories?.some((c) => c === 'dairy' || c === 'eggs')) : allFarms;
  const { data: orders } = useApi<Order[]>('/api/orders');
  const active = (orders ?? []).filter((o) => ['pending', 'preparing', 'ready_for_pickup', 'in_transit'].includes(o.status));
  const past = (orders ?? []).filter((o) => !active.includes(o)).slice(0, 5);

  if (me && !me.onboarding.customer?.complete) {
    return <Screen><Notice tone="amber">Finish setting up your delivery address and payment method first.</Notice><Button title="Continue setup" onPress={() => router.push({ pathname: '/onboarding', params: { role: 'customer' } })} /></Screen>;
  }

  const main = (
    <View style={{ gap: 12 }}>
      <Card style={{ backgroundColor: colors.primaryDark, borderColor: colors.primaryDark }}>
        <Text style={{ color: '#A7F3D0', fontSize: 12, fontWeight: '700' }}>📍 Delivering around {origin?.label ?? 'you'} · {radius}-mi radius</Text>
        <Text style={{ color: colors.white, fontSize: 24, fontWeight: '800' }}>Buy direct from local farms</Text>
        <Text style={{ color: '#D1E7DD', fontSize: 14 }}>Pick your own animal by ear tag and have it butchered to your cut sheet, or order dawn-picked fruit. Delivered cold by verified gig couriers.</Text>
      </Card>
      <H1>Farms near {origin?.label ?? 'you'}</H1>
      <Row wrap>
        {(addresses ?? []).map((a) => <Chip key={a.id} label={`📍 ${a.label}`} on={origin?.label === a.label} onPress={() => setOrigin({ ...a.location, label: a.label })} />)}
        <Chip label="📡 Current location" on={origin?.label === 'your location'} onPress={() => currentFix().then((f) => setOrigin({ lat: f.lat, lng: f.lng, label: 'your location' }), (e) => setLocError(e.message))} />
      </Row>
      {locError ? <Notice tone="amber">{locError}</Notice> : null}
      <Row wrap>{CATS.map((c) => <Chip key={c.v} label={c.l} on={category === c.v} onPress={() => setCategory(c.v)} />)}</Row>
      <Row wrap>{MODES.map((m) => <Chip key={m.v} label={m.l} on={mode === m.v} onPress={() => setMode(m.v)} />)}</Row>
      <Row wrap>{[10, 25, 50].map((r) => <Chip key={r} label={`Within ${r} mi`} on={radius === r} onPress={() => setRadius(r)} />)}</Row>
      {error ? <Notice>{error}</Notice> : null}
      {!origin ? <Empty>Add a delivery address to see farms.</Empty> : !farms ? <Loading /> : farms.length === 0 ? <Empty>No farms match within {radius} miles.</Empty> : (
        <Grid min={300}>
          {farms.map((f) => (
            <Pressable key={f.id} onPress={() => router.push(`/customer/farm/${f.id}`)} accessibilityRole="link">
              <Card>
                <Row style={{ justifyContent: 'space-between' }}><H3>{f.name}</H3><P small muted>{f.distance_miles} mi</P></Row>
                <P muted small>{f.tagline}</P>
                <Row wrap gap={6}>{f.badges.map((b) => <Badge key={b} tone={b.startsWith('USDA') ? 'green' : b.startsWith('FSMA') ? 'amber' : 'cold'}>{b}</Badge>)}</Row>
                <Text style={{ fontSize: 22, marginTop: 6 }}>{f.items.slice(0, 6).map((i) => i.emoji ?? '🧺').join(' ')}</Text>
                {f.items.some((i) => i.animal) ? <P small style={{ fontWeight: '700', color: colors.primaryDark }}>🐐 {f.items.filter((i) => i.animal).length} live animals on pasture · pick yours by ear tag</P> : null}
                <P small muted>{f.items.length} listings{f.min_prep_minutes != null ? ` · ready in ~${f.min_prep_minutes} min` : ''}{f.rating ? ` · ★ ${f.rating.average} (${f.rating.count})` : ''}</P>
                <P small muted>{[f.supports_express && '⚡ Express', f.supports_batch && '🕓 Batch', f.supports_hybrid_pick && '🧺 Pick & Deliver', f.items.some((i) => i.animal?.allows_live_pickup) && '🛻 Live pickup'].filter(Boolean).join(' · ')}</P>
              </Card>
            </Pressable>
          ))}
        </Grid>
      )}
    </View>
  );
  const side = (
    <View style={{ gap: 12 }}>
      <Card>
        <H3>Live order & cold-chain tracker</H3>
        {active.length === 0 && past.length === 0 ? <P muted small>No orders yet.</P> : null}
        {[...active, ...past].map((o) => (
          <Pressable key={o.id} onPress={() => router.push(`/customer/orders/${o.id}`)} accessibilityRole="link" style={{ paddingVertical: 6, borderBottomWidth: 1, borderColor: colors.border }}>
            <Row style={{ justifyContent: 'space-between' }}>
              <P style={{ fontWeight: '700' }}>{o.farm_name}</P>
              <Badge tone={active.includes(o) ? 'amber' : o.status === 'cancelled' ? 'red' : 'gray'}>{STATUS_LABEL[o.status as keyof typeof STATUS_LABEL] ?? o.status}</Badge>
            </Row>
            <P small muted>{o.livestock_fulfillment ? (o.livestock_fulfillment === 'butcher_delivery' ? '🔪 Butchered animal · ' : '🛻 Live animal · ') : ''}{MODE_LABEL[o.mode]} · {money(o.captured_amount_cents ?? o.authorized_amount_cents)}{o.captured_amount_cents == null ? ' held' : ''}</P>
            {active.includes(o) ? <MiniTracker status={o.status} /> : null}
          </Pressable>
        ))}
      </Card>
      <NotificationsCard />
    </View>
  );
  return <Screen><Columns left={main} right={side} /></Screen>;
}
