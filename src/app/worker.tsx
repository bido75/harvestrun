import { router } from 'expo-router';
import { useEffect, useState } from 'react';
import { Image, Pressable, Text, View } from 'react-native';
import { DeviceAiCard, VoiceCopilot } from '@/components/ai';
import { NotificationsCard } from '@/components/notifications';
import { ZeroTouchPickup } from '@/components/pickup';
import { ChatPanel } from '@/components/chat';
import { DevTeleport } from '@/components/dev-teleport';
import { TierBadges } from '@/components/compliance';
import { RateCard, ReportProblem, SelfieCheck, SosButton } from '@/components/safety';
import { Badge, Button, Card, Columns, Empty, Field, Grid, H1, H3, Loading, Notice, P, Row, Screen, Segmented, ToggleRow } from '@/components/ui';
import { WalletCard } from '@/components/wallet-card';
import { colors } from '@/constants/theme';
import { api } from '@/lib/api';
import { startBackgroundTrip, stopBackgroundTrip } from '@/lib/background-location';
import { currentFix, openNavigation, takePhoto, watchFix } from '@/lib/device';
import { useMockLocation } from '@/lib/dev-location';
import { MODE_LABEL, TASK_LABEL, money, timeRange } from '@/lib/format';
import { useAction } from '@/lib/hooks';
import { useSession } from '@/lib/session';
import type { Order, Point, Shift, Wallet } from '@/lib/types';
import { useApi } from '@/lib/use-api';

type Gig = { id: string; status: string; mode: keyof typeof MODE_LABEL; requires_cold_chain: boolean; total_estimated_weight_lbs: number; distance_miles: number; farm_name: string; farm_address: string;
  farm_location: Point; miles_to_farm: number | null; delivery_area: string; payout_cents: number; tip_cents: number; blocked_reason: string | null; ready_at: string | null;
  livestock_fulfillment: 'butcher_delivery' | 'live_pickup' | null; requires_livestock_hauler: boolean; ear_tags: string[];
  pricing_multiplier?: number;
  /** Upfront offer: guaranteed delivery pay (incl. rush bonus) + 100% of the tip. Missing on older servers. */
  offer?: { total_guaranteed_cents: number; delivery_pay_cents: number; rush_bonus_cents: number; tip_cents: number; est_minutes: number | null; stops: number; has_guarantee?: boolean } };

/** Equipment the worker carries today. Each badge unlocks a kind of gig; switching one off hides those gigs. */
type Gear = { cooler: boolean; truck: boolean; labor: boolean };
const GEAR: { key: keyof Gear; label: string; unlocks: string }[] = [
  { key: 'cooler', label: '❄️ Insulated Cooler + Ice Packs', unlocks: 'butchered meat & cold-chain deliveries' },
  { key: 'truck', label: '🛻 Pickup Truck / Livestock Trailer', unlocks: 'live animal transport & bulk crates' },
  { key: 'labor', label: '🌾 Farm Labor Approved', unlocks: 'harvesting, packing & livestock handling shifts' },
];

function cargo(g: Gig) {
  if (g.requires_livestock_hauler) return { label: '🐐 Live Livestock Transport', tone: 'amber' as const };
  if (g.requires_cold_chain) return { label: g.livestock_fulfillment === 'butcher_delivery' ? '🥩 Cold-Chain Meat ≤ 40°F' : '❄️ Cold-Chain ≤ 40°F', tone: 'cold' as const };
  return { label: '🍓 Fresh Produce', tone: 'green' as const };
}

/** Gross $/hr: drive to the farm and on to the customer at ~30 mph, plus ~10 min at each handoff. */
function gigMinutes(g: Gig) {
  return Math.round((((g.miles_to_farm ?? 5) + g.distance_miles) / 30) * 60 + 20);
}
function perHour(g: Gig) {
  return Math.round((g.payout_cents / gigMinutes(g)) * 60);
}
type Feed = { online: boolean; origin: Point | null; available: Gig[]; active: { id: string; status: string; claim_expires_at: string | null; claim_acknowledged_at: string | null; farm_name: string }[];
  recent: { id: string; order_number: number; farm_name: string; delivered_at: string; my_reviews: { target_type: string; rating: number }[] }[] };
type Stop = { kind: 'pickup' | 'dropoff'; order_id: string; order_number: number; farm_name: string; area: string | null; perishability: number; cold_chain: boolean };
type Route = { id: string; status: string; optimized_stops: Stop[]; order_ids: string[]; total_miles: number; total_minutes: number; max_cold_chain_transit_min: number | null;
  total_payout_cents: number; total_weight_lbs: number; vehicle_required: string; needs_cooler: boolean; scheduled_window_start: string | null; scheduled_window_end: string | null; blocked_reason?: string | null;
  driver_base_guarantee_cents?: number; driver_rush_bonus_cents?: number; driver_tip_cents?: number };

export default function WorkerApp() {
  const { me, reloadMe } = useSession();
  const [tab, setTab] = useState<'gigs' | 'routes' | 'shifts' | 'earnings'>('gigs');
  const ob = me?.onboarding.gig_worker;
  const verified: Gear = {
    cooler: !!ob?.profile?.has_insulated_cooler,
    truck: ob?.profile?.vehicle_type === 'pickup_truck' && !!ob?.profile?.vehicle_verified,
    labor: !!ob?.profile?.farm_labor_approved,
  };
  const [carrying, setCarrying] = useState<Partial<Gear>>({});
  const { data: wallet } = useApi<Wallet>(ob?.complete ? '/api/wallet' : null);
  const gear: Gear = { cooler: verified.cooler && carrying.cooler !== false, truck: verified.truck && carrying.truck !== false, labor: verified.labor && carrying.labor !== false };
  if (!ob) return <Screen><Loading /></Screen>;
  if (!ob.complete) return <Screen><Notice tone="amber">Finish Tier 2 (Approved Worker) to start taking paid gigs: identity, agreements, W-9, payouts and one work track.</Notice><Button title="Continue setup" onPress={() => router.push({ pathname: '/onboarding', params: { role: 'gig_worker' } })} /></Screen>;
  return (
    <Screen>
      <Row style={{ justifyContent: 'space-between' }} wrap>
        <H1>Hi {me!.user.full_name.split(' ')[0]}</H1>
        <Row wrap gap={6}>
          <Badge tone="gray">{ob.profile?.vehicle_type.replace('_', ' ')}</Badge>
          {ob.tiers ? <TierBadges badges={ob.tiers.badges} /> : null}
          {ob.profile?.has_insulated_cooler ? <Badge tone="cold">❄️ Cooler verified</Badge> : null}
          {ob.profile?.farm_labor_approved ? <Badge>🌾 Farm Labor</Badge> : null}
          <Badge tone="amber">★ {ob.profile?.rating} ({ob.profile?.rating_count})</Badge>
          <Badge tone={ob.profile?.is_online ? 'green' : 'gray'}>{ob.profile?.is_online ? '● Online' : '○ Offline'}</Badge>
          {wallet ? <Badge>💰 Wallet {money(wallet.pending + wallet.settled)}</Badge> : null}
        </Row>
      </Row>
      {ob.tiers?.grace.active && ob.tiers.grace.until ? (
        <Notice tone="amber">{`Finish Tier 1 and Tier 2 by ${new Date(`${ob.tiers.grace.until}T12:00:00`).toLocaleDateString()} to keep taking gigs.`}</Notice>
      ) : null}
      {ob.tiers?.grace.active ? <Button small variant="secondary" title="Finish verification" onPress={() => router.push({ pathname: '/onboarding', params: { role: 'gig_worker' } })} /> : null}
      <SelfieCheck />
      <DeviceAiCard />
      <OnlineToggle online={!!ob.profile?.is_online} onChange={reloadMe} />
      <GearBar verified={verified} gear={gear} onToggle={(k) => setCarrying({ ...carrying, [k]: !gear[k] })} />
      <Segmented value={tab} onChange={setTab} options={[{ value: 'gigs', label: 'Delivery Gigs' }, { value: 'routes', label: 'Batch routes' }, { value: 'shifts', label: 'Farm Shifts & Hybrid Gigs' }, { value: 'earnings', label: 'Earnings' }]} />
      {tab === 'gigs' ? <Gigs gear={gear} /> : null}
      {tab === 'routes' ? <Routes /> : null}
      {tab === 'shifts' ? <Shifts gear={gear} /> : null}
      {tab === 'earnings' ? <Columns left={<WalletCard />} right={<NotificationsCard />} /> : null}
    </Screen>
  );
}

function GearBar({ verified, gear, onToggle }: { verified: Gear; gear: Gear; onToggle: (k: keyof Gear) => void }) {
  return (
    <Card>
      <H3>Equipment & capability badges</H3>
      <Row wrap>
        {GEAR.map((g) => (
          <Pressable key={g.key} onPress={() => verified[g.key] && onToggle(g.key)} disabled={!verified[g.key]} accessibilityRole="switch" accessibilityState={{ checked: gear[g.key], disabled: !verified[g.key] }}
            style={{ paddingHorizontal: 12, paddingVertical: 8, borderRadius: 999, borderWidth: 1, borderColor: gear[g.key] ? colors.verified : colors.border, backgroundColor: gear[g.key] ? colors.primarySoft : colors.surface, opacity: verified[g.key] ? 1 : 0.55 }}>
            <Text style={{ fontWeight: '700', fontSize: 13, color: gear[g.key] ? colors.verified : colors.textMuted }}>{gear[g.key] ? '✓ ' : verified[g.key] ? '○ ' : '🔒 '}{g.label}</Text>
          </Pressable>
        ))}
      </Row>
      <P small muted>Tap a badge to show or hide the gigs it unlocks ({GEAR.map((g) => g.unlocks).join('; ')}). Locked badges need verification in your profile.</P>
    </Card>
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
function Gigs({ gear }: { gear: Gear }) {
  const [here, setHere] = useState<Point | null>(null);
  const mock = useMockLocation(); // dev teleport: re-center the board when it changes
  useEffect(() => { currentFix().then(setHere, () => {}); }, [mock]);
  const { data, error } = useApi<Feed>(`/api/worker/feed${here ? `?lat=${here.lat}&lng=${here.lng}` : ''}`);
  const { run, busy, error: claimError } = useAction();
  if (!data) return error ? <Notice>{error}</Notice> : <Loading />;
  const fits = (g: Gig) => !(g.requires_cold_chain && !gear.cooler) && !(g.requires_livestock_hauler && !gear.truck) && !(g.mode === 'hybrid_pick_deliver' && !gear.labor);
  const shown = data.available.filter(fits);
  const hidden = data.available.length - shown.length;
  return (
    <View style={{ gap: 12 }}>
      <DevTeleport />
      {data.active.map((a) => <ActiveTrip key={a.id} id={a.id} />)}
      {data.recent.map((r) => (
        <View key={r.id} style={{ gap: 4 }}>
          <P small muted>Delivered order #{r.order_number} from {r.farm_name}</P>
          <RateCard orderId={r.id} targets={['customer', 'farm']} existing={r.my_reviews} />
          <ReportProblem orderId={r.id} subjects={['customer', 'farmer']} />
        </View>
      ))}
      <H3>Available near you</H3>
      {claimError ? <Notice>{claimError}</Notice> : null}
      {hidden ? <P small muted>{hidden} gig{hidden === 1 ? '' : 's'} hidden by your equipment badges.</P> : null}
      {shown.length === 0 ? <Empty>No open deliveries within 25 miles right now. You’ll get an alert when one is ready.</Empty> : (
        <Grid min={300}>
          {shown.map((g) => (
            <Card key={g.id} tone={g.blocked_reason ? 'alt' : g.requires_cold_chain ? 'cold' : undefined}>
              <Row style={{ justifyContent: 'space-between' }}><H3>{g.farm_name}</H3><P style={{ fontWeight: '800' }}>{money(g.payout_cents)}</P></Row>
              <P small muted>{MODE_LABEL[g.mode]} · {g.miles_to_farm ?? '?'} mi to farm · {g.distance_miles} mi to customer · to {g.delivery_area?.trim() || 'customer'}</P>
              <P small muted>{g.offer?.has_guarantee ? 'Total guaranteed pay' : 'Upfront pay'}: {money(g.payout_cents - g.tip_cents)} delivery pay{g.offer?.rush_bonus_cents ? ' incl. peak pay' : ''} + {money(g.tip_cents)} tip (100% yours).{g.offer?.has_guarantee ? ' Never below $18/hr.' : ''}</P>
              <P small muted>{g.offer?.stops ?? 1} stop · ~{g.distance_miles} mi · ~{gigMinutes(g)} min incl. drive to farm</P>
              <Row wrap gap={6}>
                <Badge tone={cargo(g).tone}>{cargo(g).label}</Badge>
                <Badge tone="green">≈ {money(perHour(g))}/hr gross</Badge>
                {g.ear_tags?.length ? <Badge tone="gray">Tag {g.ear_tags.map((t) => `#${t}`).join(', ')}</Badge> : null}
                {g.status === 'ready_for_pickup' ? <Badge>Ready now</Badge> : <Badge tone="gray">Being packed</Badge>}
                {g.total_estimated_weight_lbs > 40 ? <Badge tone="amber">Bulk {Math.round(g.total_estimated_weight_lbs)} lb</Badge> : null}
                {g.tip_cents ? <Badge tone="amber">incl. {money(g.tip_cents)} tip</Badge> : null}
                {g.offer?.rush_bonus_cents || (g.pricing_multiplier ?? 1) > 1 ? <Badge tone="amber">⚡ Peak pay · optional</Badge> : null}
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
  const { data: o, refresh } = useApi<Order>(`/api/orders/${id}`);
  const { run, busy, error } = useAction();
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
  const shoot = async (kind: 'delivery_proof', set: (v: string) => void) => {
    const uri = await takePhoto(); if (!uri) return;
    const up = await run(kind, () => api.upload(kind, uri)); if (up) set(up);
  };
  return (
    <Card tone={o.requires_cold_chain ? 'cold' : 'warn'}>
      <Row style={{ justifyContent: 'space-between' }}><H3>🚚 {o.farm_name} → {o.customer_name}</H3><Badge tone="amber">{o.status.replace(/_/g, ' ')}</Badge></Row>
      <P small>{o.items?.map((i) => `${i.emoji ?? ''} ${i.name} × ${i.quantity}`).join(', ')}</P>
      {o.requires_livestock_hauler ? <Notice tone="amber">🐐 Live animal transport: check ear tag {(o.items ?? []).filter((i) => i.ear_tag).map((i) => `#${i.ear_tag}`).join(', ')} when loading, secure it in the stock crate or trailer, and give water and shade on any stop.</Notice> : null}
      {o.livestock_fulfillment === 'butcher_delivery' ? <P small muted>🥩 Butchered to order: keep the cooler ≤ 40°F the whole trip.</P> : null}
      {!o.requires_livestock_hauler ? <P small muted>🧤 Zero-touch delivery: the farm weighs, seals and labels everything. Keep packages sealed and never open, weigh or repack food.{o.mode === 'hybrid_pick_deliver' ? ' Picking or packing happens only while you are clocked into this farm’s Pick & Deliver shift.' : ''}</P> : null}
      {lease ? <Notice tone="amber">Start driving to the farm within {lease} or the gig is offered to someone else.</Notice> : null}
      {eta != null ? <P small muted>ETA reported to the customer: ~{eta} min</P> : null}
      <DevTeleport targets={[{ label: '🚜 At the farm', point: o.farm_location }, { label: '🏠 At the customer', point: o.delivery_location }]} />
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
            <ZeroTouchPickup orderId={id} onDone={refresh} />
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
      <P small muted>Total guaranteed pay: {money(r.total_payout_cents - (r.driver_tip_cents ?? 0))} base{r.driver_rush_bonus_cents ? ` (incl. ${money(r.driver_rush_bonus_cents)} rush bonus)` : ''} + {money(r.driver_tip_cents ?? 0)} tips (100% yours). Never below $18/hr for the route time.</P>
      {r.total_minutes > 0 ? <Badge tone="green">≈ {money(Math.round((r.total_payout_cents / r.total_minutes) * 60))}/hr gross</Badge> : null}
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
function Shifts({ gear }: { gear: Gear }) {
  const { data, error } = useApi<{ blocked_reason: string | null; open: Shift[]; mine: Shift[] }>('/api/worker/shifts');
  const { run, busy, error: actError } = useAction();
  const [crates, setCrates] = useState<Record<string, string>>({});
  if (!data) return error ? <Notice>{error}</Notice> : <Loading />;
  const openShifts = gear.labor ? data.open.filter((s) => !(s.requires_cooler_vehicle && !gear.cooler)) : [];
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
          {s.status === 'claimed' || s.status === 'in_progress' ? <DevTeleport targets={[{ label: '🚜 At this farm', point: s.farm_location }]} /> : null}
          <Row wrap>
            <Button small variant="secondary" title="🧭 Navigate" onPress={() => openNavigation(s.farm_location, s.farm_name)} />
            {s.status === 'claimed' ? <Button small title="Clock in" busy={busy === `in${s.id}`} onPress={() => clock(s, 'in')} /> : null}
          </Row>
          {s.status === 'claimed' ? <P small muted>Don’t pick, pack or touch unwrapped food until you clock in.</P> : null}
          {s.status === 'in_progress' ? (
            <>
              <P small>Clocked in {new Date(s.timecard!.clock_in_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} · {s.timecard!.clock_in_distance_m} m from pin</P>
              <Notice tone="green">🧤 Food handling authorized for this shift only: gloves on, wash hands, follow the farm’s WPS and hygiene rules under the farmer’s supervision.</Notice>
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
      {!gear.labor && data.open.length ? <P small muted>Farm Labor badge is off: on-farm shifts are hidden.</P> : null}
      {!openShifts.length ? <Empty>No open shifts right now.</Empty> : (
        <Grid min={300}>
          {openShifts.map((s) => {
            const pay = s.pay_type === 'hourly' ? s.rate_cents * s.estimated_hours : s.rate_cents * (s.estimated_crates ?? 0);
            return (
              <Card key={s.id} tone={s.blocked_reason ? 'alt' : undefined}>
                <Row style={{ justifyContent: 'space-between' }}><H3>{s.title}</H3><P style={{ fontWeight: '800' }}>~{money(pay)}</P></Row>
                <P small muted>{s.farm_name} · {s.miles_away ?? '?'} mi · {TASK_LABEL[s.task_type]}</P>
                <P small>{timeRange(s.start_time, s.end_time)} · {money(s.rate_cents)}/{s.pay_type === 'hourly' ? 'hr' : 'crate'} · ~{s.estimated_hours} h</P>
                <P small muted>📍 Clock in at the farm (200 m geofence)</P>
                <Row wrap gap={6}><Badge tone="cold">WPS cleared</Badge><Badge tone="cold">Water & shade</Badge>{s.requires_heavy_lifting ? <Badge tone="amber">Lifts 50 lb</Badge> : null}{s.requires_equipment ? <Badge tone="amber">🚜 Equipment</Badge> : null}</Row>
                {s.blocked_reason ? <P small muted>🔒 {s.blocked_reason}</P> : <Button title="Claim shift" busy={busy === s.id} onPress={() => run(s.id, () => api.post(`/api/shifts/${s.id}/claim`))} />}
              </Card>
            );
          })}
        </Grid>
      )}
    </View>
  );
}
