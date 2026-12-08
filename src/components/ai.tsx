// Gemma AI UI pieces: field voice copilot, pickup photo check, farm staffing advice, and the
// admin AI console. Everything here degrades to manual/deterministic flows when no model answers.
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { describeToolCall, type ToolCall } from '@/domain/ai/voice-tools';
import { autoDownloadState, downloadDeviceModel, hasNativeGemma, installedModels, onAutoDownload, removeDeviceModel, type AutoDownloadState, type DeviceModelName } from '@/lib/ai/native-gemma';
import { inspectPickupPhoto, overrideDecision, type InspectionOutcome } from '@/lib/ai/vision';
import { useVoiceCommand } from '@/lib/ai/voice';
import { api } from '@/lib/api';
import { money } from '@/lib/format';
import { useAction } from '@/lib/hooks';
import { useOfflineQueue, type SyncResult } from '@/lib/offline-queue';
import { useSession } from '@/lib/session';
import { useApi } from '@/lib/use-api';
import { Badge, Button, Card, Empty, Field, Grid, H3, Loading, MoneyRow, Notice, P, Row, ToggleRow } from './ui';

const SOURCE_LABEL = { device: 'On-device Gemma', server: 'Gemma server', grammar: 'Offline parser' } as const;
const EXAMPLES = {
  farmer: 'e.g. "Mark order 104 at 5.6 pounds and generate pickup code" or "Need 2 pickers for 3 hours now at $20"',
  gig_worker: 'e.g. "Log 12 crates" or "Cooler temp 38 degrees"',
};

// --- Voice copilot ---------------------------------------------------------------------------
export function VoiceCopilot({ role, farmId, orderId, onTemperature }: { role: 'farmer' | 'gig_worker'; farmId?: string; orderId?: string; onTemperature?: (f: number) => void }) {
  const { me } = useSession();
  const v = useVoiceCommand(role);
  const q = useOfflineQueue(me?.user.id);
  const [proposal, setProposal] = useState<{ call: ToolCall; source: keyof typeof SOURCE_LABEL } | null>(null);
  const [wps, setWps] = useState(false);
  const [water, setWater] = useState(false);
  const [outcome, setOutcome] = useState<SyncResult | { status: 'queued'; message: string } | null>(null);
  const { run, busy, error, setError } = useAction();

  const understand = async () => {
    setOutcome(null); setProposal(null);
    const r = await run('understand', () => v.interpret());
    if (!r) return;
    if (!r.call) { setError('Sorry, I did not catch a command. Try the examples below.'); return; }
    setProposal({ call: r.call, source: r.source });
  };
  const confirm = async () => {
    if (!proposal) return;
    const { call } = proposal;
    const payload: Record<string, unknown> = { ...call.args };
    if (call.tool === 'finalize_order_weight' || call.tool === 'post_urgent_shift') payload.farm_id = farmId;
    if (call.tool === 'post_urgent_shift') Object.assign(payload, { wps_confirmed: wps, water_shade_confirmed: water });
    if (call.tool === 'verify_cold_chain_temp') { if (orderId) payload.order_id = orderId; onTemperature?.(call.args.temperature_f); }
    const r = await run('confirm', () => q.submit(call.tool, payload));
    if (r) { setOutcome(r); setProposal(null); v.setTranscript(''); }
  };
  const needsConfirmations = proposal?.call.tool === 'post_urgent_shift' && !(wps && water);

  return (
    <Card tone="alt">
      <Row style={{ justifyContent: 'space-between' }} wrap>
        <H3>🎙️ Field copilot</H3>
        <Row gap={6}>
          {hasNativeGemma() ? <Badge tone="cold">On-device AI</Badge> : null}
          {q.pending.length ? <Badge tone="amber">{q.pending.length} waiting for signal</Badge> : null}
        </Row>
      </Row>
      <Row wrap>
        {v.canListen ? <Button small variant={v.listening ? 'danger' : 'secondary'} title={v.listening ? '■ Stop' : '🎤 Talk'} onPress={v.listen} /> : null}
        <View style={{ flex: 1, minWidth: 220 }}>
          <Field label={v.canListen ? 'Command' : 'Command (tap the mic on your keyboard to dictate)'} value={v.transcript} onChangeText={v.setTranscript} placeholder={EXAMPLES[role]} onSubmitEditing={understand} />
        </View>
        <Button small title="Go" busy={busy === 'understand'} disabled={v.transcript.trim().length < 3} onPress={understand} />
      </Row>
      {error ? <Notice>{error}</Notice> : null}
      {proposal ? (
        <View style={{ gap: 8 }}>
          <Notice tone="amber">{describeToolCall(proposal.call)}?</Notice>
          <P small muted>Understood by: {SOURCE_LABEL[proposal.source]}. Nothing happens until you confirm.</P>
          {proposal.call.tool === 'post_urgent_shift' ? (
            <>
              <ToggleRow label="WPS safety training & clearance confirmed" value={wps} onChange={setWps} />
              <ToggleRow label="Water, shade and rest breaks provided" value={water} onChange={setWater} />
            </>
          ) : null}
          <Row wrap>
            <Button small title="Confirm" busy={busy === 'confirm'} disabled={needsConfirmations} onPress={confirm} />
            <Button small variant="ghost" title="Cancel" onPress={() => setProposal(null)} />
          </Row>
        </View>
      ) : null}
      {outcome ? <Notice tone={outcome.status === 'applied' ? 'green' : outcome.status === 'queued' ? 'amber' : 'red'}>{outcome.message}</Notice> : null}
      {q.pending.length ? <Button small variant="secondary" title="Sync now" onPress={q.sync} /> : null}
      {q.last.filter((r) => r.status !== 'applied' && r.client_event_id !== (outcome as SyncResult | null)?.client_event_id).slice(0, 3).map((r) => (
        <Notice key={r.client_event_id}>Synced action needs attention: {r.message}</Notice>
      ))}
    </Card>
  );
}

// --- Pickup photo check ----------------------------------------------------------------------
export function PickupInspection({ orderId, uploadId, localUri, requiresColdChain, items }: {
  orderId: string; uploadId: string; localUri: string; requiresColdChain: boolean; items: { name: string; category?: string }[];
}) {
  // Results are keyed by the photo, so a new photo starts fresh without resetting state in the effect.
  const key = `${orderId}:${uploadId}`;
  const [res, setRes] = useState<{ key: string; out: InspectionOutcome } | null>(null);
  const [reason, setReason] = useState('');
  const [overriddenKey, setOverriddenKey] = useState<string | null>(null);
  const r = res?.key === key ? res.out : null;
  const overridden = overriddenKey === key;
  const { run, busy, error } = useAction();
  useEffect(() => {
    let live = true;
    inspectPickupPhoto({ orderId, uploadId, localUri, requiresColdChain, items }).then((x) => live && setRes({ key, out: x }), () => live && setRes({ key, out: { decision_id: null, verdict: 'unavailable', result: null, source: 'fallback' } }));
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderId, uploadId]);
  if (!r) return <P small muted>🔎 Checking the photo…</P>;
  const warn = r.result?.warnings?.length ? ` ${r.result.warnings.join('; ')}` : '';
  if (r.verdict === 'unavailable') return <P small muted>AI photo check unavailable. The temperature and photo rules still apply.</P>;
  if (r.verdict === 'approved') return <Notice tone="green">✓ Photo check passed{r.result?.detected_items.length ? `: ${r.result.detected_items.slice(0, 4).join(', ')}` : ''}</Notice>;
  if (r.verdict === 'needs_review' || overridden) return <Notice tone="amber">{overridden ? 'Override recorded.' : `Photo check unsure (${Math.round((r.result?.confidence ?? 0) * 100)}%).`}{warn}</Notice>;
  return (
    <View style={{ gap: 6 }}>
      <Notice>Photo check flagged this pickup.{warn} Fix it and retake the photo, or override with a reason.</Notice>
      {r.decision_id ? (
        <Row wrap>
          <View style={{ flex: 1, minWidth: 200 }}><Field label="Override reason" value={reason} onChangeText={setReason} placeholder="Cooler is under the bags; label checked by hand" /></View>
          <Button small variant="secondary" title="Override" busy={busy === 'ov'} disabled={reason.trim().length < 3}
            onPress={async () => { const ok = await run('ov', () => overrideDecision(r.decision_id!, 'overridden', reason)); if (ok !== undefined) setOverriddenKey(key); }} />
        </Row>
      ) : null}
      {error ? <Notice>{error}</Notice> : null}
    </View>
  );
}

// --- Farm staffing & yield advisor ---------------------------------------------------------
type Insights = {
  source: 'model' | 'deterministic'; fallback_reason: string | null;
  baseline: { velocity: { avg_daily_orders: number; last_7_avg: number; trend_pct: number; projected_next_7_days: number }; yield_variance: { item: string; avg_variance_pct: number; samples: number }[]; shift: { crates_per_hour: number | null } };
  recommendation: { headcount: number; pay_type: 'hourly' | 'per_crate'; rate_cents: number; prep_lead_minutes: number; tips: string[] };
};

export function FarmInsightsCard({ farmId }: { farmId: string }) {
  const [data, setData] = useState<Insights | null>(null);
  const { run, busy, error } = useAction();
  const load = async () => { const r = await run('load', () => api.get<Insights>(`/api/v1/ai/farm-insights?farm_id=${farmId}`)); if (r) setData(r); };
  return (
    <Card tone="alt">
      <Row style={{ justifyContent: 'space-between' }} wrap>
        <H3>📈 Staffing & yield advisor</H3>
        <Button small variant="secondary" title={data ? 'Refresh' : 'Get advice'} busy={busy === 'load'} onPress={load} />
      </Row>
      {error ? <Notice>{error}</Notice> : null}
      {data ? (
        <View style={{ gap: 6 }}>
          <P small muted>{data.source === 'model' ? 'Gemma-assisted, within safe bounds of your own history' : 'Calculated from your order history (AI not available)'}</P>
          <MoneyRow label="Orders / day (last 7)" value={`${data.baseline.velocity.last_7_avg} (${data.baseline.velocity.trend_pct >= 0 ? '+' : ''}${data.baseline.velocity.trend_pct}%)`} />
          <MoneyRow label="Projected next 7 days" value={`${data.baseline.velocity.projected_next_7_days} orders`} />
          <MoneyRow label="Suggested workers per shift" value={String(data.recommendation.headcount)} bold />
          <MoneyRow label={`Suggested pay (${data.recommendation.pay_type === 'hourly' ? 'per hour' : 'per crate'})`} value={money(data.recommendation.rate_cents)} bold />
          <MoneyRow label="Prep lead time to list" value={`${data.recommendation.prep_lead_minutes} min`} />
          {data.baseline.yield_variance.slice(0, 3).map((y) => <P key={y.item} small>⚖️ {y.item}: {y.avg_variance_pct > 0 ? '+' : ''}{y.avg_variance_pct}% vs listed weight ({y.samples} orders)</P>)}
          {data.recommendation.tips.map((t, i) => <P key={i} small>• {t}</P>)}
        </View>
      ) : <P small muted>Recommends shift headcount, pay and prep lead time from your orders, weights and past shifts.</P>}
    </Card>
  );
}

// --- Admin AI console ----------------------------------------------------------------------
type Batch = { order_ids: string[]; farm_ids: string[]; total_miles: number; total_minutes: number; max_cold_chain_transit_min: number | null; total_weight_lbs: number; vehicle_required: string; needs_cooler: boolean; hybrid_shift_id: string | null; rationale?: string };
type Plan = { source: string; model?: string; fallback_reason?: string; batches: Batch[]; rejected: { order_ids: string[]; reason: string }[]; orders: number };
type Review = { kind: string; facts: Record<string, unknown>; recommendation: { suggested_action: string; confidence: number; findings: string[] } | null; source: string; fallback_reason?: string | null; note: string };
type ProviderStatus = { provider: 'local' | 'gemini'; url?: string; reachable: boolean; models: Record<string, string>; available: string[]; missing: string[]; error?: string };
type Status = { enabled: boolean; reachable: boolean; providers?: ProviderStatus[]; models: Record<string, string>; available: string[]; missing?: string[]; timeout_ms: number; error?: string; hint?: string };
const PROVIDER_LABEL = { local: 'Local server (Ollama)', gemini: 'Google Gemini API (hosted Gemma)' } as const;
type Decision = { id: string; feature: string; model: string; source: string; status: string; latency_ms: number | null; human_override: string; error: string | null; created_at: string };

export function AiConsole() {
  const { data: status } = useApi<Status>('/api/v1/ai/status', 60000);
  const { data: queues } = useApi<{ compliance: { id: string; farm_name: string; doc_type: string }[]; disputes: { id: string; category: string; farm_name: string | null; status: string }[] }>('/api/admin/queues');
  const { data: decisions } = useApi<Decision[]>('/api/v1/ai/decisions');
  const [plan, setPlan] = useState<Plan | null>(null);
  const [reviews, setReviews] = useState<Record<string, Review>>({});
  const { run, busy, error } = useAction();
  const review = async (key: string, body: object) => { const r = await run(key, () => api.post<Review>('/api/v1/ai/review-evidence', body)); if (r) setReviews((x) => ({ ...x, [key]: r })); };
  return (
    <View style={{ gap: 12 }}>
      <Card>
        <H3>Gemma providers</H3>
        {!status ? <Loading /> : !status.enabled ? <Notice tone="amber">AI is off. Add GEMINI_API_KEY to .env (hosted Gemma) or AI_BASE_URL (local Ollama), then restart the server. Until then every feature uses its deterministic fallback.</Notice> : (
          <View style={{ gap: 8 }}>
            <P small muted>Tried in this order. If one fails or times out, the next one answers.</P>
            {(status.providers ?? []).map((p, i) => (
              <View key={p.provider} style={{ gap: 2 }}>
                <Row wrap gap={6}><P small>{i + 1}. {PROVIDER_LABEL[p.provider]}</P>{p.reachable ? <Badge>Reachable</Badge> : <Badge tone="red">Unreachable</Badge>}</Row>
                {p.error ? <P small muted>{p.error}</P> : null}
                {Object.entries(p.models).map(([role, m]) => <P key={role} small muted>{role}: {m} {p.available.includes(m) ? '✓' : p.provider === 'local' ? '(not pulled)' : '(not listed for this key)'}</P>)}
              </View>
            ))}
          </View>
        )}
      </Card>
      {error ? <Notice>{error}</Notice> : null}
      <Card>
        <Row style={{ justifyContent: 'space-between' }} wrap>
          <H3>Smart batching & Pick + Deliver bundles</H3>
          <Button small title="Optimize dispatch" busy={busy === 'plan'} onPress={async () => { const r = await run('plan', () => api.post<Plan>('/api/v1/ai/optimize-dispatch')); if (r) setPlan(r); }} />
        </Row>
        {plan ? (
          <View style={{ gap: 8 }}>
            <P small muted>{plan.orders} unassigned orders · {plan.source === 'model' ? `planned by ${plan.model}, re-checked for the 90-min cold-chain limit and capacity` : `deterministic planner${plan.fallback_reason ? ` (AI ${plan.fallback_reason})` : ''}`}</P>
            {plan.batches.length === 0 ? <Empty>No orders waiting for a driver.</Empty> : (
              <Grid min={280}>
                {plan.batches.map((b, i) => (
                  <Card key={i} tone={b.needs_cooler ? 'cold' : undefined}>
                    <H3>Loop {i + 1} · {b.order_ids.length} order{b.order_ids.length === 1 ? '' : 's'}</H3>
                    <P small>{b.total_miles} mi · ~{b.total_minutes} min · {b.total_weight_lbs} lb · {b.vehicle_required.replace('_', ' ')}</P>
                    {b.max_cold_chain_transit_min != null ? <P small>❄️ Longest cold transit {b.max_cold_chain_transit_min} min (limit 90)</P> : null}
                    {b.hybrid_shift_id ? <Badge tone="amber">🌾 Pair with a harvest shift</Badge> : null}
                    {b.rationale ? <P small muted>{b.rationale}</P> : null}
                  </Card>
                ))}
              </Grid>
            )}
            {plan.rejected.map((r, i) => <Notice key={i} tone="amber">Rejected AI loop ({r.order_ids.length} orders): {r.reason}</Notice>)}
          </View>
        ) : <P small muted>Groups ready orders into multi-stop loops. AI suggestions are re-timed and rejected if they break the 90-minute cold-chain limit or vehicle capacity.</P>}
      </Card>
      <Card>
        <H3>Evidence review (advisory)</H3>
        {!queues ? <Loading /> : (
          <View style={{ gap: 8 }}>
            {[...queues.compliance.map((d) => ({ key: `c${d.id}`, label: `📄 ${d.farm_name}: ${d.doc_type.replace(/_/g, ' ')}`, body: { compliance_doc_id: d.id } })),
              ...queues.disputes.filter((d) => ['open', 'investigating'].includes(d.status)).map((d) => ({ key: `d${d.id}`, label: `⚠️ Dispute: ${d.category.replace(/_/g, ' ')}${d.farm_name ? ` · ${d.farm_name}` : ''}`, body: { dispute_id: d.id } }))]
              .map((x) => (
                <View key={x.key} style={{ gap: 4 }}>
                  <Row style={{ justifyContent: 'space-between' }} wrap><P small>{x.label}</P><Button small variant="secondary" title="AI review" busy={busy === x.key} onPress={() => review(x.key, x.body)} /></Row>
                  {reviews[x.key] ? (
                    <Notice tone="amber">
                      {reviews[x.key].recommendation ? `Suggests: ${reviews[x.key].recommendation!.suggested_action.replace(/_/g, ' ')} (${Math.round(reviews[x.key].recommendation!.confidence * 100)}%). ${reviews[x.key].recommendation!.findings.join(' ')}` : `No AI read${reviews[x.key].fallback_reason ? ` (${reviews[x.key].fallback_reason})` : ''}.`}
                      {` Facts: ${Object.entries(reviews[x.key].facts).filter(([, v]) => v != null).map(([k, v]) => `${k.replace(/_/g, ' ')}=${String(v)}`).join(', ')}. ${reviews[x.key].note}`}
                    </Notice>
                  ) : null}
                </View>
              ))}
            {!queues.compliance.length && !queues.disputes.length ? <Empty>Nothing waiting for review.</Empty> : null}
          </View>
        )}
      </Card>
      <Card>
        <H3>AI decision log</H3>
        {!decisions ? <Loading /> : decisions.length === 0 ? <Empty>No AI decisions yet.</Empty> : decisions.slice(0, 25).map((d) => (
          <P key={d.id} small>{new Date(d.created_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} · {d.feature.replace(/_/g, ' ')} · {d.model} ({d.source}) · {d.status}{d.latency_ms != null ? ` · ${d.latency_ms} ms` : ''}{d.human_override !== 'none' ? ` · ${d.human_override}` : ''}</P>
        ))}
      </Card>
    </View>
  );
}

// --- On-device models (dev / store builds only) ----------------------------------------------
type DeviceModel = { name: DeviceModelName; url: string; size: string | null; purpose: string | null };

/** Download / remove the on-device Gemma models. Hidden in Expo Go and on web, where they can't run. */
export function DeviceAiCard() {
  const { data } = useApi<{ models: DeviceModel[] }>(hasNativeGemma() ? '/api/v1/ai/device-models' : null, 0);
  const [installed, setInstalled] = useState<string[] | null>(null);
  const [pct, setPct] = useState<Record<string, number>>({});
  const [auto, setAuto] = useState<AutoDownloadState>(autoDownloadState());
  const { run, busy, error } = useAction();
  useEffect(() => {
    let live = true;
    const load = async () => {
      const m = await installedModels().catch(() => null);
      if (live && m) setInstalled(m);
    };
    load().catch(() => {});
    const off = onAutoDownload((s) => {
      if (!live) return;
      setAuto(s);
      if (!s) load().catch(() => {});
    });
    return () => { live = false; off(); };
  }, []);
  if (!hasNativeGemma() || !data?.models.length) return null;
  const refresh = () => installedModels().then(setInstalled);
  return (
    <Card>
      <H3>📱 On-device AI</H3>
      <P small muted>Runs photo checks and voice commands on this phone, even without signal. The app downloads these by itself the next time you are on Wi-Fi. Until then, checks run on the HarvestRun server.</P>
      {data.models.map((m) => {
        const has = installed?.includes(m.name);
        return (
          <Row key={m.name} wrap style={{ justifyContent: 'space-between' }}>
            <View style={{ flex: 1, minWidth: 200 }}>
              <P small>{m.purpose ?? m.name}</P>
              <P small muted>{m.name}{m.size ? ` · ${m.size}` : ''}</P>
            </View>
            {auto?.name === m.name && !auto.error ? (
              <Badge tone="gray">Downloading on Wi-Fi {auto.pct}%</Badge>
            ) : has ? (
              <Row gap={6}>
                <Badge>Ready</Badge>
                <Button small variant="secondary" title="Remove" busy={busy === `rm-${m.name}`} onPress={() => run(`rm-${m.name}`, async () => { await removeDeviceModel(m.name); await refresh(); })} />
              </Row>
            ) : (
              <Button small title={busy === `dl-${m.name}` ? `Downloading ${pct[m.name] ?? 0}%` : 'Download'} busy={busy === `dl-${m.name}`}
                onPress={() => run(`dl-${m.name}`, async () => {
                  await downloadDeviceModel(m.name, m.url, (p) => setPct((x) => ({ ...x, [m.name]: p })));
                  await refresh();
                })} />
            )}
          </Row>
        );
      })}
      {auto?.error ? <Notice tone="amber">Automatic download of {auto.name} stopped: {auto.error}. Tap Download to retry.</Notice> : null}
      {error ? <Notice>{error}</Notice> : null}
    </Card>
  );
}
