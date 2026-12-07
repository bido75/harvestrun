import { useState, type ReactNode } from 'react';
import { Linking, View } from 'react-native';
import { DispatchMap } from '@/components/admin/dispatch-map';
import { Feedback, ReasonPicker, Stat, pretty, useAdminAction } from '@/components/admin/shell';
import { Badge, Button, Card, Chip, Empty, Field, Grid, H3, Loading, P, Row } from '@/components/ui';
import { api } from '@/lib/api';
import { ago, MODE_LABEL, STATUS_LABEL } from '@/lib/format';
import { useApi } from '@/lib/use-api';

type Pt = { lat: number; lng: number };
type Order = { id: string; order_number: number; status: string; mode: string; driver_id: string | null; driver_name: string | null; farm_name: string; customer_name: string;
  farm_location: Pt; driver_location: Pt | null; location_updated_at: string | null; created_at: string; requires_cold_chain: boolean; redispatch_count: number; sla: string[] };
type Shift = { id: string; title: string; status: string; start_time: string; end_time: string; worker_id: string | null; worker_name: string | null; farm_name: string; farm_location: Pt;
  clock_in_at: string | null; geofence_override_reason: string | null; sla: string[] };
type Board = { orders: Order[]; shifts: Shift[]; drivers: { user_id: string; full_name: string; vehicle_type: string; has_insulated_cooler: boolean; location: Pt; location_updated_at: string; driving_suspended: boolean }[];
  incidents: { id: string; kind: string; status: string; notes: string | null; created_at: string; reporter_name: string; reporter_phone: string | null; location: Pt | null; farm_address: string | null }[];
  summary: { express: number; batch: number; hybrid: number; shifts_live: number; warnings: number; sos_open: number } };

const SLA_LABEL: Record<string, string> = { late_prep: 'Late prep', stalled_gps: 'Driver GPS stalled', unclaimed_urgent: 'Unclaimed, starts < 2 h' };

export default function AdminDispatch() {
  const { data } = useApi<Board>('/api/admin/dispatch', 10_000);
  const [mode, setMode] = useState<'all' | 'express_delivery' | 'scheduled_batch' | 'hybrid_pick_deliver' | 'warnings'>('all');
  if (!data) return <Loading />;
  const farms = new Map<string, { id: string; name: string; at: Pt }>();
  for (const o of data.orders) farms.set(o.farm_name, { id: o.farm_name, name: o.farm_name, at: o.farm_location });
  for (const s of data.shifts) farms.set(s.farm_name, { id: s.farm_name, name: s.farm_name, at: s.farm_location });
  const stalled = new Set(data.orders.filter((o) => o.sla.includes('stalled_gps')).map((o) => o.driver_id));
  const orders = data.orders.filter((o) => mode === 'all' || (mode === 'warnings' ? o.sla.length : o.mode === mode));
  return (
    <View style={{ gap: 12 }}>
      <Row wrap>
        <Stat label="Express" value={data.summary.express} /><Stat label="Scheduled batch" value={data.summary.batch} /><Stat label="Pick & deliver" value={data.summary.hybrid} />
        <Stat label="Farm shifts live" value={data.summary.shifts_live} /><Stat label="SLA warnings" value={data.summary.warnings} tone={data.summary.warnings ? 'warn' : undefined} />
        <Stat label="Open SOS" value={data.summary.sos_open} tone={data.summary.sos_open ? 'warn' : undefined} />
      </Row>
      {data.incidents.length ? <H3>🆘 Rural safety alerts</H3> : null}
      <Grid min={320}>{data.incidents.map((i) => <Incident key={i.id} i={i} />)}</Grid>
      <Card>
        <DispatchMap data={{
          farms: [...farms.values()],
          drivers: data.drivers.map((d) => ({ id: d.user_id, name: d.full_name, at: d.location, stalled: stalled.has(d.user_id) })),
          links: data.orders.filter((o) => o.driver_location).map((o) => ({ from: o.driver_location!, to: o.farm_location, warn: o.sla.length > 0 })),
          sos: data.incidents.filter((i) => i.location).map((i) => ({ id: i.id, at: i.location! })),
        }} />
      </Card>
      <Row wrap>{(['all', 'warnings', 'express_delivery', 'scheduled_batch', 'hybrid_pick_deliver'] as const).map((m) => (
        <Chip key={m} label={m === 'all' ? 'All orders' : m === 'warnings' ? 'SLA warnings' : MODE_LABEL[m as keyof typeof MODE_LABEL] ?? pretty(m)} on={mode === m} onPress={() => setMode(m)} />
      ))}</Row>
      {orders.length === 0 ? <Empty>No active orders.</Empty> : <Grid min={340}>{orders.map((o) => <OrderCard key={o.id} o={o} drivers={data.drivers} />)}</Grid>}
      <H3>Farm shifts</H3>
      {data.shifts.length === 0 ? <Empty>No live or upcoming shifts.</Empty> : <Grid min={340}>{data.shifts.map((s) => <ShiftCard key={s.id} s={s} />)}</Grid>}
    </View>
  );
}

function Override({ children, onSubmit, label, danger, needsNote }: { children?: ReactNode; onSubmit: (reason: string, note: string) => void; label: string; danger?: boolean; needsNote?: boolean; }) {
  const [reason, setReason] = useState<string | null>(null);
  const [note, setNote] = useState('');
  return (
    <View style={{ gap: 6 }}>
      {children}
      <ReasonPicker group="dispatch_override" value={reason} onChange={setReason} />
      <Field label={needsNote ? 'What did you confirm? (required)' : 'Note (optional)'} value={note} onChangeText={setNote} />
      <Button small variant={danger ? 'danger' : 'primary'} title={label} disabled={!reason || (needsNote && note.trim().length < 5)} onPress={() => onSubmit(reason!, note)} />
    </View>
  );
}

function OrderCard({ o, drivers }: { o: Order; drivers: Board['drivers'] }) {
  const { run, busy, error, notice } = useAdminAction();
  const [panel, setPanel] = useState<'assign' | 'requeue' | 'cancel' | null>(null);
  const [worker, setWorker] = useState<string | null>(null);
  const movable = ['pending', 'preparing', 'ready_for_pickup'].includes(o.status);
  return (
    <Card tone={o.sla.length ? 'warn' : o.requires_cold_chain ? 'cold' : undefined}>
      <Row style={{ justifyContent: 'space-between' }}><P style={{ fontWeight: '700' }}>#{o.order_number} · {o.farm_name} → {o.customer_name}</P><Badge tone="gray">{STATUS_LABEL[o.status as keyof typeof STATUS_LABEL] ?? o.status}</Badge></Row>
      <P small muted>{MODE_LABEL[o.mode as keyof typeof MODE_LABEL] ?? pretty(o.mode)} · {o.driver_name ? `🚚 ${o.driver_name}` : 'unassigned'}{o.location_updated_at ? ` · GPS ${ago(o.location_updated_at)}` : ''} · {ago(o.created_at)}{o.redispatch_count ? ` · re-dispatched ${o.redispatch_count}×` : ''}</P>
      {o.sla.length ? <Row wrap>{o.sla.map((s) => <Badge key={s} tone="red">{SLA_LABEL[s] ?? s}</Badge>)}</Row> : null}
      {movable ? <Row wrap>
        <Chip label="Force assign" on={panel === 'assign'} onPress={() => setPanel(panel === 'assign' ? null : 'assign')} />
        {o.driver_id ? <Chip label="Unassign / re-queue" on={panel === 'requeue'} onPress={() => setPanel(panel === 'requeue' ? null : 'requeue')} /> : null}
        <Chip label="Cancel order" on={panel === 'cancel'} onPress={() => setPanel(panel === 'cancel' ? null : 'cancel')} />
      </Row> : null}
      {panel === 'assign' ? (
        <Override label="Assign driver" onSubmit={(reason_code, note) => worker && run('assign', () => api.post('/api/admin/order-assign', { order_id: o.id, worker_id: worker, reason_code, note: note || null }), 'Driver assigned')}>
          <P small muted>Online drivers (eligibility is re-checked: background, cooler, vehicle, driving lockout)</P>
          <Row wrap>{drivers.filter((d) => !d.driving_suspended && (!o.requires_cold_chain || d.has_insulated_cooler)).map((d) => <Chip key={d.user_id} label={`${d.full_name} · ${pretty(d.vehicle_type)}`} on={worker === d.user_id} onPress={() => setWorker(d.user_id)} />)}</Row>
        </Override>
      ) : panel === 'requeue' ? (
        <Override label="Re-queue with priority (no strike)" onSubmit={(reason_code, note) => run('rq', () => api.post('/api/admin/order-requeue', { order_id: o.id, reason_code, note: note || null }), 'Back on the board')} />
      ) : panel === 'cancel' ? (
        <Override danger label="Cancel and refund" onSubmit={(reason_code, note) => run('cx', () => api.post('/api/admin/order-cancel', { order_id: o.id, reason_code, note: note || null }), 'Order cancelled')} />
      ) : null}
      {busy ? <P small muted>Working…</P> : null}
      <Feedback error={error} notice={notice} />
    </Card>
  );
}

function ShiftCard({ s }: { s: Shift }) {
  const { run, error, notice } = useAdminAction();
  const [panel, setPanel] = useState<'in' | 'out' | 'unassign' | null>(null);
  return (
    <Card tone={s.sla.length ? 'warn' : undefined}>
      <Row style={{ justifyContent: 'space-between' }}><P style={{ fontWeight: '700' }}>{s.title} · {s.farm_name}</P><Badge tone="gray">{pretty(s.status)}</Badge></Row>
      <P small muted>{s.worker_name ?? 'unclaimed'} · {new Date(s.start_time).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}{s.clock_in_at ? ` · in ${ago(s.clock_in_at)}` : ''}</P>
      {s.geofence_override_reason ? <Badge tone="amber">Geofence override: {s.geofence_override_reason}</Badge> : null}
      {s.sla.length ? <Row wrap>{s.sla.map((x) => <Badge key={x} tone="red">{SLA_LABEL[x] ?? x}</Badge>)}</Row> : null}
      <Row wrap>
        {s.status === 'claimed' ? <Chip label="Override geofence clock-in" on={panel === 'in'} onPress={() => setPanel(panel === 'in' ? null : 'in')} /> : null}
        {s.status === 'in_progress' ? <Chip label="Override geofence clock-out" on={panel === 'out'} onPress={() => setPanel(panel === 'out' ? null : 'out')} /> : null}
        {s.status === 'claimed' ? <Chip label="Unassign worker" on={panel === 'unassign'} onPress={() => setPanel(panel === 'unassign' ? null : 'unassign')} /> : null}
      </Row>
      {panel === 'in' || panel === 'out' ? (
        <Override needsNote label={panel === 'in' ? 'Record clock-in' : 'Record clock-out'}
          onSubmit={(reason_code, note) => run(panel, () => api.post('/api/admin/geofence-override', { shift_id: s.id, event: panel === 'in' ? 'clock_in' : 'clock_out', reason_code, note }), 'Recorded with audit reason')}>
          <P small muted>Use when rural GPS drift puts an on-site worker outside the 200 m fence. Confirm with the farm first.</P>
        </Override>
      ) : panel === 'unassign' ? (
        <Override label="Unassign and reopen" onSubmit={(reason_code, note) => run('un', () => api.post('/api/admin/shift-assign', { shift_id: s.id, worker_id: null, reason_code, note: note || null }), 'Shift reopened')} />
      ) : null}
      <Feedback error={error} notice={notice} />
    </Card>
  );
}

function Incident({ i }: { i: Board['incidents'][number] }) {
  const { run, busy, error } = useAdminAction();
  const [note, setNote] = useState('');
  return (
    <Card tone="warn">
      <Row style={{ justifyContent: 'space-between' }}><H3>{i.kind.toUpperCase()} · {i.reporter_name}</H3><Badge tone={i.status === 'open' ? 'red' : 'amber'}>{i.status}</Badge></Row>
      <P small muted>{ago(i.created_at)}{i.farm_address ? ` · near ${i.farm_address}` : ''}</P>
      {i.notes ? <P>{i.notes}</P> : null}
      <Row wrap>
        {i.location ? <Button small variant="secondary" title="📍 Location" onPress={() => Linking.openURL(`https://www.google.com/maps/search/?api=1&query=${i.location!.lat},${i.location!.lng}`)} /> : null}
        {i.reporter_phone ? <Button small variant="secondary" title="📞 Call" onPress={() => Linking.openURL(`tel:${i.reporter_phone}`)} /> : null}
        {i.status === 'open' ? <Button small title="Acknowledge" busy={busy === 'ack'} onPress={() => run('ack', () => api.post('/api/admin/incident', { incident_id: i.id, action: 'acknowledge' }))} /> : null}
      </Row>
      <Field label="Resolution note" value={note} onChangeText={setNote} />
      <Button small variant="secondary" title="Resolve" disabled={note.length < 3} busy={busy === 'res'} onPress={() => run('res', () => api.post('/api/admin/incident', { incident_id: i.id, action: 'resolve', note }))} />
      <Feedback error={error} />
    </Card>
  );
}
