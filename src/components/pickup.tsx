// Zero-touch pickup for delivery couriers. Scan the farm's QR → the sealed manifest fills in
// read-only → one photo of the sealed packages in the cooler → Gemma cross-checks it against the
// manifest → "Confirm Match & Start Transit". No weights, counts or temperatures are typed here.
// With no model (or an unsure one) the courier ticks a by-eye checklist instead, without opening anything.
import { useEffect, useState } from 'react';
import { Image, View } from 'react-native';
import { CUT_OPTIONS } from '@/domain/livestock';
import { applicableChecks, parseKeypadNumber, type CheckKey, type ManualChecks, type PickupManifest } from '@/domain/pickup';
import { autoDownloadState, hasNativeGemma, installedModels, onAutoDownload, DEVICE_MODELS, type AutoDownloadState } from '@/lib/ai/native-gemma';
import { crossCheckPickupPhoto, overrideDecision, type CrossCheckOutcome } from '@/lib/ai/vision';
import { api } from '@/lib/api';
import { takePhoto } from '@/lib/device';
import { useAction } from '@/lib/hooks';
import { colors } from '@/constants/theme';
import { QrScanner } from './qr-scanner';
import { Badge, Button, Card, Field, H3, Notice, P, Row, ToggleRow } from './ui';

type Scan = { order_id: string; manifest: PickupManifest; checks: { key: CheckKey; label: string }[] };
const CUT_LABEL = Object.fromEntries(CUT_OPTIONS.map((c) => [c.value, c.label])) as Record<string, string>;
const WHY: Record<string, string> = {
  disabled: 'no AI model is set up for this app yet',
  timeout: 'the model took too long',
  invalid_output: 'the model gave an unreadable answer',
  error: 'the model could not be reached',
  unsupported_image: 'that photo format can’t be read by the model',
  network: 'no signal',
};
const SOURCE = { device: 'On-device Gemma 4 E2B', server: 'Gemma (server)', fallback: 'No AI model answered' } as const;

/** Where the cross-check will run on this phone, in plain words. */
function useModelStatus() {
  const [installed, setInstalled] = useState<boolean | null>(hasNativeGemma() ? null : false);
  const [dl, setDl] = useState<AutoDownloadState>(autoDownloadState());
  const downloading = !!dl && !dl.error;
  useEffect(() => (hasNativeGemma() ? onAutoDownload(setDl) : undefined), []);
  // Re-check what is installed on mount and whenever a download finishes.
  useEffect(() => {
    if (!hasNativeGemma() || downloading) return;
    let live = true;
    installedModels().then((m) => live && setInstalled(m.includes(DEVICE_MODELS.vision)), () => live && setInstalled(false));
    return () => { live = false; };
  }, [downloading]);
  if (!hasNativeGemma()) return 'This app build has no on-device model, so the photo goes to the Gemma server.';
  if (installed) return 'On-device Gemma 4 E2B is ready.';
  if (downloading) return `On-device Gemma is downloading (${dl!.pct}%). Until it finishes, the photo goes to the Gemma server.`;
  return 'On-device Gemma is not downloaded yet (it downloads by itself on Wi-Fi). The photo goes to the Gemma server meanwhile.';
}

function mark(ok: boolean | null | undefined, checking: boolean) {
  if (ok === true) return <Badge tone="green">✓</Badge>;
  if (ok === false) return <Badge tone="red">✗</Badge>;
  return <Badge tone="gray">{checking ? '…' : '○'}</Badge>;
}

function ManifestRow({ label, value, check, ok, checking }: { label: string; value: string; check?: CheckKey; ok: boolean | null | undefined; checking: boolean }) {
  return (
    <Row style={{ justifyContent: 'space-between', borderBottomWidth: 1, borderColor: colors.border, paddingVertical: 6 }}>
      <View style={{ flex: 1 }}><P small muted>🔒 {label}</P><P style={{ fontWeight: '700' }}>{value}</P></View>
      {check ? mark(ok, checking) : null}
    </Row>
  );
}

/** The farmer's sealed record. Every field is read-only; ✓ marks fields Gemma confirmed in the photo. */
export function ManifestCard({ m, rows, checking }: { m: PickupManifest; rows: Partial<Record<CheckKey, boolean | null>>; checking: boolean }) {
  const tag = m.ear_tags.length ? m.ear_tags.map((t) => `#${t}`).join(', ') : '—';
  const cuts = m.lines.filter((l) => l.cut_sheet).map((l) => `${l.ear_tag ? `#${l.ear_tag}: ` : ''}${l.cut_sheet!.cuts.map((c) => CUT_LABEL[c] ?? c).join(', ')}${l.cut_sheet!.keep_offal ? ', keep offal' : ''}${l.cut_sheet!.notes ? ` (${l.cut_sheet!.notes})` : ''}`);
  const row = (label: string, value: string, check?: CheckKey) => <ManifestRow key={label} label={label} value={value} check={check} ok={check ? rows[check] : undefined} checking={checking} />;
  return (
    <Card tone="alt">
      <Row style={{ justifyContent: 'space-between' }} wrap><H3>Cross-Check Manifest</H3><Badge tone="cold">From the farm’s QR · read-only</Badge></Row>
      {row('Order ID', `${m.order_label} · ${m.farm_name}`, m.ear_tags.length ? undefined : 'label')}
      {row(m.live_animal ? 'Ear tag' : 'Ear tag / Lot ID', tag, m.ear_tags.length ? 'label' : undefined)}
      {row('Final weight (farm scale)', m.final_weight_lbs != null ? `${m.final_weight_lbs} lb` : 'Not sold by weight')}
      {row(m.live_animal ? 'Animals' : 'Sealed packages', String(m.package_count), 'count')}
      {!m.live_animal ? row('Tamper-evident seals', 'Sealed by the farm. Do not open.', 'seal') : null}
      {m.requires_cold_chain ? row('Cold chain', `Farm logged ${m.farmer_verified_temp_f}°F · keep ≤ ${m.max_temp_f}°F in an insulated cooler with ice packs`, 'cooler') : row('Cold chain', 'Not required')}
      {cuts.length ? row('Cut sheet', cuts.join(' · ')) : null}
      {row('Contents', m.lines.map((l) => `${l.emoji ?? ''} ${l.name} × ${l.quantity}`).join(', '))}
      {m.customer_drop_off_notes ? row('Customer drop-off notes', m.customer_drop_off_notes) : null}
    </Card>
  );
}

export function ZeroTouchPickup({ orderId, onDone }: { orderId: string; onDone: () => void }) {
  const { run, busy, error, setError } = useAction();
  const status = useModelStatus();
  const [qr, setQr] = useState<string | null>(null);
  const [scan, setScan] = useState<Scan | null>(null);
  const [photo, setPhoto] = useState<{ id: string; uri: string } | null>(null);
  const [res, setRes] = useState<{ photoId: string; out: CrossCheckOutcome } | null>(null);
  const [manual, setManual] = useState<ManualChecks>({});
  const [reason, setReason] = useState('');
  const [overridden, setOverridden] = useState<string | null>(null);
  const [legacyTemp, setLegacyTemp] = useState('');

  const onCode = async (code: string) => {
    setError(null);
    const s = await run('scan', () => api.post<Scan>('/api/v1/orders/scan-qr', { qr_token: code, order_id: orderId }));
    if (s && s.order_id !== orderId) { setError('That QR code is for a different order'); return; }
    if (s) { setQr(code); setScan(s); }
  };

  // Gemma runs as soon as the photo is uploaded. Results are keyed by the photo; a retake starts fresh.
  useEffect(() => {
    if (!scan || !photo) return;
    let live = true;
    crossCheckPickupPhoto({ manifest: scan.manifest, uploadId: photo.id, localUri: photo.uri })
      .then((out) => live && setRes({ photoId: photo.id, out }))
      .catch(() => live && setRes({ photoId: photo.id, out: { decision_id: null, verdict: 'unavailable', result: null, checks: [], discrepancies: [], source: 'fallback', fallback_reason: 'network' } }));
    return () => { live = false; };
  }, [scan, photo]);

  if (!scan) {
    return (
      <View style={{ gap: 8 }}>
        <H3>1. Scan the farm’s pickup QR</H3>
        <P small muted>Everything fills in from the farm’s sealed record. You don’t weigh, count, or open anything.</P>
        <QrScanner onCode={onCode} />
        {busy === 'scan' ? <P small muted>Loading the manifest…</P> : null}
        {error ? <Notice>{error}</Notice> : null}
      </View>
    );
  }

  const m = scan.manifest;
  const r = res && photo && res.photoId === photo.id ? res.out : null;
  const checking = !!photo && !r;
  const rows: Partial<Record<CheckKey, boolean | null>> = Object.fromEntries((r?.checks ?? []).map((c) => [c.key, c.ok]));
  const isOverridden = !!r && overridden === photo?.id;
  const needManual = !!r && (r.verdict === 'unavailable' || r.verdict === 'unsure' || (r.verdict === 'mismatch' && isOverridden));
  const manualDone = applicableChecks(m).every((c) => manual[c.key] === true);
  // Orders made ready before farms logged a holding temp carry none; the server takes one cooler reading from the courier for those only.
  const needTemp = m.requires_cold_chain && m.farmer_verified_temp_f == null;
  const tempF = parseKeypadNumber(legacyTemp);
  const tempOk = !needTemp || (!Number.isNaN(tempF) && tempF <= m.max_temp_f);
  const canGo = !!photo && !!r && tempOk && (r.verdict === 'match' || (needManual && manualDone));

  const shoot = async () => {
    const uri = await takePhoto(); if (!uri) return;
    const id = await run('photo', () => api.upload('cooler_pickup', uri));
    if (id) { setPhoto({ id, uri }); setManual({}); setReason(''); }
  };
  const confirm = async () => {
    const done = await run('pickup', () => api.post(`/api/orders/${orderId}/pickup`, { qr_token: qr, cooler_photo_upload_id: photo!.id, manual_checks: needManual ? manual : undefined, temperature_f: needTemp ? tempF : undefined }));
    if (done) onDone();
  };

  return (
    <View style={{ gap: 8 }}>
      <Badge>✓ QR scanned · signed by {m.farm_name}</Badge>
      <ManifestCard m={m} rows={rows} checking={checking} />

      <H3>2. One photo, then go</H3>
      <P small muted>{m.live_animal
        ? 'Load the animal, then take one photo showing the ear tag and the animal secured in your trailer.'
        : `Place the sealed ${m.package_count === 1 ? 'package' : 'packages'} in your ${m.requires_cold_chain ? 'open insulated cooler with ice packs' : 'cargo area'} and take one photo with the label facing up. Don’t open or unwrap anything.`}</P>
      <P small muted>🤖 {status}</P>
      {photo ? <Image source={{ uri: api.fileUrl(photo.id) }} style={{ width: 160, height: 120, borderRadius: 8 }} /> : null}
      <Button small variant="secondary" title={photo ? 'Retake verification photo' : '📷 Take verification photo'} busy={busy === 'photo'} onPress={shoot} />

      {checking ? <P small muted>🔎 Gemma is cross-checking the photo against the manifest…</P> : null}
      {r?.verdict === 'match' ? (
        <Notice tone="green">{(r.checks ?? []).map((c) => `✓ ${c.label}`).join('\n')}{'\n'}Checked by {SOURCE[r.source]} ({Math.round((r.result?.confidence ?? 0) * 100)}% sure).</Notice>
      ) : null}
      {r?.verdict === 'mismatch' && !isOverridden ? (
        <View style={{ gap: 6 }}>
          <Notice>⚠️ Manifest mismatch. Don’t leave the farm yet.{'\n'}{r.discrepancies.map((d) => `• ${d}`).join('\n')}{'\n'}Show this to the farmer, fix it together, and retake the photo.</Notice>
          {r.decision_id ? (
            <Row wrap>
              <View style={{ flex: 1, minWidth: 200 }}><Field label="Or override with a reason (the farm is notified)" value={reason} onChangeText={setReason} placeholder="Second package was under the ice pack; farmer confirmed" /></View>
              <Button small variant="secondary" title="Override" busy={busy === 'ov'} disabled={reason.trim().length < 3}
                onPress={async () => { const ok = await run('ov', () => overrideDecision(r.decision_id!, 'overridden', reason)); if (ok !== undefined) setOverridden(photo!.id); }} />
            </Row>
          ) : null}
        </View>
      ) : null}
      {needManual ? (
        <Card tone="warn">
          <H3>Manual cross-check</H3>
          <P small>{r!.verdict === 'unavailable'
            ? `The AI cross-check didn’t run${r!.fallback_reason ? ` (${WHY[r!.fallback_reason] ?? r!.fallback_reason})` : ''}. Check each item by eye against the manifest above. Don’t open or touch the food.`
            : r!.verdict === 'unsure'
              ? `Gemma wasn’t sure (${Math.round((r!.result?.confidence ?? 0) * 100)}%).${r!.discrepancies.length ? ` It noted: ${r!.discrepancies.join('; ')}.` : ''} Check each item by eye.`
              : 'Override recorded. Confirm each item by eye.'}</P>
          {applicableChecks(m).map((c) => <ToggleRow key={c.key} label={c.label} value={manual[c.key] === true} onChange={(v) => setManual({ ...manual, [c.key]: v })} />)}
        </Card>
      ) : null}

      {needTemp ? (
        <Card tone="warn">
          <P small>This order was sealed before the farm logged a holding temperature. Read the cooler thermometer once (it must be {m.max_temp_f}°F or below).</P>
          <Field label="Cooler temperature (°F)" value={legacyTemp} onChangeText={setLegacyTemp} keyboardType="decimal-pad" />
          {!Number.isNaN(tempF) && tempF > m.max_temp_f ? <Notice>Above {m.max_temp_f}°F. Ask the farm to chill the packages before you leave.</Notice> : null}
        </Card>
      ) : null}
      {error ? <Notice>{error}</Notice> : null}
      <Button title="Confirm Match & Start Transit" busy={busy === 'pickup'} disabled={!canGo} onPress={confirm} />
    </View>
  );
}
