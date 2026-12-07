import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { Image, View } from 'react-native';
import { DeviceAiCard, PickupInspection, VoiceCopilot } from '@/components/ai';
import { NotificationsCard } from '@/components/notifications';
import { QrScanner } from '@/components/qr-scanner';
import { ChatPanel } from '@/components/chat';
import { RateCard, SelfieCheck, SosButton } from '@/components/safety';
import { Badge, Button, Card, Columns, Empty, Field, Grid, H1, H3, Loading, Notice, P, Row, Screen, Segmented, ToggleRow } from '@/components/ui';
import { WalletCard } from '@/components/wallet-card';
import { api } from '@/lib/api';
import { startBackgroundTrip, stopBackgroundTrip } from '@/lib/background-location';
import { currentFix, openNavigation, takePhoto, watchFix } from '@/lib/device';
import { MODE_LABEL, TASK_LABEL, money, timeRange } from '@/lib/format';
import { useAction } from '@/lib/hooks';
import { useSession } from '@/lib/session';
import type { Order, Point, Shift } from '@/lib/types';
import { useApi } from '@/lib/use-api';

type Gig = { id: string; status: string; mode: keyof typeof MODE_LABEL; requires_cold_chain: boolean; total_estimated_weight_lbs: number; distance_miles: number; farm_name: string; farm_address: string;
  farm_location: Point; miles_to_farm: number | null; delivery_area: string; payout_cents: number; tip_cents: number; blocked_reason: string | null; ready_at: string | null };
type Feed = { online: boolean; origin: Point | null; available: Gig[]; active: { id: string; status: string; claim_expires_at: string | null; claim_acknowledged_at: string | null; farm_name: string }[];
  recent: { id: string; order_number: number; farm_name: string; delivered_at: string; my_reviews: { target_type: string; rating: number }[] }[] };
type Stop = { kind: 'pickup' | 'dropoff'; order_id: string; order_number: number; farm_name: string; area: string | null; perishability: number; cold_chain: boolean };
type Route = { id: string; status: string; optimized_stops: Stop[]; order_ids: string[]; total_miles: number; total_minutes: number; max_cold_chain_transit_min: number | null;
  total_payout_cents: number; total_weight_lbs: number; vehicle_required: string; needs_cooler: boolean; scheduled_window_start: string | null; scheduled_window_end: string | null; blocked_reason?: string | null };

export default function WorkerApp() {
  const { me, reloadMe } = useSession();
  const [tab, setTab] = useState<'gigs' | 'routes' | 'shifts' | 'earnings'>('gigs');
  const ob = me?.onboarding.gig_worker;
  if (!ob) return <Screen><Loading /></Screen>;
  if (!ob.complete) return <Screen><Notice tone="amber">Finish vehicle, agreement, background check and payouts to start taking gigs.</Notice><Button title="Continue setup" onPress={() => router.push({ pathname: '/onboarding', params: { role: 'gig_worker' } })} /></Screen>;
  return (
    <Screen>
      <Row style={{ justifyContent: 'space-between' }} wrap>
        <H1>Hi {me!.user.full_name.split(' ')[0]}</H1>
        <Row wrap gap={6}>
          <Badge tone="gray">{ob.profile?.vehicle_type.replace('_', ' ')}</Badge>
          {ob.profile?.has_insulated_cooler ? <Badge tone="cold">❄️ Cooler verified</Badge> : null}
          {ob.profile?.farm_labor_approved ? <Badge>🌾 Farm Labor</Badge> : null}
          <Badge tone="amber">★ {ob.profile?.rating} ({ob.profile?.rating_count})</Badge>
        </Row>
      </Row>
      <SelfieCheck />
      <DeviceAiCard />
      <OnlineToggle online={!!ob.profile?.is_online} onChange={reloadMe} />
      <Segmented value={tab} onChange={setTab} options={[{ value: 'gigs', label: 'Deliveries' }, { value: 'routes', label: 'Batch routes' }, { value: 'shifts', label: 'Farm shifts' }, { value: 'earnings', label: 'Earnings' }]} />
      {tab === 'gigs' ? <Gigs /> : null}
      {tab === 'routes' ? <Routes /> : null}
      {tab === 'shifts' ? <Shifts /> : null}
      {tab === 'earnings' ? <Columns left={<WalletCard />} right={<NotificationsCard />} /> : null}
    </Screen>
  );
}

function OnlineToggle({ online, onChange }: { online: boolean; onChange: () => void }) {
  const { run, busy, error } = useAction();
  return (
    <Card tone={online ? 'alt' : undefined}>
      <ToggleRow label={online ? '🟢 Online: you get gig alerts nearby' : '⚪ Offline'} hint="Going online shares your location for dispatch" value={online} disabled={!!busy}
        onChange={(v) => run('online', async () => {
          const loc = v ? await currentFix().catch(() => undefined) : undefined;
          await api.post('/api/onboarding/online', { online: v, location: loc });
          onChange();
        })} />
      {error ? <Notice>{error}</Notice> : null}
    </Card>
  );
}

// ---------------------------------------------------------------------------
function Gigs() {
  const [here, setHere] = useState<Point | null>(null);
  useEffect(() => { currentFix().then(setHere, () => {}); }, []);
  const { data, error } = useApi<Feed>(`/api/worker/feed${here ? `?lat=${here.lat}&lng=${here.lng}` : ''}`);
  const { run, busy, error: claimError } = useAction();
  if (!data) return error ? <Notice>{error}</Notice> : <Loading />;
  return (
    <View style={{ gap: 12 }}>
      {data.active.map((a) => <ActiveTrip key={a.id} id={a.id} />)}
      {data.recent.map((r) => (
        <View key={r.id} style={{ gap: 4 }}>
          <P small muted>Delivered order #{r.order_number} from {r.farm_name}</P>
          <RateCard orderId={r.id} targets={['customer', 'farm']} existing={r.my_reviews} />
        </View>
      ))}
      <H3>Available near you</H3>
      {claimError ? <Notice>{claimError}</Notice> : null}
      {data.available.length === 0 ? <Empty>No open deliveries within 25 miles right now. You’ll get an alert when one is ready.</Empty> : (
        <Grid min={300}>
          {data.available.map((g) => (
            <Card key={g.id} tone={g.blocked_reason ? 'alt' : g.requires_cold_chain ? 'cold' : undefined}>
              <Row style={{ justifyContent: 'space-between' }}><H3>{g.farm_name}</H3><P style={{ fontWeight: '800' }}>{money(g.payout_cents)}</P></Row>
              <P small muted>{MODE_LABEL[g.mode]} · {g.miles_to_farm ?? '?'} mi to farm · {g.distance_miles} mi trip · to {g.delivery_area?.trim() || 'customer'}</P>
              <Row wrap gap={6}>
                {g.status === 'ready_for_pickup' ? <Badge>Ready now</Badge> : <Badge tone="gray">Being packed</Badge>}
                {g.requires_cold_chain ? <Badge tone="cold">❄️ Cooler required</Badge> : null}
                {g.total_estimated_weight_lbs > 40 ? <Badge tone="amber">Bulk {Math.round(g.total_estimated_weight_lbs)} lb</Badge> : null}
                {g.tip_cents ? <Badge tone="amber">incl. {money(g.tip_cents)} tip</Badge> : null}
              </Row>
              {g.blocked_reason ? <P small muted>🔒 {g.blocked_reason}</P> : <Button title="Claim" busy={busy === g.id} onPress={() => run(g.id, () => api.post(`/api/orders/${g.id}/claim`))} />}
            </Card>
          ))}
        </Grid>
      )}
    </View>
  );
}

function useCountdown(iso: string | null) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { if (!iso) return; const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [iso]);
  if (!iso) return null;
  const s = Math.max(0, Math.round((Date.parse(iso) - now) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function ActiveTrip({ id }: { id: string }) {
  const { data: o } = useApi<Order>(`/api/orders/${id}`);
  const { run, busy, error } = useAction();
  const [qr, setQr] = useState<string | null>(null);
  const [temp, setTemp] = useState('');
  const [coolerPhoto, setCoolerPhoto] = useState<string | null>(null);
  const [coolerUri, setCoolerUri] = useState<string | null>(null);
  const [dropPhoto, setDropPhoto] = useState<string | null>(null);
  const [eta, setEta] = useState<number | null>(null);
  const lease = useCountdown(o && !o.claim_acknowledged_at ? o.claim_expires_at : null);
  // Telemetry runs from the claim on: the first ping at driving speed confirms the claim automatically.
  const tracking = !!o && ['pending', 'preparing', 'substitution_pending', 'ready_for_pickup', 'in_transit'].includes(o.status);

  // Live GPS telemetry (every ~7 s) feeds the customer's tracker, the road ETA and the "3 minutes away" push.
  useEffect(() => {
    if (!tracking) return;
    let stop: (() => void) | null = null;
    watchFix((f) => api.post<{ eta_minutes: number | null }>('/api/v1/telemetry', { ...f, order_id: id }).then((r) => setEta(r.eta_minutes)).catch(() => {}))
      .then((s) => { stop = s; }, () => {});
    return () => stop?.();
  }, [tracking, id]);
  // In a dev/production build the trip keeps sharing with the screen off (no-op in Expo Go and on web).
  useEffect(() => {
    if (!tracking) return;
    startBackgroundTrip(id).catch(() => {});
    return () => { stopBackgroundTrip().catch(() => {}); };
  }, [tracking, id]);

  if (!o) return <Card><Loading /></Card>;
  const post = (action: string, body: object = {}) => run(action, () => api.post(`/api/orders/${id}/${action}`, body));
  const shoot = async (kind: 'cooler_pickup' | 'delivery_proof', set: (v: string) => void) => {
    const uri = await takePhoto(); if (!uri) return;
    const up = await run(kind, () => api.upload(kind, uri)); if (up) { set(up); if (kind === 'cooler_pickup') setCoolerUri(uri); }
  };
  return (
    <Card tone={o.requires_cold_chain ? 'cold' : 'warn'}>
      <Row style={{ justifyContent: 'space-between' }}><H3>🚚 {o.farm_name} → {o.customer_name}</H3><Badge tone="amber">{o.status.replace(/_/g, ' ')}</Badge></Row>
      <P small>{o.items?.map((i) => `${i.emoji ?? ''} ${i.name} × ${i.quantity}`).join(', ')}</P>
      {lease ? <Notice tone="amber">Start driving to the farm within {lease} or the gig is offered to someone else.</Notice> : null}
      {eta != null ? <P small muted>ETA reported to the customer: ~{eta} min</P> : null}
      {error ? <Notice>{error}</Notice> : null}
      <Row wrap><ChatPanel orderId={id} title="Message farm or customer" /></Row>
      <SosButton orderId={id} />
      {o.status !== 'in_transit' ? (
        <View style={{ gap: 8 }}>
          <P small muted>Pickup: {o.farm_address}{o.pickup_instructions ? ` · ${o.pickup_instructions}` : ''}</P>
          <Row wrap>
            {!o.claim_acknowledged_at ? <Button small title="Start trip to farm" busy={busy === 'start-trip'} onPress={() => post('start-trip')} /> : null}
            <Button small variant="secondary" title="🧭 Navigate to farm" onPress={() => openNavigation(o.farm_location, o.farm_name)} />
            <Button small variant="ghost" title="Can't make it" busy={busy === 'release'} onPress={() => post('release', { reason: 'Driver released the gig' })} />
          </Row>
          {o.status === 'ready_for_pickup' ? (
            <View style={{ gap: 8 }}>
              <H3>Pickup checks</H3>
              {qr ? <Badge>✓ QR scanned</Badge> : <QrScanner onCode={setQr} />}
              {o.requires_cold_chain ? <VoiceCopilot role="gig_worker" orderId={id} onTemperature={(f) => setTemp(String(f))} /> : null}
              {o.requires_cold_chain ? (
                <>
                  <Field label="Cooler temperature (°F) — must be 40 or below" value={temp} onChangeText={setTemp} keyboardType="decimal-pad" />
                  {Number(temp) > 40 ? <Notice>Above 40°F. Add ice packs and re-check before taking the food.</Notice> : null}
                  {coolerPhoto ? <Image source={{ uri: api.fileUrl(coolerPhoto) }} style={{ width: 120, height: 90, borderRadius: 8 }} /> : null}
                  {coolerPhoto && coolerUri ? <PickupInspection orderId={id} uploadId={coolerPhoto} localUri={coolerUri} requiresColdChain={o.requires_cold_chain} items={o.items ?? []} /> : null}
                  <Button small variant="secondary" title={coolerPhoto ? 'Retake cooler photo' : '📷 Photo of food in cooler'} busy={busy === 'cooler_pickup'} onPress={() => shoot('cooler_pickup', setCoolerPhoto)} />
                </>
              ) : null}
              <Button title="Confirm pickup" busy={busy === 'pickup'} disabled={!qr || (o.requires_cold_chain && (!temp || Number(temp) > 40 || !coolerPhoto))}
                onPress={() => post('pickup', { qr_token: qr, temperature_f: temp ? Number(temp) : undefined, cooler_photo_upload_id: coolerPhoto ?? undefined })} />
            </View>
          ) : <P small muted>The farm is still packing. You’ll get an alert when it’s ready.</P>}
        </View>
      ) : (
        <View style={{ gap: 8 }}>
          <P small>Drop-off: {o.delivery_address}{o.delivery_notes ? ` · ${o.delivery_notes}` : ''}</P>
          <Button small variant="secondary" title="🧭 Navigate to customer" onPress={() => openNavigation(o.delivery_location, o.customer_name)} />
          {dropPhoto ? <Image source={{ uri: api.fileUrl(dropPhoto) }} style={{ width: 160, height: 120, borderRadius: 8 }} /> : null}
          <Button small variant="secondary" title={dropPhoto ? 'Retake drop-off photo' : '📷 Photo at the door'} busy={busy === 'delivery_proof'} onPress={() => shoot('delivery_proof', setDropPhoto)} />
          <Button title="Complete delivery" busy={busy === 'deliver'} disabled={!dropPhoto} onPress={() => post('deliver', { photo_upload_id: dropPhoto })} />
        </View>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
const TIER = ['🥕 hardy', '🧊 chilled', '🥩 meat'];

function RouteCard({ r, onClaim, busy }: { r: Route; onClaim?: () => void; busy?: boolean }) {
  return (
    <Card tone={r.needs_cooler ? 'cold' : undefined}>
      <Row style={{ justifyContent: 'space-between' }}><H3>{r.order_ids.length}-stop route</H3><P style={{ fontWeight: '800' }}>{money(r.total_payout_cents)}</P></Row>
      <P small muted>{r.total_miles} mi · ~{r.total_minutes} min · {Math.round(r.total_weight_lbs)} lb · {r.vehicle_required.replace('_', ' ')} or bigger
        {r.scheduled_window_start && r.scheduled_window_end ? ` · ${timeRange(r.scheduled_window_start, r.scheduled_window_end)}` : ''}</P>
      {r.max_cold_chain_transit_min != null ? <Badge tone="cold">❄️ Longest cold-chain leg {r.max_cold_chain_transit_min} min (limit 90)</Badge> : null}
      <View style={{ gap: 2 }}>
        {r.optimized_stops.map((s, i) => (
          <P key={`${s.kind}${s.order_id}`} small>{i + 1}. {s.kind === 'pickup' ? `Pick up #${s.order_number} at ${s.farm_name}` : `Drop #${s.order_number} in ${s.area || 'customer area'}`} · {TIER[s.perishability] ?? ''}</P>
        ))}
      </View>
      {onClaim ? (r.blocked_reason ? <P small muted>🔒 {r.blocked_reason}</P> : <Button title="Take this route" busy={busy} onPress={onClaim} />) : null}
    </Card>
  );
}

/** Scheduled neighbourhood drops: one driver takes the whole loop; meat is dropped first. */
function Routes() {
  const { data, error } = useApi<{ open: Route[]; mine: Route[] }>('/api/v1/batches');
  const { run, busy, error: claimError } = useAction();
  if (!data) return error ? <Notice>{error}</Notice> : <Loading />;
  return (
    <View style={{ gap: 12 }}>
      {data.mine.length ? <H3>Your route</H3> : null}
      {data.mine.map((r) => <RouteCard key={r.id} r={r} />)}
      {data.mine.length ? <P small muted>Each stop also appears under Deliveries with its pickup and drop-off steps.</P> : null}
      <H3>Open routes</H3>
      {claimError ? <Notice>{claimError}</Notice> : null}
      {data.open.length === 0 ? <Empty>No batch routes are forming right now.</Empty> : (
        <Grid min={320}>{data.open.map((r) => <RouteCard key={r.id} r={r} busy={busy === r.id} onClaim={() => run(r.id, () => api.post(`/api/v1/batches/${r.id}/claim`))} />)}</Grid>
      )}
    </View>
  );
}

// ---------------------------------------------------------------------------
function Shifts() {
  const { data, error } = useApi<{ blocked_reason: string | null; open: Shift[]; mine: Shift[] }>('/api/worker/shifts');
  const { run, busy, error: actError } = useAction();
  const [crates, setCrates] = useState<Record<string, string>>({});
  if (!data) return error ? <Notice>{error}</Notice> : <Loading />;
  const clock = (s: Shift, dir: 'in' | 'out') => run(`${dir}${s.id}`, async () => {
    const fix = await currentFix();
    return api.post(`/api/shifts/${s.id}/clock-${dir}`, dir === 'in' ? fix : { ...fix, crates: s.pay_type === 'per_crate' ? Number(crates[s.id] ?? s.timecard?.crates_logged ?? 0) : null });
  });
  return (
    <View style={{ gap: 12 }}>
      {data.mine.some((s) => s.status === 'in_progress') ? <VoiceCopilot role="gig_worker" /> : null}
      {actError ? <Notice>{actError}</Notice> : null}
      {data.mine.map((s) => (
        <Card key={s.id} tone="warn">
          <Row style={{ justifyContent: 'space-between' }}><H3>{s.title} · {s.farm_name}</H3><Badge tone="amber">{s.status.replace('_', ' ')}</Badge></Row>
          <P small muted>{timeRange(s.start_time, s.end_time)} · {money(s.rate_cents)}/{s.pay_type === 'hourly' ? 'hr' : 'crate'}</P>
          <P small muted>Clock-in and out work within 200 m of the farm pin, with GPS accurate to 100 m.</P>
          <Row wrap>
            <Button small variant="secondary" title="🧭 Navigate" onPress={() => openNavigation(s.farm_location, s.farm_name)} />
            {s.status === 'claimed' ? <Button small title="Clock in" busy={busy === `in${s.id}`} onPress={() => clock(s, 'in')} /> : null}
          </Row>
          {s.status === 'in_progress' ? (
            <>
              <P small>Clocked in {new Date(s.timecard!.clock_in_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} · {s.timecard!.clock_in_distance_m} m from pin</P>
              {s.pay_type === 'per_crate' ? <Field label={s.timecard?.crates_logged ? `Crates picked (${s.timecard.crates_logged} logged by voice)` : 'Crates picked'} value={crates[s.id] ?? (s.timecard?.crates_logged != null ? String(s.timecard.crates_logged) : '')} onChangeText={(v) => setCrates({ ...crates, [s.id]: v })} keyboardType="number-pad" /> : null}
              <Button small title="Clock out" busy={busy === `out${s.id}`} onPress={() => clock(s, 'out')} />
            </>
          ) : null}
          {s.status === 'pending_approval' ? <P small>Waiting for the farm to approve your timecard.</P> : null}
          <Row wrap><ChatPanel shiftId={s.id} title="Message the farm" /></Row>
          {s.status === 'claimed' || s.status === 'in_progress' ? <SosButton shiftId={s.id} /> : null}
        </Card>
      ))}
      <H3>Open shifts</H3>
      {data.blocked_reason ? <Notice tone="amber">{data.blocked_reason}. Request it in your profile.</Notice> : null}
      {data.open.length === 0 ? <Empty>No open shifts right now.</Empty> : (
        <Grid min={300}>
          {data.open.map((s) => {
            const pay = s.pay_type === 'hourly' ? s.rate_cents * s.estimated_hours : s.rate_cents * (s.estimated_crates ?? 0);
            return (
              <Card key={s.id} tone={s.blocked_reason ? 'alt' : undefined}>
                <Row style={{ justifyContent: 'space-between' }}><H3>{s.title}</H3><P style={{ fontWeight: '800' }}>~{money(pay)}</P></Row>
                <P small muted>{s.farm_name} · {s.miles_away ?? '?'} mi · {TASK_LABEL[s.task_type]}</P>
                <P small>{timeRange(s.start_time, s.end_time)} · {money(s.rate_cents)}/{s.pay_type === 'hourly' ? 'hr' : 'crate'}</P>
                <Row wrap gap={6}><Badge tone="cold">WPS cleared</Badge><Badge tone="cold">Water & shade</Badge>{s.requires_heavy_lifting ? <Badge tone="amber">Lifts 50 lb</Badge> : null}</Row>
                {s.blocked_reason ? <P small muted>🔒 {s.blocked_reason}</P> : <Button title="Claim shift" busy={busy === s.id} onPress={() => run(s.id, () => api.post(`/api/shifts/${s.id}/claim`))} />}
              </Card>
            );
          })}
        </Grid>
      )}
    </View>
  );
}
