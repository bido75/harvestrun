import { ChatPanel } from '@/components/chat';
import { RateCard, ReportProblem } from '@/components/safety';
import { router } from 'expo-router';
import { useState } from 'react';
import { Image, Text, View } from 'react-native';
import QRCode from 'react-native-qrcode-svg';
import { DeviceAiCard, FarmInsightsCard, VoiceCopilot } from '@/components/ai';
import { AnimalPhoto, AnimalStatusBadge, CutSheetSummary, animalPriceLabel, harvestLabel } from '@/components/livestock';
import { FULFILLMENT_LABEL, MANUAL_ANIMAL_STATUSES, ANIMAL_STATUS_LABEL, SPECIES_LABEL, ageLabel } from '@/domain/livestock';
import { estimatedDressedLbs, LIVESTOCK } from '@/domain/pricing';
import { finalizeBlockers, keypadInput, parseKeypadNumber } from '@/domain/pickup';
import type { AnimalSpecies, AnimalStatus } from '@/domain/types';
import { takePhoto } from '@/lib/device';
import { NotificationsCard } from '@/components/notifications';
import { Badge, Button, Card, Chip, Columns, Divider, Empty, Field, Grid, H1, H3, Loading, MoneyRow, Notice, P, Row, Screen, Segmented, ToggleRow } from '@/components/ui';
import { WalletCard } from '@/components/wallet-card';
import { api } from '@/lib/api';
import { MODE_LABEL, STATUS_LABEL, TASK_LABEL, money, timeRange } from '@/lib/format';
import { useAction } from '@/lib/hooks';
import { useSession } from '@/lib/session';
import type { Farm, Order, Shift } from '@/lib/types';
import { useApi } from '@/lib/use-api';

type Tab = 'orders' | 'inventory' | 'shifts' | 'payouts';

export default function FarmerConsole() {
  const { me } = useSession();
  const farms = me?.onboarding.farmer?.farms ?? [];
  const [farmId, setFarmId] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('orders');
  const ob = me?.onboarding.farmer;
  if (!ob) return <Screen><Loading /></Screen>;
  if (!farms.length) return <Screen><Notice tone="amber">Create your farm profile to start selling.</Notice><Button title="Set up my farm" onPress={() => router.push({ pathname: '/onboarding', params: { role: 'farmer' } })} /></Screen>;
  const farm = farms.find((f) => f.id === farmId) ?? farms[0];

  return (
    <Screen>
      <Row style={{ justifyContent: 'space-between' }} wrap>
        <H1>{farm.name}</H1>
        <Row wrap gap={6}>
          {farm.meat_verified ? <Badge>USDA · {farm.usda_inspection_number}</Badge> : <Badge tone="gray">Meat not verified</Badge>}
          {farm.fsma_attested_at ? <Badge tone="amber">FSMA</Badge> : null}
          {farm.wps_attested_at ? <Badge tone="cold">WPS</Badge> : null}
          <Button small variant="secondary" title="Compliance & profile" onPress={() => router.push({ pathname: '/onboarding', params: { role: 'farmer' } })} />
        </Row>
      </Row>
      {farms.length > 1 ? <Row wrap>{farms.map((f) => <Chip key={f.id} label={f.name} on={f.id === farm.id} onPress={() => setFarmId(f.id)} />)}</Row> : null}
      {!ob.can_accept_orders ? <Notice tone="amber">Finish payouts, food safety, WPS and insurance; customers see your farm once it is approved.</Notice> : null}
      <Segmented value={tab} onChange={setTab} options={[{ value: 'orders', label: 'Orders' }, { value: 'inventory', label: 'Live Herd & Harvest' }, { value: 'shifts', label: 'Shifts' }, { value: 'payouts', label: 'Payouts' }]} />
      {tab === 'orders' ? <Orders farmId={farm.id} /> : null}
      {tab === 'inventory' ? <Inventory farmId={farm.id} meatVerified={farm.meat_verified} /> : null}
      {tab === 'shifts' ? <Shifts farmId={farm.id} canPost={ob.can_post_shifts} /> : null}
      {tab === 'payouts' ? <Columns left={<WalletCard />} right={<NotificationsCard />} /> : null}
    </Screen>
  );
}

// ---------------------------------------------------------------------------
const FILTERS = { active: 'pending,preparing,ready_for_pickup,in_transit', done: 'delivered,refunded,disputed', cancelled: 'cancelled', all: '' } as const;

function Orders({ farmId }: { farmId: string }) {
  const [filter, setFilter] = useState<keyof typeof FILTERS>('active');
  const [mode, setMode] = useState('');
  const qs = `farm_id=${farmId}${FILTERS[filter] ? `&status=${FILTERS[filter]}` : ''}${mode ? `&mode=${mode}` : ''}`;
  const { data, error } = useApi<(Order & { items: NonNullable<Order['items']> })[]>(`/api/farm/orders?${qs}`);
  return (
    <View style={{ gap: 12 }}>
      <VoiceCopilot role="farmer" farmId={farmId} />
      <DeviceAiCard />
      <Row wrap>
        {(Object.keys(FILTERS) as (keyof typeof FILTERS)[]).map((f) => <Chip key={f} label={f[0].toUpperCase() + f.slice(1)} on={filter === f} onPress={() => setFilter(f)} />)}
        <View style={{ width: 12 }} />
        {['', 'express_delivery', 'scheduled_batch', 'hybrid_pick_deliver'].map((m) => <Chip key={m} label={m ? MODE_LABEL[m as keyof typeof MODE_LABEL] : 'All modes'} on={mode === m} onPress={() => setMode(m)} />)}
      </Row>
      {error ? <Notice>{error}</Notice> : null}
      {!data ? <Loading /> : data.length === 0 ? <Empty>No orders here.</Empty> : <Grid min={340}>{data.map((o) => <FarmOrderCard key={o.id} o={o} />)}</Grid>}
    </View>
  );
}

function FarmOrderCard({ o }: { o: Order & { items: NonNullable<Order['items']> } }) {
  const { run, busy, error } = useAction();
  const [weights, setWeights] = useState<Record<string, string>>({});
  const [packages, setPackages] = useState('');
  const [holdTemp, setHoldTemp] = useState('');
  const [qr, setQr] = useState<string | null>(null);
  const [subFor, setSubFor] = useState<string | null>(null);
  // Lines weighed before capture: variable-weight meat, and butchered animals (final dressed weight).
  const variable = o.items.filter((i) => i.is_variable_weight || i.est_dressed_weight_lbs != null);
  const hasAnimals = o.items.some((i) => i.ear_tag);
  // Every reason the finalize button is greyed out, shown under it so the farmer knows what is left.
  const blockers = finalizeBlockers({ live_animal: !!o.requires_livestock_hauler, requires_cold_chain: !!o.requires_cold_chain, packages, hold_temp_f: holdTemp,
    weighed: variable.map((i) => ({ label: i.ear_tag ? `Tag #${i.ear_tag}` : i.name, value: weights[i.id] })) });
  const post = (action: string, body: object = {}) => run(action, () => api.post(`/api/orders/${o.id}/${action}`, body));
  const showQr = async () => { const d = await run('qr', () => api.get<Order>(`/api/orders/${o.id}`)); if (d?.pickup_qr_token) setQr(d.pickup_qr_token); };
  return (
    <Card tone={o.requires_cold_chain ? 'cold' : undefined}>
      <Row style={{ justifyContent: 'space-between' }}>
        <H3>{o.order_number ? `#${o.order_number} · ` : ''}{o.customer_name}</H3>
        <Badge tone={o.status === 'cancelled' ? 'red' : o.status === 'delivered' ? 'green' : 'amber'}>{STATUS_LABEL[o.status as keyof typeof STATUS_LABEL] ?? o.status}</Badge>
      </Row>
      <P small muted>{MODE_LABEL[o.mode]}{o.scheduled_window_start ? ` · ${timeRange(o.scheduled_window_start, o.scheduled_window_end!)}` : ''} · {new Date(o.created_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</P>
      <Row wrap gap={6}>
        {o.livestock_fulfillment ? <Badge tone={o.livestock_fulfillment === 'butcher_delivery' ? 'cold' : 'amber'}>{o.livestock_fulfillment === 'butcher_delivery' ? '🔪' : '🛻'} {FULFILLMENT_LABEL[o.livestock_fulfillment]}</Badge> : null}
        {o.requires_cold_chain ? <Badge tone="cold">❄️ Keep ≤ 40°F · log your holding temp</Badge> : null}
      </Row>
      {o.bill_of_sale ? <P small muted>📜 Bill of sale: {o.bill_of_sale.buyer_name}, {o.bill_of_sale.buyer_address} · {o.bill_of_sale.ear_tags.map((t) => `#${t}`).join(', ')} · {new Date(o.bill_of_sale.accepted_at).toLocaleDateString()}</P> : null}
      {o.items.map((i) => i.ear_tag ? (
        <View key={i.id} style={{ gap: 4 }}>
          <MoneyRow label={`${i.emoji ?? ''} Tag #${i.ear_tag} · ${i.breed ?? i.name}${i.live_weight_lbs ? ` · ${i.live_weight_lbs} lb live` : ''}`} value={money(i.final_line_total_cents)} />
          <CutSheetSummary sheet={i.cut_sheet} />
          {i.est_dressed_weight_lbs != null && ['pending', 'preparing'].includes(o.status) ? (
            <Field cream label={`Final dressed weight (lb) · est. ${i.est_dressed_weight_lbs} lb · processing ${money(LIVESTOCK.PROCESSING_PER_DRESSED_LB_CENTS)}/lb + ${money(LIVESTOCK.PROCESSING_BASE_CENTS)}`}
              value={weights[i.id] ?? ''} placeholder={`Weight in lb, e.g. ${i.est_dressed_weight_lbs}`} keyboardType="decimal-pad" onChangeText={(v) => setWeights({ ...weights, [i.id]: keypadInput(v) })} />
          ) : i.final_dressed_weight_lbs != null ? <P small muted>Dressed {i.final_dressed_weight_lbs} lb · processing {money(i.processing_fee_cents ?? 0)}</P> : null}
        </View>
      ) : (
        <View key={i.id}>
          <MoneyRow label={`${i.emoji ?? ''} ${i.name} × ${i.quantity}${i.is_variable_weight ? ` · est ${i.estimated_weight_lbs} lb` : ''}`} value={money(i.final_line_total_cents)} />
          {i.is_variable_weight && ['pending', 'preparing'].includes(o.status) ? (
            <Field cream label={`Final weight (lb) · ${money(i.unit_price_cents)}/lb`} value={weights[i.id] ?? ''} placeholder="Weight in lb" keyboardType="decimal-pad" onChangeText={(v) => setWeights({ ...weights, [i.id]: keypadInput(v) })} />
          ) : i.final_weight_lbs ? <P small muted>Weighed {i.final_weight_lbs} lb</P> : null}
          {i.substitution_status === 'proposed' ? <Badge tone="amber">Waiting for the customer (10 min)</Badge>
            : i.substitution_status === 'approved' ? <P small muted>✓ Change approved{i.substitute_name ? `: ${i.substitute_name}` : ''}</P>
            : i.substitution_status === 'rejected_refunded' ? <P small muted>Refunded to the customer: leave it out</P>
            : ['pending', 'preparing'].includes(o.status) ? (subFor === i.id ? <SubstitutionEditor order={o} line={i} onDone={() => setSubFor(null)} /> : <Button small variant="ghost" title="Out of stock or short?" onPress={() => setSubFor(i.id)} />)
            : null}
        </View>
      ))}
      {['pending', 'preparing'].includes(o.status) ? (
        <View style={{ gap: 6 }}>
          <P small muted>Seal and label every {o.requires_livestock_hauler ? 'animal (ear tag visible)' : 'package'} with {`ORD-${o.order_number ?? ''}`}{hasAnimals ? ` / ${o.items.filter((i) => i.ear_tag).map((i) => `#${i.ear_tag}`).join(', ')}` : ''}. The courier only scans and cross-checks; they never weigh or open anything.</P>
          <Row wrap>
            <Field cream label={o.requires_livestock_hauler ? 'Animals going out' : 'Sealed packages'} value={packages} placeholder="Number, e.g. 1" keyboardType="number-pad" onChangeText={(v) => setPackages(keypadInput(v, false))} />
            {o.requires_cold_chain ? <Field cream label="Holding temp (°F, must be ≤ 40)" value={holdTemp} placeholder="°F, e.g. 36" keyboardType="decimal-pad" onChangeText={(v) => setHoldTemp(keypadInput(v))} /> : null}
          </Row>
          {o.requires_cold_chain && parseKeypadNumber(holdTemp) > 40 ? <Notice>Above 40°F. Chill the packages before handing them to a courier.</Notice> : null}
        </View>
      ) : o.package_count ? <P small muted>📦 {o.package_count} sealed {o.requires_livestock_hauler ? 'animal(s)' : 'package(s)'}{o.farmer_verified_temp_f != null ? ` · held at ${o.farmer_verified_temp_f}°F` : ''}{o.pickup_crosscheck ? ` · courier cross-check: ${o.pickup_crosscheck === 'ai' ? 'Gemma matched the photo' : 'done by hand'}` : ''}</P> : null}
      <Divider />
      {o.captured_amount_cents != null ? <MoneyRow label="Charged" value={money(o.captured_amount_cents)} bold /> : <MoneyRow label="Card hold" value={money(o.authorized_amount_cents)} />}
      {o.driver_name ? <P small>🚚 {o.driver_name}{o.status === 'ready_for_pickup' && o.eta_minutes != null ? ` · ~${o.eta_minutes} min away` : ''}</P> : ['pending', 'preparing', 'ready_for_pickup'].includes(o.status) ? <P small muted>Waiting for a driver to claim</P> : null}
      {error ? <Notice>{error}</Notice> : null}
      <Row wrap>
        {o.status === 'pending' ? <Button small title="Start preparing" busy={busy === 'start-prep'} onPress={() => post('start-prep')} /> : null}
        {['pending', 'preparing'].includes(o.status) ? (
          <Button small title={hasAnimals && variable.length ? 'Finalize Weight & Generate Pickup QR' : 'Mark Ready & Generate Pickup QR'} busy={busy === 'ready'}
            disabled={blockers.length > 0}
            onPress={() => post('ready', { weights: variable.map((i) => ({ order_item_id: i.id, final_weight_lbs: parseKeypadNumber(weights[i.id]) })), package_count: parseKeypadNumber(packages),
              farmer_verified_temp_f: o.requires_cold_chain ? parseKeypadNumber(holdTemp) : undefined })} />
        ) : null}
        {o.status === 'ready_for_pickup' ? <Button small variant="secondary" title={qr ? 'Hide pickup QR' : 'Show pickup QR'} busy={busy === 'qr'} onPress={() => (qr ? setQr(null) : showQr())} /> : null}
        {['pending', 'preparing', 'ready_for_pickup'].includes(o.status) ? <Button small variant="ghost" title="Cancel & refund" busy={busy === 'cancel'} onPress={() => post('cancel', { reason: 'Cancelled by the farm' })} /> : null}
      </Row>
      {['pending', 'preparing'].includes(o.status) && blockers.length ? <P small muted>To generate the pickup QR: {blockers.join(' · ')}.</P> : null}
      {qr ? (
        <View style={{ alignItems: 'center', padding: 12, backgroundColor: '#fff', borderRadius: 12, gap: 6 }}>
          <QRCode value={qr} size={200} />
          {__DEV__ ? <P small muted style={{ maxWidth: 320 }}>🧪 Dev only, pickup code to paste on the courier’s phone: <Text selectable style={{ fontFamily: 'monospace', fontSize: 11 }}>{qr}</Text></P> : null}
          <P small muted>Courier scans this at pickup and the sealed manifest fills in on their phone. Label <P small style={{ fontWeight: '800', letterSpacing: 1 }}>{`ORD-${o.order_number ?? ''}`}</P>{hasAnimals ? ` · lot ${o.items.filter((i) => i.ear_tag).map((i) => `#${i.ear_tag}`).join(', ')} → ${o.customer_name}` : ''}{o.package_count ? ` · ${o.package_count} sealed` : ''}</P>
        </View>
      ) : null}
      {o.status !== 'cancelled' ? <Row wrap><ChatPanel orderId={o.id} title="Message customer or driver" /></Row> : null}
      {o.status === 'delivered' ? <RateCard orderId={o.id} targets={o.driver_id ? ['worker', 'customer'] : ['customer']} existing={o.my_reviews ?? []} /> : null}
      {o.status !== 'cancelled' ? <ReportProblem orderId={o.id} subjects={o.driver_id ? ['driver', 'customer'] : ['customer']} /> : null}
    </Card>
  );
}

// ---------------------------------------------------------------------------
/** Propose a swap, a smaller amount or a removal; the customer gets 10 minutes to answer. */
function SubstitutionEditor({ order, line, onDone }: { order: Order; line: NonNullable<Order['items']>[number]; onDone: () => void }) {
  const { data: farm } = useApi<Farm>(`/api/farms/${order.farm_id}`);
  const { run, busy, error } = useAction();
  const [kind, setKind] = useState<'swap' | 'adjust' | 'remove'>('swap');
  const [itemId, setItemId] = useState<string | null>(null);
  const [qty, setQty] = useState(String(line.quantity));
  const [weight, setWeight] = useState('');
  const [note, setNote] = useState('');
  const choices = (farm?.items ?? []).filter((x) => x.id !== line.item_id && x.is_available && x.stock_quantity > 0);
  const chosen = choices.find((x) => x.id === itemId);
  const needsWeight = kind === 'swap' ? !!chosen?.is_variable_weight : kind === 'adjust' && line.is_variable_weight;
  return (
    <View style={{ gap: 6, paddingVertical: 6 }}>
      <Segmented value={kind} onChange={setKind} options={[{ value: 'swap', label: 'Swap' }, { value: 'adjust', label: 'Less' }, { value: 'remove', label: 'Remove' }]} />
      {kind === 'swap' ? <Row wrap>{choices.map((x) => <Chip key={x.id} label={`${x.emoji ?? ''} ${x.name}`} on={itemId === x.id} onPress={() => setItemId(x.id)} />)}</Row> : null}
      {kind !== 'remove' && !needsWeight ? <Field label="Quantity" value={qty} onChangeText={setQty} keyboardType="number-pad" /> : null}
      {kind !== 'remove' && needsWeight ? <Field label="Weight (lb)" value={weight} onChangeText={setWeight} keyboardType="decimal-pad" /> : null}
      <Field label="Note to the customer (optional)" value={note} onChangeText={setNote} placeholder="Rain damaged today's berries" />
      {error ? <Notice>{error}</Notice> : null}
      <Row wrap>
        <Button small title="Send to customer" busy={busy === 'sub'} disabled={kind === 'swap' && !itemId}
          onPress={() => run('sub', () => api.post(`/api/orders/${order.id}/propose-substitution`, {
            order_item_id: line.id, kind, substitute_item_id: kind === 'swap' ? itemId : null,
            quantity: kind === 'remove' || needsWeight ? null : Number(qty), weight_lbs: needsWeight ? Number(weight) : null, note: note || null,
          })).then((r) => { if (r) onDone(); })} />
        <Button small variant="ghost" title="Never mind" onPress={onDone} />
      </Row>
    </View>
  );
}

type Item = Farm['items'][number];
const BLANK = { name: '', emoji: '', description: '', category: 'produce', unit: 'each', price: '', is_variable_weight: false, est: '', requires_cold_chain: false, prep: '15', stock: '10', is_available: true };

function Inventory({ farmId, meatVerified }: { farmId: string; meatVerified: boolean }) {
  const { data: farm } = useApi<Farm>(`/api/farms/${farmId}`);
  const { run, busy, error } = useAction();
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const [f, setF] = useState(BLANK);
  const edit = (i?: Item) => {
    setEditing(i ? i.id : 'new');
    setF(i ? { name: i.name, emoji: i.emoji ?? '', description: i.description ?? '', category: i.category, unit: i.unit, price: (i.unit_price_cents / 100).toFixed(2), is_variable_weight: i.is_variable_weight,
      est: String(i.estimated_weight_lbs ?? ''), requires_cold_chain: i.requires_cold_chain, prep: String(i.prep_lead_minutes), stock: String(i.stock_quantity), is_available: i.is_available } : BLANK);
  };
  const save = async () => {
    const body = { name: f.name, emoji: f.emoji || null, description: f.description || null, category: f.category, unit: f.is_variable_weight ? 'lb' : f.unit,
      unit_price_cents: Math.round(Number(f.price) * 100), is_variable_weight: f.is_variable_weight, estimated_weight_lbs: f.is_variable_weight ? Number(f.est) : null,
      requires_cold_chain: f.requires_cold_chain, prep_lead_minutes: Number(f.prep), stock_quantity: Number(f.stock), is_available: f.is_available };
    const ok = await run('save', () => (editing === 'new' ? api.post(`/api/farms/${farmId}/items`, body) : api.put(`/api/items/${editing}`, body)));
    if (ok !== undefined) setEditing(null);
  };
  const patch = (id: string, body: object) => run(`p${id}`, () => api.patch(`/api/items/${id}`, body));
  if (!farm) return <Loading />;
  return (
    <View style={{ gap: 12 }}>
      <HerdManager farmId={farmId} animals={farm.items.filter((i) => i.animal)} />
      <H3>🧺 Fresh harvest, butcher boxes, dairy & eggs</H3>
      <Row><Button small title="+ Add produce or product" onPress={() => edit()} /></Row>
      {error ? <Notice>{error}</Notice> : null}
      {editing ? (
        <Card>
          <H3>{editing === 'new' ? 'New listing' : 'Edit listing'}</H3>
          <Row wrap><Field label="Name" value={f.name} onChangeText={(v) => setF({ ...f, name: v })} /><Field label="Emoji" value={f.emoji} onChangeText={(v) => setF({ ...f, emoji: v })} maxLength={4} /></Row>
          <Field label="Description" value={f.description} onChangeText={(v) => setF({ ...f, description: v })} />
          <Row wrap>{['produce', 'meat', 'eggs', 'dairy'].map((c) => <Chip key={c} label={c} on={f.category === c} onPress={() => setF({ ...f, category: c, requires_cold_chain: c !== 'produce' || f.requires_cold_chain })} />)}</Row>
          {f.category === 'meat' && !meatVerified ? <Notice tone="amber">Meat can be listed after your USDA or state inspection is verified.</Notice> : null}
          <ToggleRow label="Sold by exact weight" hint="Priced per lb; you enter the weight when packing" value={f.is_variable_weight} onChange={(v) => setF({ ...f, is_variable_weight: v, unit: v ? 'lb' : f.unit })} />
          {!f.is_variable_weight ? <Row wrap>{['each', 'lb', 'oz', 'crate', 'dozen'].map((u) => <Chip key={u} label={u} on={f.unit === u} onPress={() => setF({ ...f, unit: u })} />)}</Row> : null}
          <Row wrap>
            <Field label={f.is_variable_weight ? 'Price per lb ($)' : 'Price ($)'} value={f.price} onChangeText={(v) => setF({ ...f, price: v })} keyboardType="decimal-pad" />
            {f.is_variable_weight ? <Field label="Typical weight (lb)" value={f.est} onChangeText={(v) => setF({ ...f, est: v })} keyboardType="decimal-pad" /> : null}
            <Field label="Prep (min)" value={f.prep} onChangeText={(v) => setF({ ...f, prep: v })} keyboardType="number-pad" />
            <Field label="Stock" value={f.stock} onChangeText={(v) => setF({ ...f, stock: v })} keyboardType="number-pad" />
          </Row>
          <ToggleRow label="Needs cold chain (≤ 40°F)" value={f.requires_cold_chain} onChange={(v) => setF({ ...f, requires_cold_chain: v })} />
          <Row><Button title="Save" busy={busy === 'save'} disabled={!f.name || !(Number(f.price) > 0)} onPress={save} /><Button variant="ghost" title="Cancel" onPress={() => setEditing(null)} /></Row>
        </Card>
      ) : null}
      <Grid min={300}>
        {farm.items.filter((i) => !i.animal).map((i) => (
          <Card key={i.id} tone={i.is_available ? undefined : 'alt'}>
            <Row style={{ justifyContent: 'space-between' }}><H3>{i.emoji} {i.name}</H3>{i.is_available ? <Badge>Live</Badge> : <Badge tone="gray">Paused</Badge>}</Row>
            <P small muted>{money(i.unit_price_cents)} / {i.unit}{i.is_variable_weight ? ` · ~${i.estimated_weight_lbs} lb` : ''} · prep {i.prep_lead_minutes} min{harvestLabel(i.harvested_at) ? ` · ${harvestLabel(i.harvested_at)}` : ''}</P>
            <Row wrap>
              <Button small variant="secondary" title="−" onPress={() => patch(i.id, { stock_quantity: Math.max(0, i.stock_quantity - 1) })} />
              <P style={{ fontWeight: '700' }}>{i.stock_quantity} in stock</P>
              <Button small variant="secondary" title="+" onPress={() => patch(i.id, { stock_quantity: i.stock_quantity + 1 })} />
            </Row>
            <Row wrap>
              <Button small variant="secondary" title={i.is_available ? 'Pause' : 'Resume'} busy={busy === `p${i.id}`} onPress={() => patch(i.id, { is_available: !i.is_available })} />
              <Button small variant="secondary" title="Edit" onPress={() => edit(i)} />
              {i.category === 'produce' ? <Button small variant="secondary" title="🌅 Picked today" busy={busy === `p${i.id}`} onPress={() => patch(i.id, { harvested_now: true })} /> : null}
              <Button small variant="ghost" title="Archive" onPress={() => patch(i.id, { archived: true })} />
            </Row>
          </Card>
        ))}
      </Grid>
    </View>
  );
}

// ---------------------------------------------------------------------------
// Live herd manager: list individual animals by ear tag and move them between Available / Reserved / In processing.
const SPECIES: AnimalSpecies[] = ['goat', 'lamb', 'sheep', 'cattle', 'pig', 'poultry'];
const BLANK_ANIMAL = { ear_tag: '', species: 'goat' as AnimalSpecies, breed: '', sex: '', age: '', live: '', yield: '47', basis: 'per_head' as 'per_head' | 'per_lb_live', price: '',
  photo: null as string | null, photoUri: null as string | null, path: 'custom_exempt' as 'custom_exempt' | 'usda_plant', butcher: true, live_pickup: true, description: '' };

function HerdManager({ farmId, animals }: { farmId: string; animals: Item[] }) {
  const { run, busy, error } = useAction();
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const [a, setA] = useState(BLANK_ANIMAL);
  const edit = (i?: Item) => {
    setEditing(i ? i.id : 'new');
    const x = i?.animal;
    setA(x ? { ear_tag: x.ear_tag, species: x.species, breed: x.breed, sex: x.sex ?? '', age: x.age_months != null ? String(x.age_months) : '', live: String(x.live_weight_lbs), yield: String(x.dressed_yield_pct),
      basis: x.price_basis, price: ((x.price_basis === 'per_lb_live' && x.price_per_lb_live_cents ? x.price_per_lb_live_cents : i!.unit_price_cents) / 100).toFixed(2), photo: null, photoUri: null,
      path: x.slaughter_path, butcher: x.allows_butcher_delivery, live_pickup: x.allows_live_pickup, description: i!.description ?? '' } : BLANK_ANIMAL);
  };
  const live = Number(a.live), yieldPct = Number(a.yield), price = Number(a.price);
  const headPrice = a.basis === 'per_lb_live' ? price * live : price;
  const valid = a.ear_tag.trim() && a.breed.trim() && live > 0 && price > 0 && yieldPct >= 30 && yieldPct <= 75 && (a.butcher || a.live_pickup);
  const shoot = async () => {
    const uri = await takePhoto(); if (!uri) return;
    const id = await run('photo', () => api.upload('livestock_photo', uri));
    if (id) setA((v) => ({ ...v, photo: id, photoUri: uri }));
  };
  const save = async () => {
    const body = { ear_tag: a.ear_tag.trim(), species: a.species, breed: a.breed.trim(), sex: a.sex.trim() || null, age_months: a.age ? Number(a.age) : null, live_weight_lbs: live,
      dressed_yield_pct: yieldPct, price_basis: a.basis, price_cents: Math.round(price * 100), photo_upload_id: a.photo, slaughter_path: a.path,
      allows_butcher_delivery: a.butcher, allows_live_pickup: a.live_pickup, description: a.description.trim() || null };
    const ok = await run('save-animal', () => (editing === 'new' ? api.post(`/api/farms/${farmId}/animals`, body) : api.put(`/api/animals/${editing}`, body)));
    if (ok !== undefined) setEditing(null);
  };
  const setStatus = (id: string, status: AnimalStatus) => run(`s${id}`, () => api.patch(`/api/animals/${id}`, { status }));
  return (
    <View style={{ gap: 12 }}>
      <Row style={{ justifyContent: 'space-between' }} wrap>
        <H3>🐐 Live herd · {animals.filter((x) => x.animal?.status === 'available').length} available</H3>
        <Button small title="+ List a live animal" onPress={() => edit()} />
      </Row>
      {error ? <Notice>{error}</Notice> : null}
      {editing ? (
        <Card>
          <H3>{editing === 'new' ? 'New live animal' : 'Edit animal'}</H3>
          <Row wrap>
            <Field label="Ear tag / lot ID" value={a.ear_tag} onChangeText={(v) => setA({ ...a, ear_tag: v })} placeholder="G-104" autoCapitalize="characters" maxLength={24} />
            <Field label="Breed" value={a.breed} onChangeText={(v) => setA({ ...a, breed: v })} placeholder="Boer Cross" />
            <Field label="Sex / class (optional)" value={a.sex} onChangeText={(v) => setA({ ...a, sex: v })} placeholder="Buckling" />
          </Row>
          <Row wrap>{SPECIES.map((x) => <Chip key={x} label={SPECIES_LABEL[x]} on={a.species === x} onPress={() => setA({ ...a, species: x })} />)}</Row>
          <Row wrap>
            <Field cream label="Live weight (lb)" value={a.live} onChangeText={(v) => setA({ ...a, live: v })} keyboardType="decimal-pad" />
            <Field label="Dressed yield %" value={a.yield} onChangeText={(v) => setA({ ...a, yield: v })} keyboardType="decimal-pad" />
            <Field label="Age (months, optional)" value={a.age} onChangeText={(v) => setA({ ...a, age: v })} keyboardType="number-pad" />
          </Row>
          <Row wrap><Chip label="Price per head" on={a.basis === 'per_head'} onPress={() => setA({ ...a, basis: 'per_head' })} /><Chip label="$ per lb live weight" on={a.basis === 'per_lb_live'} onPress={() => setA({ ...a, basis: 'per_lb_live' })} /></Row>
          <Field cream label={a.basis === 'per_head' ? 'Price per head ($)' : 'Price per lb live weight ($)'} value={a.price} onChangeText={(v) => setA({ ...a, price: v })} keyboardType="decimal-pad" />
          {live > 0 && price > 0 ? <P small muted>Buyers see {money(Math.round(headPrice * 100))} for this animal · ~{estimatedDressedLbs(live, yieldPct || 47)} lb dressed meat</P> : null}
          <Row wrap><Chip label="Custom-exempt butcher" on={a.path === 'custom_exempt'} onPress={() => setA({ ...a, path: 'custom_exempt' })} /><Chip label="USDA-inspected plant" on={a.path === 'usda_plant'} onPress={() => setA({ ...a, path: 'usda_plant' })} /></Row>
          <ToggleRow label="Offer butcher, chill & cold-chain delivery" value={a.butcher} onChange={(v) => setA({ ...a, butcher: v })} />
          <ToggleRow label="Offer live animal pickup (gig livestock hauler)" value={a.live_pickup} onChange={(v) => setA({ ...a, live_pickup: v })} />
          <Field label="Notes for buyers (optional)" value={a.description} onChangeText={(v) => setA({ ...a, description: v })} placeholder="Weaned on pasture and browse" />
          <Row wrap>
            <Button small variant="secondary" title={a.photo ? '📷 Photo added · retake' : '📷 Add a photo'} busy={busy === 'photo'} onPress={shoot} />
            {a.photoUri ? <Image source={{ uri: a.photoUri }} style={{ width: 56, height: 56, borderRadius: 8 }} /> : null}
          </Row>
          <Row><Button title="Save animal" busy={busy === 'save-animal'} disabled={!valid} onPress={save} /><Button variant="ghost" title="Cancel" onPress={() => setEditing(null)} /></Row>
        </Card>
      ) : null}
      {animals.length === 0 ? <Empty>No live animals listed. Add one so customers can pick theirs by ear tag.</Empty> : (
        <Grid min={260}>
          {animals.map((i) => {
            const x = i.animal!;
            const locked = !!x.reserved_order_id || x.status === 'sold';
            return (
              <Card key={i.id} tone={x.status === 'available' ? undefined : 'alt'}>
                <AnimalPhoto animal={x} size={90} />
                <Row style={{ justifyContent: 'space-between' }}><H3>#{x.ear_tag} {x.breed}</H3><AnimalStatusBadge status={x.status} /></Row>
                <P small muted>{[x.sex, ageLabel(x.age_months), `${x.live_weight_lbs} lb live`, `~${x.est_dressed_weight_lbs} lb dressed`].filter(Boolean).join(' · ')}</P>
                <P small>{animalPriceLabel(i)} · {x.slaughter_path === 'usda_plant' ? 'USDA plant' : 'Custom-exempt'}</P>
                {locked ? <P small muted>{x.status === 'sold' ? 'Sold' : 'Tied to a customer order'}: it moves with the order.</P> : (
                  <Segmented value={x.status} onChange={(v) => setStatus(i.id, v)} options={MANUAL_ANIMAL_STATUSES.map((st) => ({ value: st, label: ANIMAL_STATUS_LABEL[st] }))} />
                )}
                {x.status === 'available' ? <Row wrap><Button small variant="secondary" title="Edit" onPress={() => edit(i)} /><Button small variant="ghost" title="Archive" busy={busy === `a${i.id}`} onPress={() => run(`a${i.id}`, () => api.patch(`/api/items/${i.id}`, { archived: true }))} /></Row> : null}
              </Card>
            );
          })}
        </Grid>
      )}
    </View>
  );
}

// ---------------------------------------------------------------------------
const pad = (n: number) => String(n).padStart(2, '0');
const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function Shifts({ farmId, canPost }: { farmId: string; canPost: boolean }) {
  const { data } = useApi<Shift[]>(`/api/farms/${farmId}/shifts`);
  const { run, busy, error } = useAction();
  const [s, setS] = useState(() => ({ title: '', task_type: 'harvest' as Shift['task_type'], pay_type: 'hourly' as Shift['pay_type'], rate: '18.00', date: localDate(new Date(Date.now() + 86400_000)), start: '07:00', end: '11:00', crates: '', heavy: true, equipment: false, cooler: false, wps: false, water: false }));
  const [open, setOpen] = useState(false);
  const post = async () => {
    const start = new Date(`${s.date}T${s.start}:00`), end = new Date(`${s.date}T${s.end}:00`);
    const ok = await run('post', () => api.post(`/api/farms/${farmId}/shifts`, {
      title: s.title, task_type: s.task_type, pay_type: s.pay_type, rate_cents: Math.round(Number(s.rate) * 100), estimated_hours: Math.max(0.5, (end.getTime() - start.getTime()) / 3600_000),
      estimated_crates: s.crates ? Number(s.crates) : null, requires_heavy_lifting: s.heavy, requires_equipment: s.equipment, requires_cooler_vehicle: s.cooler, wps_confirmed: s.wps, water_shade_confirmed: s.water,
      start_time: start.toISOString(), end_time: end.toISOString(),
    }));
    if (ok !== undefined) setOpen(false);
  };
  const pendingApproval = (data ?? []).filter((x) => x.status === 'pending_approval');
  return (
    <View style={{ gap: 12 }}>
      <FarmInsightsCard farmId={farmId} />
      {canPost ? <VoiceCopilot role="farmer" farmId={farmId} /> : null}
      {!canPost ? <Notice tone="amber">Attest to the Worker Protection Standard (Compliance) before posting shifts.</Notice> : <Row><Button small title={open ? 'Close' : '+ Post a shift'} onPress={() => setOpen(!open)} /></Row>}
      {error ? <Notice>{error}</Notice> : null}
      {open ? (
        <Card>
          <H3>New shift</H3>
          <Field label="Title" value={s.title} onChangeText={(v) => setS({ ...s, title: v })} placeholder="Strawberry harvest & packing" />
          <Row wrap>{(Object.keys(TASK_LABEL) as Shift['task_type'][]).map((t) => <Chip key={t} label={TASK_LABEL[t]} on={s.task_type === t} onPress={() => setS({ ...s, task_type: t })} />)}</Row>
          <Row wrap><Chip label="Hourly" on={s.pay_type === 'hourly'} onPress={() => setS({ ...s, pay_type: 'hourly' })} /><Chip label="Per crate" on={s.pay_type === 'per_crate'} onPress={() => setS({ ...s, pay_type: 'per_crate' })} /></Row>
          <Row wrap>
            <Field label={s.pay_type === 'hourly' ? 'Pay per hour ($)' : 'Pay per crate ($)'} value={s.rate} onChangeText={(v) => setS({ ...s, rate: v })} keyboardType="decimal-pad" />
            {s.pay_type === 'per_crate' ? <Field label="Expected crates" value={s.crates} onChangeText={(v) => setS({ ...s, crates: v })} keyboardType="number-pad" /> : null}
          </Row>
          <Row wrap>
            <Field label="Date (YYYY-MM-DD)" value={s.date} onChangeText={(v) => setS({ ...s, date: v })} />
            <Field label="Start (HH:MM)" value={s.start} onChangeText={(v) => setS({ ...s, start: v })} />
            <Field label="End (HH:MM)" value={s.end} onChangeText={(v) => setS({ ...s, end: v })} />
          </Row>
          <ToggleRow label="Heavy lifting (50 lb)" value={s.heavy} onChange={(v) => setS({ ...s, heavy: v })} />
          <ToggleRow label="Operates equipment" hint="Tractor, harvester, forklift or skid steer. Only approved operators with the Trusted Worker badge can claim it." value={s.equipment} onChange={(v) => setS({ ...s, equipment: v })} />
          <ToggleRow label="Needs a cooler vehicle" value={s.cooler} onChange={(v) => setS({ ...s, cooler: v })} />
          <ToggleRow label="WPS safety training & clearance confirmed" value={s.wps} onChange={(v) => setS({ ...s, wps: v })} />
          <ToggleRow label="Water, shade and rest breaks provided" value={s.water} onChange={(v) => setS({ ...s, water: v })} />
          <P small muted>The farm is billed wages + 15% when you approve the timecard.</P>
          <Button title="Post shift" busy={busy === 'post'} disabled={!s.title || !s.wps || !s.water} onPress={post} />
        </Card>
      ) : null}
      {pendingApproval.length ? <H3>Timecards to approve</H3> : null}
      {pendingApproval.map((x) => <Timecard key={x.id} s={x} />)}
      <H3>All shifts</H3>
      {!data ? <Loading /> : data.length === 0 ? <Empty>No shifts posted.</Empty> : (
        <Grid min={320}>
          {data.filter((x) => x.status !== 'pending_approval').map((x) => (
            <Card key={x.id} tone={x.status === 'cancelled' ? 'alt' : undefined}>
              <Row style={{ justifyContent: 'space-between' }}><H3>{x.title}</H3><Badge tone={x.status === 'open' ? 'amber' : x.status === 'completed' ? 'green' : x.status === 'cancelled' ? 'red' : 'cold'}>{x.status.replace('_', ' ')}</Badge></Row>
              <P small muted>{timeRange(x.start_time, x.end_time)} · {money(x.rate_cents)}/{x.pay_type === 'hourly' ? 'hr' : 'crate'}</P>
              {x.worker_name ? <P small>👷 {x.worker_name}{x.timecard ? ` · clocked in ${x.timecard.clock_in_distance_m} m from pin` : ''}</P> : null}
              {x.total_worker_payout_cents != null ? <MoneyRow label="Paid to worker" value={money(x.total_worker_payout_cents)} /> : null}
              {x.worker_name && x.status !== 'cancelled' ? <Row wrap><ChatPanel shiftId={x.id} title="Message the worker" /></Row> : null}
              {['open', 'claimed'].includes(x.status) ? <Button small variant="ghost" title="Cancel shift" busy={busy === x.id} onPress={() => run(x.id, () => api.post(`/api/shifts/${x.id}/cancel`, { reason: 'Cancelled by the farm' }))} /> : null}
            </Card>
          ))}
        </Grid>
      )}
    </View>
  );
}

function Timecard({ s }: { s: Shift }) {
  const t = s.timecard!;
  const measured = Math.round(((Date.parse(t.clock_out_at!) - Date.parse(t.clock_in_at)) / 3600_000) * 100) / 100;
  const [hours, setHours] = useState(String(measured));
  const [crates, setCrates] = useState(String(t.crates_logged ?? ''));
  const [note, setNote] = useState('');
  const { run, busy, error } = useAction();
  const adjusted = s.pay_type === 'hourly' ? Number(hours) !== measured : Number(crates) !== (t.crates_logged ?? 0);
  const units = s.pay_type === 'hourly' ? Number(hours) : Number(crates);
  const wages = Math.round(units * s.rate_cents);
  return (
    <Card tone="warn">
      <H3>{s.title} · {s.worker_name}</H3>
      <P small>In {new Date(t.clock_in_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} ({t.clock_in_distance_m} m from pin) · Out {new Date(t.clock_out_at!).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} ({t.clock_out_distance_m} m)</P>
      {s.pay_type === 'hourly' ? <Field label={`Hours (GPS measured ${measured})`} value={hours} onChangeText={setHours} keyboardType="decimal-pad" /> : <Field label={`Crates (worker logged ${t.crates_logged ?? 0})`} value={crates} onChangeText={setCrates} keyboardType="number-pad" />}
      {adjusted ? <Field label="Reason for the adjustment (the worker sees this)" value={note} onChangeText={setNote} /> : null}
      <MoneyRow label="Worker wages" value={money(wages)} />
      <MoneyRow label="Platform fee (15%)" value={money(Math.round(wages * 0.15))} />
      <MoneyRow label="Billed to farm" value={money(wages + Math.round(wages * 0.15))} bold />
      {error ? <Notice>{error}</Notice> : null}
      <Button title="Approve & pay" busy={busy === 'approve'} disabled={adjusted && note.trim().length < 3}
        onPress={() => run('approve', () => api.post(`/api/shifts/${s.id}/approve`, s.pay_type === 'hourly' ? { hours: Number(hours), note: adjusted ? note : null } : { crates: Number(crates), note: adjusted ? note : null }))} />
    </Card>
  );
}
