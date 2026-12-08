// Trust & safety UI: the SOS button, the selfie re-check, and two-way ratings with tags.
import { useState } from 'react';
import { Alert, Linking, Platform, Text, View } from 'react-native';
import { REPORTABLE_KINDS } from '@/domain/incidents';
import { RATING_TAGS, tagLabel, type RatingTarget } from '@/domain/ratings';
import { api, ApiError } from '@/lib/api';
import { currentFix, takeSelfie } from '@/lib/device';
import { useAction } from '@/lib/hooks';
import { useApi } from '@/lib/use-api';
import { Badge, Button, Card, Chip, Field, H3, Notice, P, Row } from './ui';

const confirm = (title: string, body: string) => new Promise<boolean>((resolve) => {
  if (Platform.OS === 'web') { resolve(globalThis.confirm?.(`${title}\n\n${body}`) ?? true); return; }
  Alert.alert(title, body, [{ text: 'Cancel', style: 'cancel', onPress: () => resolve(false) }, { text: 'Send SOS', style: 'destructive', onPress: () => resolve(true) }]);
});

/**
 * Safety & Emergency Assist: shares GPS + farm address with HarvestRun safety ops and the emergency
 * contact, then offers the 911 dialer. The server never calls 911 itself.
 */
export function SosButton({ orderId, shiftId }: { orderId?: string; shiftId?: string }) {
  const { run, busy, error } = useAction();
  const [sent, setSent] = useState<{ emergency_contact_notified: string; safety_ops_notified: string } | null>(null);
  const press = async () => {
    if (!(await confirm('Send an SOS?', 'We share your location and the farm address with HarvestRun safety and your emergency contact.'))) return;
    await run('sos', async () => {
      const fix = await currentFix().catch(() => null); // the server falls back to the last known location
      const r = await api.post<{ emergency_contact_notified: string; safety_ops_notified: string }>('/api/v1/safety/sos',
        { ...(fix ?? {}), order_id: orderId, shift_id: shiftId });
      setSent(r);
    });
  };
  return (
    <View style={{ gap: 6 }}>
      <Row wrap>
        <Button small variant="danger" title="🆘 Safety & SOS" busy={busy === 'sos'} onPress={press} />
        <Button small variant="danger" title="📞 Call 911" onPress={() => Linking.openURL('tel:911')} />
      </Row>
      {sent ? <Notice tone="amber">Safety team alerted{sent.emergency_contact_notified === 'sent' ? ' and your emergency contact texted' : ''}. If you are in danger, call 911 now.</Notice> : null}
      {error ? <Notice>{error} Call 911 if you are in danger.</Notice> : null}
    </View>
  );
}

type SelfieStatus = { next_selfie_required: boolean; last_selfie_verified_at: string | null; completed_gigs: number; latest: { status: string; note: string | null } | null };

/** Shown when a selfie is due (every 15 gigs, or a new device). Going online stays blocked until approved. */
export function SelfieCheck() {
  const { data } = useApi<SelfieStatus>('/api/v1/selfie');
  const { run, busy, error } = useAction();
  if (!data?.next_selfie_required) return null;
  const pending = data.latest?.status === 'pending';
  return (
    <Card tone="warn">
      <H3>🤳 Quick selfie check</H3>
      <P small>For everyone’s safety we confirm it’s you every 15 gigs and on a new phone. A person reviews it, usually within minutes.</P>
      {data.latest?.status === 'rejected' ? <Notice tone="amber">Last selfie not accepted: {data.latest.note ?? 'try better light'}.</Notice> : null}
      {pending ? <Badge tone="amber">Selfie submitted, waiting for review</Badge> : (
        <Button title="Take selfie" busy={busy === 'selfie'} onPress={() => run('selfie', async () => {
          const uri = await takeSelfie();
          if (!uri) return;
          const id = await api.upload('selfie', uri);
          await api.post('/api/v1/selfie', { upload_id: id });
        })} />
      )}
      {error ? <Notice>{error}</Notice> : null}
    </Card>
  );
}

export const isSelfieRequired = (e: unknown) => e instanceof ApiError && e.code === 'selfie_required';

const TARGET_LABEL: Record<RatingTarget, string> = { farm: 'the farm', worker: 'your driver', customer: 'the customer' };

/** 1-5 stars + tags for each side the viewer may rate. */
export function RateCard({ orderId, targets, existing = [] }: { orderId: string; targets: RatingTarget[]; existing?: { target_type: string; rating: number }[] }) {
  const { run, busy, error } = useAction();
  const [stars, setStars] = useState<Record<string, number>>(() => Object.fromEntries(existing.map((r) => [r.target_type, r.rating])));
  const [tags, setTags] = useState<Record<string, string[]>>({});
  const [saved, setSaved] = useState<Record<string, boolean>>(() => Object.fromEntries(existing.map((r) => [r.target_type, true])));
  return (
    <Card>
      <H3>Rate this job</H3>
      {targets.map((t) => (
        <View key={t} style={{ gap: 6 }}>
          <P small muted>How was {TARGET_LABEL[t]}?</P>
          <Row>{[1, 2, 3, 4, 5].map((n) => (
            <Text key={n} onPress={() => { setStars({ ...stars, [t]: n }); setSaved({ ...saved, [t]: false }); }} accessibilityRole="button" accessibilityLabel={`${n} stars for ${TARGET_LABEL[t]}`}
              style={{ fontSize: 26, color: (stars[t] ?? 0) >= n ? '#E0A100' : '#C9C9C9' }}>★</Text>
          ))}</Row>
          {stars[t] ? (
            <>
              <Row wrap gap={6}>{RATING_TAGS[t].map((tag) => {
                const on = (tags[t] ?? []).includes(tag);
                return <Chip key={tag} label={tagLabel(tag)} on={on} onPress={() => { setTags({ ...tags, [t]: on ? (tags[t] ?? []).filter((x) => x !== tag) : [...(tags[t] ?? []), tag] }); setSaved({ ...saved, [t]: false }); }} />;
              })}</Row>
              {saved[t] ? <Badge>Saved</Badge> : (
                <Button small title="Save rating" busy={busy === t} onPress={() => run(t, async () => {
                  await api.post(`/api/orders/${orderId}/review`, { target_type: t, rating: stars[t], tags: tags[t] ?? [] });
                  setSaved((s) => ({ ...s, [t]: true }));
                })} />
              )}
            </>
          ) : null}
        </View>
      ))}
      {error ? <Notice>{error}</Notice> : null}
    </Card>
  );
}

const REPORT_KIND_LABEL: Record<(typeof REPORTABLE_KINDS)[number], string> = {
  theft: 'Theft or missing items', delivery_tampering: 'Tampered package', threat_violence: 'Threats or violence', harassment: 'Harassment',
  identity_fraud: 'Not the person on the profile', fraud: 'Fraud or scam', safety_violation: 'Unsafe conduct', equipment_violation: 'Unsafe equipment use',
  property_damage: 'Property damage', other: 'Something else',
};
type ReportSubject = 'driver' | 'customer' | 'farmer' | 'worker';
const SUBJECT_LABEL: Record<ReportSubject, string> = { driver: 'Driver', customer: 'Customer', farmer: 'Farm', worker: 'Worker' };

/**
 * Report someone from a finished or active order/shift. Not for emergencies (that is the SOS button).
 * The safety team responds within the P1-P4 window and evidence is preserved automatically.
 */
export function ReportProblem({ orderId, shiftId, subjects }: { orderId?: string; shiftId?: string; subjects: ReportSubject[] }) {
  const [open, setOpen] = useState(false);
  const [subject, setSubject] = useState<ReportSubject>(subjects[0]);
  const [kind, setKind] = useState<(typeof REPORTABLE_KINDS)[number] | null>(null);
  const [notes, setNotes] = useState('');
  const [sent, setSent] = useState(false);
  const { run, busy, error } = useAction();
  if (!subjects.length) return null;
  if (sent) return <Notice tone="green">Report sent. The safety team will follow up, and the records from this gig are kept safe.</Notice>;
  if (!open) return <Button small variant="ghost" title="Report a safety or trust problem" onPress={() => setOpen(true)} />;
  return (
    <Card>
      <H3>Report a problem</H3>
      <P small muted>For emergencies, call 911 or use the SOS button. Reports are confidential; the person reported does not see who sent it.</P>
      {subjects.length > 1 ? <Row wrap>{subjects.map((s) => <Chip key={s} label={SUBJECT_LABEL[s]} on={subject === s} onPress={() => setSubject(s)} />)}</Row> : null}
      <Row wrap>{REPORTABLE_KINDS.map((k) => <Chip key={k} label={REPORT_KIND_LABEL[k]} on={kind === k} onPress={() => setKind(k)} />)}</Row>
      <Field label="What happened?" value={notes} onChangeText={setNotes} multiline />
      <Button title="Send report" disabled={!kind || notes.trim().length < 10} busy={busy === 'report'}
        onPress={() => run('report', async () => {
          await api.post('/api/v1/safety/report', { kind, subject, notes, ...(orderId ? { order_id: orderId } : { shift_id: shiftId }) });
          setSent(true);
        })} />
      {error ? <Notice>{error}</Notice> : null}
    </Card>
  );
}
