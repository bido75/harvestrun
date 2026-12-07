import { ChatPanel } from '@/components/chat';
import { RateCard } from '@/components/safety';
import { router } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';
import QRCode from 'react-native-qrcode-svg';
import { DeviceAiCard, FarmInsightsCard, VoiceCopilot } from '@/components/ai';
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
      <Segmented value={tab} onChange={setTab} options={[{ value: 'orders', label: 'Orders' }, { value: 'inventory', label: 'Inventory' }, { value: 'shifts', label: 'Shifts' }, { value: 'payouts', label: 'Payouts' }]} />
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
  const [qr, setQr] = useState<string | null>(null);
  const [subFor, setSubFor] = useState<string | null>(null);
  const variable = o.items.filter((i) => i.is_variable_weight);
  const post = (action: string, body: object = {}) => run(action, () => api.post(`/api/orders/${o.id}/${action}`, body));
  const showQr = async () => { const d = await run('qr', () => api.get<Order>(`/api/orders/${o.id}`)); if (d?.pickup_qr_token) setQr(d.pickup_qr_token); };
  return (
    <Card tone={o.requires_cold_chain ? 'cold' : undefined}>
      <Row style={{ justifyContent: 'space-between' }}>
        <H3>{o.order_number ? `#${o.order_number} · ` : ''}{o.customer_name}</H3>
        <Badge tone={o.status === 'cancelled' ? 'red' : o.status === 'delivered' ? 'green' : 'amber'}>{STATUS_LABEL[o.status as keyof typeof STATUS_LABEL] ?? o.status}</Badge>
      </Row>
      <P small muted>{MODE_LABEL[o.mode]}{o.scheduled_window_start ? ` · ${timeRange(o.scheduled_window_start, o.scheduled_window_end!)}` : ''} · {new Date(o.created_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</P>
      {o.requires_cold_chain ? <Badge tone="cold">❄️ Keep ≤ 40°F · driver must log temp</Badge> : null}
      {o.items.map((i) => (
        <View key={i.id}>
          <MoneyRow label={`${i.emoji ?? ''} ${i.name} × ${i.quantity}${i.is_variable_weight ? ` · est ${i.estimated_weight_lbs} lb` : ''}`} value={money(i.final_line_total_cents)} />
          {i.is_variable_weight && ['pending', 'preparing'].includes(o.status) ? (
            <Field label={`Final weight (lb) · ${money(i.unit_price_cents)}/lb`} value={weights[i.id] ?? ''} keyboardType="decimal-pad" onChangeText={(v) => setWeights({ ...weights, [i.id]: v })} />
          ) : i.final_weight_lbs ? <P small muted>Weighed {i.final_weight_lbs} lb</P> : null}
          {i.substitution_status === 'proposed' ? <Badge tone="amber">Waiting for the customer (10 min)</Badge>
            : i.substitution_status === 'approved' ? <P small muted>✓ Change approved{i.substitute_name ? `: ${i.substitute_name}` : ''}</P>
            : i.substitution_status === 'rejected_refunded' ? <P small muted>Refunded to the customer: leave it out</P>
            : ['pending', 'preparing'].includes(o.status) ? (subFor === i.id ? <SubstitutionEditor order={o} line={i} onDone={() => setSubFor(null)} /> : <Button small variant="ghost" title="Out of stock or short?" onPress={() => setSubFor(i.id)} />)
            : null}
        </View>
      ))}
      <Divider />
      {o.captured_amount_cents != null ? <MoneyRow label="Charged" value={money(o.captured_amount_cents)} bold /> : <MoneyRow label="Card hold" value={money(o.authorized_amount_cents)} />}
      {o.driver_name ? <P small>🚚 {o.driver_name}{o.status === 'ready_for_pickup' && o.eta_minutes != null ? ` · ~${o.eta_minutes} min away` : ''}</P> : ['pending', 'preparing', 'ready_for_pickup'].includes(o.status) ? <P small muted>Waiting for a driver to claim</P> : null}
      {error ? <Notice>{error}</Notice> : null}
      <Row wrap>
        {o.status === 'pending' ? <Button small title="Start preparing" busy={busy === 'start-prep'} onPress={() => post('start-prep')} /> : null}
        {['pending', 'preparing'].includes(o.status) ? (
          <Button small title={variable.length ? 'Weigh, charge & mark ready' : 'Charge & mark ready'} busy={busy === 'ready'}
            disabled={variable.some((i) => !(Number(weights[i.id]) > 0))}
            onPress={() => post('ready', { weights: variable.map((i) => ({ order_item_id: i.id, final_weight_lbs: Number(weights[i.id]) })) })} />
        ) : null}
        {o.status === 'ready_for_pickup' ? <Button small variant="secondary" title={qr ? 'Hide pickup QR' : 'Show pickup QR'} busy={busy === 'qr'} onPress={() => (qr ? setQr(null) : showQr())} /> : null}
        {['pending', 'preparing', 'ready_for_pickup'].includes(o.status) ? <Button small variant="ghost" title="Cancel & refund" busy={busy === 'cancel'} onPress={() => post('cancel', { reason: 'Cancelled by the farm' })} /> : null}
      </Row>
      {qr ? (
        <View style={{ alignItems: 'center', padding: 12, backgroundColor: '#fff', borderRadius: 12, gap: 6 }}>
          <QRCode value={qr} size={200} />
          <P small muted>Driver scans this at pickup. Code: {qr.slice(0, 6)}…</P>
        </View>
      ) : null}
      {o.status !== 'cancelled' ? <Row wrap><ChatPanel orderId={o.id} title="Message customer or driver" /></Row> : null}
      {o.status === 'delivered' ? <RateCard orderId={o.id} targets={o.driver_id ? ['worker', 'customer'] : ['customer']} existing={o.my_reviews ?? []} /> : null}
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
      <Row><Button small title="+ Add item" onPress={() => edit()} /></Row>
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
        {farm.items.map((i) => (
          <Card key={i.id} tone={i.is_available ? undefined : 'alt'}>
            <Row style={{ justifyContent: 'space-between' }}><H3>{i.emoji} {i.name}</H3>{i.is_available ? <Badge>Live</Badge> : <Badge tone="gray">Paused</Badge>}</Row>
            <P small muted>{money(i.unit_price_cents)} / {i.unit}{i.is_variable_weight ? ` · ~${i.estimated_weight_lbs} lb` : ''} · prep {i.prep_lead_minutes} min</P>
            <Row wrap>
              <Button small variant="secondary" title="−" onPress={() => patch(i.id, { stock_quantity: Math.max(0, i.stock_quantity - 1) })} />
              <P style={{ fontWeight: '700' }}>{i.stock_quantity} in stock</P>
              <Button small variant="secondary" title="+" onPress={() => patch(i.id, { stock_quantity: i.stock_quantity + 1 })} />
            </Row>
            <Row wrap>
              <Button small variant="secondary" title={i.is_available ? 'Pause' : 'Resume'} busy={busy === `p${i.id}`} onPress={() => patch(i.id, { is_available: !i.is_available })} />
              <Button small variant="secondary" title="Edit" onPress={() => edit(i)} />
              <Button small variant="ghost" title="Archive" onPress={() => patch(i.id, { archived: true })} />
            </Row>
          </Card>
        ))}
      </Grid>
    </View>
  );
}

// ---------------------------------------------------------------------------
const pad = (n: number) => String(n).padStart(2, '0');
const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function Shifts({ farmId, canPost }: { farmId: string; canPost: boolean }) {
  const { data } = useApi<Shift[]>(`/api/farms/${farmId}/shifts`);
  const { run, busy, error } = useAction();
  const [s, setS] = useState(() => ({ title: '', task_type: 'harvest' as Shift['task_type'], pay_type: 'hourly' as Shift['pay_type'], rate: '18.00', date: localDate(new Date(Date.now() + 86400_000)), start: '07:00', end: '11:00', crates: '', heavy: true, cooler: false, wps: false, water: false }));
  const [open, setOpen] = useState(false);
  const post = async () => {
    const start = new Date(`${s.date}T${s.start}:00`), end = new Date(`${s.date}T${s.end}:00`);
    const ok = await run('post', () => api.post(`/api/farms/${farmId}/shifts`, {
      title: s.title, task_type: s.task_type, pay_type: s.pay_type, rate_cents: Math.round(Number(s.rate) * 100), estimated_hours: Math.max(0.5, (end.getTime() - start.getTime()) / 3600_000),
      estimated_crates: s.crates ? Number(s.crates) : null, requires_heavy_lifting: s.heavy, requires_cooler_vehicle: s.cooler, wps_confirmed: s.wps, water_shade_confirmed: s.water,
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
