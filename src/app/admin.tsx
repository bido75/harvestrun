import { useState } from 'react';
import { Image, Linking, View } from 'react-native';
import { AiConsole } from '@/components/ai';
import { Badge, Button, Card, Chip, Empty, Field, Grid, H1, H3, Loading, MoneyRow, Notice, P, Row, Screen, Segmented } from '@/components/ui';
import { api, newIdempotencyKey } from '@/lib/api';
import { ago, money, STATUS_LABEL } from '@/lib/format';
import { useAction } from '@/lib/hooks';
import { useApi } from '@/lib/use-api';

type Queues = {
  compliance: { id: string; farm_name: string; doc_type: string; inspection_number: string | null; upload_id: string | null; created_at: string }[];
  coolers: { user_id: string; full_name: string; vehicle_type: string; vehicle_description: string | null; cooler_upload_id: string | null; ai_verdict: string | null; ai_source: string | null; ai_warnings: string[] | null }[];
  labor: { user_id: string; full_name: string; vehicle_type: string }[];
  background: { user_id: string; full_name: string; email: string; vehicle_type: string; license_last4: string | null }[];
  disputes: { id: string; order_id: string | null; category: string; description: string; requested_refund_cents: number | null; reporter_name: string; farm_name: string | null;
    captured_amount_cents: number | null; refunded_amount_cents: number | null; status: string; created_at: string }[];
  selfies: { id: string; worker_id: string; upload_id: string; reason: string; created_at: string; full_name: string; completed_gigs: number; last_selfie_verified_at: string | null }[];
  incidents: { id: string; kind: string; status: string; order_id: string | null; shift_id: string | null; farm_address: string | null; notes: string | null; emergency_contact_notified: string | null;
    created_at: string; location: { lat: number; lng: number } | null; reporter_name: string; reporter_phone: string | null }[];
  strikes: { user_id: string; full_name: string; strike_count: number; is_online: boolean; rating: number | null; completed_gigs: number; redispatches_30d: number }[];
  batches: { id: string; status: string; driver_name: string | null; orders: number; total_miles: number; total_minutes: number; max_cold_chain_transit_min: number | null; total_payout_cents: number; vehicle_required: string; needs_cooler: boolean; created_at: string }[];
};
type Live = { orders: { id: string; status: string; farm_name: string; customer_name: string; driver_name: string | null; created_at: string; captured_amount_cents: number | null; authorized_amount_cents: number }[];
  shifts: { id: string; title: string; status: string; farm_name: string; worker_name: string | null; start_time: string }[];
  ledger: { platform_net_cents: number; owed_pending_cents: number; paid_out_cents: number }; failed_transfers: { id: string; kind: string; amount_cents: number; last_error: string }[] };

export default function Admin() {
  const [tab, setTab] = useState<'queues' | 'live' | 'users' | 'ai'>('queues');
  return (
    <Screen>
      <H1>Operations</H1>
      <Segmented value={tab} onChange={setTab} options={[{ value: 'queues', label: 'Review queues' }, { value: 'live', label: 'Live board' }, { value: 'users', label: 'Users' }, { value: 'ai', label: 'AI' }]} />
      {tab === 'queues' ? <ReviewQueues /> : tab === 'live' ? <LiveBoard /> : tab === 'ai' ? <AiConsole /> : <Users />}
    </Screen>
  );
}

const fileButton = (id: string | null) => (id ? <Button small variant="secondary" title="Open file" onPress={() => Linking.openURL(api.fileUrl(id))} /> : null);

function ReviewQueues() {
  const { data } = useApi<Queues>('/api/admin/queues');
  const { run, busy, error } = useAction();
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [refund, setRefund] = useState<Record<string, string>>({});
  if (!data) return <Loading />;
  const post = (k: string, action: string, body: object, idem = false) => run(k, () => api.post(`/api/admin/${action}`, body, idem ? newIdempotencyKey() : undefined));
  const total = data.compliance.length + data.coolers.length + data.labor.length + data.background.length + data.disputes.length + data.selfies.length + data.incidents.length;
  return (
    <View style={{ gap: 12 }}>
      {error ? <Notice>{error}</Notice> : null}
      {total === 0 ? <Empty>All queues are clear.</Empty> : null}
      {data.incidents.length ? <H3>🆘 Safety incidents</H3> : null}
      <Grid min={340}>
        {data.incidents.map((i) => (
          <Card key={i.id} tone="warn">
            <Row style={{ justifyContent: 'space-between' }}><H3>{i.kind.toUpperCase()} · {i.reporter_name}</H3><Badge tone={i.status === 'open' ? 'red' : 'amber'}>{i.status}</Badge></Row>
            <P small muted>{ago(i.created_at)}{i.farm_address ? ` · near ${i.farm_address}` : ''} · emergency contact: {i.emergency_contact_notified ?? 'n/a'}</P>
            {i.notes ? <P>{i.notes}</P> : null}
            <Row wrap>
              {i.location ? <Button small variant="secondary" title="📍 Open location" onPress={() => Linking.openURL(`https://www.google.com/maps/search/?api=1&query=${i.location!.lat},${i.location!.lng}`)} /> : null}
              {i.reporter_phone ? <Button small variant="secondary" title="📞 Call reporter" onPress={() => Linking.openURL(`tel:${i.reporter_phone}`)} /> : null}
              {i.status === 'open' ? <Button small title="Acknowledge" busy={busy === `ia${i.id}`} onPress={() => post(`ia${i.id}`, 'incident', { incident_id: i.id, action: 'acknowledge' })} /> : null}
            </Row>
            <Field label="Resolution note" value={notes[i.id] ?? ''} onChangeText={(v) => setNotes({ ...notes, [i.id]: v })} />
            <Button small variant="secondary" title="Resolve" busy={busy === `ir${i.id}`} disabled={!(notes[i.id]?.length >= 3)} onPress={() => post(`ir${i.id}`, 'incident', { incident_id: i.id, action: 'resolve', note: notes[i.id] })} />
          </Card>
        ))}
      </Grid>
      {data.selfies.length ? <H3>Selfie re-verification</H3> : null}
      <Grid min={300}>
        {data.selfies.map((s) => (
          <Card key={s.id}>
            <H3>{s.full_name}</H3>
            <P small muted>{s.reason.replace('_', ' ')} · {s.completed_gigs} gigs · last verified {s.last_selfie_verified_at ? ago(s.last_selfie_verified_at) : 'never'}</P>
            <Image source={{ uri: api.fileUrl(s.upload_id) }} style={{ width: '100%', height: 200, borderRadius: 8 }} resizeMode="contain" accessibilityLabel={`Selfie from ${s.full_name}`} />
            <P small muted>Compare with the photo ID from the background check.</P>
            <Row wrap>
              <Button small title="Approve" busy={busy === `sa${s.id}`} onPress={() => post(`sa${s.id}`, 'selfie-review', { check_id: s.id, approve: true })} />
              <Button small variant="danger" title="Reject" busy={busy === `sx${s.id}`} onPress={() => post(`sx${s.id}`, 'selfie-review', { check_id: s.id, approve: false, note: notes[s.id] || 'Face not clearly visible; retake in good light' })} />
            </Row>
          </Card>
        ))}
      </Grid>
      {data.disputes.length ? <H3>Disputes</H3> : null}
      <Grid min={340}>
        {data.disputes.map((d) => (
          <Card key={d.id} tone="warn">
            <Row style={{ justifyContent: 'space-between' }}><H3>{d.category.replace(/_/g, ' ')}</H3><Badge tone="amber">{d.status}</Badge></Row>
            <P small muted>{d.reporter_name} · {d.farm_name} · {ago(d.created_at)}</P>
            <P>{d.description}</P>
            {d.captured_amount_cents != null ? <MoneyRow label="Charged / already refunded" value={`${money(d.captured_amount_cents)} / ${money(d.refunded_amount_cents ?? 0)}`} /> : null}
            {d.requested_refund_cents ? <MoneyRow label="Customer asks" value={money(d.requested_refund_cents)} /> : null}
            <Field label="Resolution note" value={notes[d.id] ?? ''} onChangeText={(v) => setNotes({ ...notes, [d.id]: v })} />
            <Field label="Refund ($)" value={refund[d.id] ?? (d.requested_refund_cents ? (d.requested_refund_cents / 100).toFixed(2) : '')} onChangeText={(v) => setRefund({ ...refund, [d.id]: v })} keyboardType="decimal-pad" />
            <Row wrap>
              <Button small title="Refund" busy={busy === `r${d.id}`} disabled={!(notes[d.id]?.length >= 3)}
                onPress={() => post(`r${d.id}`, 'dispute-resolve', { dispute_id: d.id, outcome: 'resolved_refund', refund_cents: Math.round(Number(refund[d.id] ?? (d.requested_refund_cents ?? 0) / 100) * 100), note: notes[d.id] })} />
              <Button small variant="secondary" title="No action" busy={busy === `n${d.id}`} disabled={!(notes[d.id]?.length >= 3)} onPress={() => post(`n${d.id}`, 'dispute-resolve', { dispute_id: d.id, outcome: 'resolved_no_action', note: notes[d.id] })} />
              <Button small variant="ghost" title="Investigating" onPress={() => post(`i${d.id}`, 'dispute-resolve', { dispute_id: d.id, outcome: 'investigating', note: notes[d.id] || 'Looking into it' })} />
            </Row>
          </Card>
        ))}
      </Grid>
      {data.compliance.length ? <H3>Compliance documents</H3> : null}
      <Grid min={300}>
        {data.compliance.map((d) => (
          <Card key={d.id}>
            <H3>{d.farm_name}</H3>
            <P small>{d.doc_type.replace(/_/g, ' ')}{d.inspection_number ? ` · ${d.inspection_number}` : ''}</P>
            {d.upload_id ? <Image source={{ uri: api.fileUrl(d.upload_id) }} style={{ width: '100%', height: 160, borderRadius: 8 }} resizeMode="contain" /> : null}
            <Field label="Notes" value={notes[d.id] ?? ''} onChangeText={(v) => setNotes({ ...notes, [d.id]: v })} />
            <Row wrap>{fileButton(d.upload_id)}
              <Button small title="Approve" busy={busy === `a${d.id}`} onPress={() => post(`a${d.id}`, 'compliance-review', { doc_id: d.id, approve: true, notes: notes[d.id] || null })} />
              <Button small variant="danger" title="Reject" busy={busy === `x${d.id}`} onPress={() => post(`x${d.id}`, 'compliance-review', { doc_id: d.id, approve: false, notes: notes[d.id] || 'Document unreadable or expired' })} />
            </Row>
          </Card>
        ))}
      </Grid>
      {data.coolers.length || data.labor.length || data.background.length ? <H3>Gig worker verifications</H3> : null}
      <Grid min={300}>
        {data.background.map((w) => (
          <Card key={`b${w.user_id}`}>
            <H3>{w.full_name}</H3><P small>Background check · {w.email} · {w.vehicle_type} · DL …{w.license_last4 ?? '?'}</P>
            <Row><Button small title="Clear" onPress={() => post(`b${w.user_id}`, 'worker-review', { worker_id: w.user_id, field: 'background', decision: 'clear' })} />
              <Button small variant="danger" title="Consider" onPress={() => post(`b${w.user_id}`, 'worker-review', { worker_id: w.user_id, field: 'background', decision: 'consider' })} /></Row>
          </Card>
        ))}
        {data.coolers.map((w) => (
          <Card key={`c${w.user_id}`}>
            <H3>{w.full_name}</H3><P small>Insulated cooler · {w.vehicle_type} {w.vehicle_description ?? ''}</P>
            {w.cooler_upload_id ? <Image source={{ uri: api.fileUrl(w.cooler_upload_id) }} style={{ width: '100%', height: 160, borderRadius: 8 }} resizeMode="contain" /> : null}
            {w.ai_verdict ? <Badge tone={w.ai_verdict === 'approved' ? 'green' : w.ai_verdict === 'blocked' ? 'red' : 'amber'}>Gemma pre-screen: {w.ai_verdict.replace('_', ' ')}{w.ai_source === 'device' ? ' (on device)' : ''}</Badge> : <P small muted>No AI pre-screen</P>}
            {(w.ai_warnings ?? []).map((x, i) => <P key={i} small muted>• {x}</P>)}
            <Row><Button small title="Approve" onPress={() => post(`c${w.user_id}`, 'worker-review', { worker_id: w.user_id, field: 'cooler', decision: 'approved' })} />
              <Button small variant="danger" title="Reject" onPress={() => post(`c${w.user_id}`, 'worker-review', { worker_id: w.user_id, field: 'cooler', decision: 'rejected' })} /></Row>
          </Card>
        ))}
        {data.labor.map((w) => (
          <Card key={`l${w.user_id}`}>
            <H3>{w.full_name}</H3><P small>Farm Labor readiness</P>
            <Row><Button small title="Approve" onPress={() => post(`l${w.user_id}`, 'worker-review', { worker_id: w.user_id, field: 'labor', decision: 'approved' })} />
              <Button small variant="danger" title="Reject" onPress={() => post(`l${w.user_id}`, 'worker-review', { worker_id: w.user_id, field: 'labor', decision: 'rejected' })} /></Row>
          </Card>
        ))}
      </Grid>
      {data.strikes.length ? <H3>Strikes (auto re-dispatches)</H3> : null}
      <Grid min={300}>
        {data.strikes.map((w) => (
          <Card key={`s${w.user_id}`}>
            <Row style={{ justifyContent: 'space-between' }}><H3>{w.full_name}</H3><Badge tone={w.strike_count >= 3 ? 'red' : 'amber'}>{w.strike_count} strike{w.strike_count === 1 ? '' : 's'}</Badge></Row>
            <P small muted>{w.redispatches_30d} re-dispatches in 30 days · {w.completed_gigs} gigs · ★ {w.rating ?? '–'} · {w.is_online ? 'online' : 'offline'}</P>
            <Button small variant="secondary" title="Clear strikes" busy={busy === `k${w.user_id}`} onPress={() => post(`k${w.user_id}`, 'strikes', { worker_id: w.user_id, strike_count: 0, note: 'Cleared by moderator' })} />
          </Card>
        ))}
      </Grid>
      <Row style={{ justifyContent: 'space-between' }} wrap>
        <H3>Batch routes</H3>
        <Row wrap>
          <Button small variant="secondary" title="Re-plan routes" busy={busy === 'opt'} onPress={() => post('opt', 'optimize-batches', { replan: true })} />
          <Button small variant="ghost" title="Run watchdog now" busy={busy === 'wd'} onPress={() => post('wd', 'run-watchdog', {})} />
        </Row>
      </Row>
      {data.batches.length === 0 ? <P small muted>No routes forming or on the road.</P> : (
        <Grid min={300}>
          {data.batches.map((b) => (
            <Card key={b.id} tone={b.needs_cooler ? 'cold' : undefined}>
              <Row style={{ justifyContent: 'space-between' }}><H3>{b.orders}-stop route</H3><Badge tone="gray">{b.status}</Badge></Row>
              <P small muted>{b.total_miles} mi · ~{b.total_minutes} min · {money(b.total_payout_cents)} · {b.vehicle_required.replace('_', ' ')}{b.max_cold_chain_transit_min != null ? ` · cold leg ${b.max_cold_chain_transit_min} min` : ''}</P>
              <P small>{b.driver_name ? `🚚 ${b.driver_name}` : 'Unclaimed'} · {ago(b.created_at)}</P>
            </Card>
          ))}
        </Grid>
      )}
    </View>
  );
}

function LiveBoard() {
  const { data } = useApi<Live>('/api/admin/live');
  const { run, busy, error } = useAction();
  const [amount, setAmount] = useState<Record<string, string>>({});
  if (!data) return <Loading />;
  return (
    <View style={{ gap: 12 }}>
      <Row wrap>
        <Card><P small muted>Platform net, 30 days</P><H3>{money(data.ledger.platform_net_cents)}</H3></Card>
        <Card><P small muted>Owed, pending</P><H3>{money(data.ledger.owed_pending_cents)}</H3></Card>
        <Card><P small muted>Paid out</P><H3>{money(data.ledger.paid_out_cents)}</H3></Card>
      </Row>
      {data.failed_transfers.length ? <Notice tone="amber">{data.failed_transfers.length} payout(s) waiting: {data.failed_transfers[0].last_error}</Notice> : null}
      {error ? <Notice>{error}</Notice> : null}
      <H3>Orders</H3>
      <Grid min={300}>
        {data.orders.map((o) => (
          <Card key={o.id}>
            <Row style={{ justifyContent: 'space-between' }}><P style={{ fontWeight: '700' }}>{o.farm_name} → {o.customer_name}</P><Badge tone="gray">{STATUS_LABEL[o.status as keyof typeof STATUS_LABEL] ?? o.status}</Badge></Row>
            <P small muted>{o.driver_name ? `🚚 ${o.driver_name} · ` : ''}{ago(o.created_at)} · {money(o.captured_amount_cents ?? o.authorized_amount_cents)}</P>
            <Row wrap>
              {['pending', 'preparing', 'ready_for_pickup'].includes(o.status) ? <Button small variant="ghost" title="Cancel" busy={busy === `c${o.id}`} onPress={() => run(`c${o.id}`, () => api.post(`/api/orders/${o.id}/cancel`, { reason: 'Cancelled by HarvestRun support' }))} /> : null}
              {o.captured_amount_cents != null ? (
                <>
                  <Field label="Refund $" value={amount[o.id] ?? ''} onChangeText={(v) => setAmount({ ...amount, [o.id]: v })} keyboardType="decimal-pad" />
                  <Button small variant="secondary" title="Refund" busy={busy === `r${o.id}`} disabled={!(Number(amount[o.id]) > 0)}
                    onPress={() => run(`r${o.id}`, () => api.post('/api/admin/refund', { order_id: o.id, amount_cents: Math.round(Number(amount[o.id]) * 100), reason: 'Support refund' }, newIdempotencyKey()))} />
                </>
              ) : null}
            </Row>
          </Card>
        ))}
      </Grid>
      <H3>Shifts</H3>
      <Grid min={300}>{data.shifts.map((s) => <Card key={s.id}><P style={{ fontWeight: '700' }}>{s.title} · {s.farm_name}</P><P small muted>{s.status} · {s.worker_name ?? 'unclaimed'} · {new Date(s.start_time).toLocaleString()}</P></Card>)}</Grid>
    </View>
  );
}

function Users() {
  const [q, setQ] = useState('');
  const { data } = useApi<{ id: string; email: string; full_name: string; is_suspended: boolean; roles: string[] }[]>(`/api/admin/users?q=${encodeURIComponent(q)}`);
  const { run, busy } = useAction();
  return (
    <View style={{ gap: 12 }}>
      <Field label="Search by name or email" value={q} onChangeText={setQ} autoCapitalize="none" />
      {!data ? <Loading /> : data.map((u) => (
        <Card key={u.id}>
          <Row style={{ justifyContent: 'space-between' }} wrap>
            <View><P style={{ fontWeight: '700' }}>{u.full_name}</P><P small muted>{u.email}</P></View>
            <Row wrap>{u.roles.filter(Boolean).map((r) => <Chip key={r} label={r} on={false} onPress={() => {}} />)}</Row>
            <Button small variant={u.is_suspended ? 'secondary' : 'danger'} title={u.is_suspended ? 'Reinstate' : 'Suspend'} busy={busy === u.id}
              onPress={() => run(u.id, () => api.post('/api/admin/suspend', { user_id: u.id, suspended: !u.is_suspended }))} />
          </Row>
        </Card>
      ))}
    </View>
  );
}
