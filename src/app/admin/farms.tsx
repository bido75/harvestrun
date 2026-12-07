import { useState } from 'react';
import { Pressable, View } from 'react-native';
import { AuditHistory, type AuditRow } from '@/components/admin/audit-history';
import { DocViewer, Feedback, ReasonPicker, daysLabel, expiryTone, pretty, useAdminAction } from '@/components/admin/shell';
import { Badge, Button, Card, Chip, Columns, Divider, Empty, Field, H2, H3, Loading, P, Row, ToggleRow } from '@/components/ui';
import { colors } from '@/constants/theme';
import { DOC_LABEL, type FarmCapability } from '@/domain/admin';
import { api } from '@/lib/api';
import { ago } from '@/lib/format';
import { useApi } from '@/lib/use-api';

type Filter = 'pending_review' | 'meat_pending' | 'expiring' | 'active' | 'suspended';
const FILTERS: { value: Filter; label: string }[] = [
  { value: 'pending_review', label: 'Pending review' },
  { value: 'meat_pending', label: 'Meat certification pending' },
  { value: 'expiring', label: 'Expiring docs (<30 days)' },
  { value: 'active', label: 'Active' },
  { value: 'suspended', label: 'Suspended' },
];
type FarmRow = { id: string; name: string; owner_name: string; onboarding_status: string; pending_docs: number; next_expiry: string | null; meat_verified: boolean;
  can_sell_produce: boolean; can_sell_meat: boolean; can_post_labor_shifts: boolean; suspended_at: string | null };
type Doc = { id: string; doc_type: string; status: string; upload_id: string | null; mime_type: string | null; inspection_number: string | null; expires_at: string | null;
  days_left: number | null; review_notes: string | null; reason_code: string | null; resubmission_requested: boolean; reviewer_name: string | null; created_at: string };
type Detail = { farm: FarmRow & { address: string; owner_email: string; owner_phone: string | null; usda_inspection_number: string | null; fsma_compliant: boolean; wps_attested: boolean;
  suspension_reason: string | null; commission_rate: number; w9_status: string }; docs: Doc[]; items: { meat: number; other: number }; history: AuditRow[] };

export default function AdminFarms() {
  const [filter, setFilter] = useState<Filter>('pending_review');
  const [selected, setSelected] = useState<string | null>(null);
  const { data } = useApi<{ counts: Record<Filter, number>; farms: FarmRow[] }>(`/api/admin/farms?filter=${filter}`);
  return (
    <View style={{ gap: 12 }}>
      <Row wrap>{FILTERS.map((f) => <Chip key={f.value} label={`${f.label}${data?.counts ? ` · ${data.counts[f.value]}` : ''}`} on={filter === f.value} onPress={() => { setFilter(f.value); setSelected(null); }} />)}</Row>
      <Columns ratio={0.8}
        left={!data ? <Loading /> : data.farms.length === 0 ? <Empty>Nothing in this queue.</Empty> : (
          <View style={{ gap: 8 }}>
            {data.farms.map((f) => (
              <Pressable key={f.id} onPress={() => setSelected(f.id)} accessibilityRole="button">
                <Card tone={selected === f.id ? 'alt' : undefined}>
                  <Row style={{ justifyContent: 'space-between' }}><H3>{f.name}</H3><Badge tone={f.suspended_at ? 'red' : f.onboarding_status === 'approved' ? 'green' : 'amber'}>{f.suspended_at ? 'suspended' : pretty(f.onboarding_status)}</Badge></Row>
                  <P small muted>{f.owner_name}{f.pending_docs ? ` · ${f.pending_docs} doc(s) to review` : ''}{f.next_expiry ? ` · next expiry ${f.next_expiry.slice(0, 10)}` : ''}</P>
                  <Row wrap>
                    <Badge tone={f.can_sell_produce ? 'green' : 'gray'}>Produce</Badge>
                    <Badge tone={f.can_sell_meat && f.meat_verified ? 'green' : 'gray'}>Meat{f.can_sell_meat && !f.meat_verified ? ' (unverified)' : ''}</Badge>
                    <Badge tone={f.can_post_labor_shifts ? 'green' : 'gray'}>Labor shifts</Badge>
                  </Row>
                </Card>
              </Pressable>
            ))}
          </View>
        )}
        right={selected ? <FarmInspector farmId={selected} /> : <Empty>Pick a farm to open its documents and permissions.</Empty>}
      />
    </View>
  );
}

function FarmInspector({ farmId }: { farmId: string }) {
  const { data } = useApi<Detail>(`/api/admin/farm?id=${farmId}`);
  const { run, busy, error, notice } = useAdminAction();
  const [caps, setCaps] = useState<Partial<Record<FarmCapability, boolean>>>({});
  const [capReason, setCapReason] = useState<string | null>(null);
  const [capNote, setCapNote] = useState('');
  const [suspendReason, setSuspendReason] = useState<string | null>(null);
  if (!data) return <Loading />;
  const f = data.farm;
  const value = (k: FarmCapability) => caps[k] ?? f[k];
  const dirty = Object.entries(caps).some(([k, v]) => v !== f[k as FarmCapability]);
  return (
    <View style={{ gap: 12 }}>
      <Card>
        <Row style={{ justifyContent: 'space-between' }} wrap><H2>{f.name}</H2><Badge tone={f.suspended_at ? 'red' : 'gray'}>{f.suspended_at ? 'Suspended' : pretty(f.onboarding_status)}</Badge></Row>
        <P small muted>{f.address} · {f.owner_name} · {f.owner_email}{f.owner_phone ? ` · ${f.owner_phone}` : ''}</P>
        <P small>Inspection #: {f.usda_inspection_number ?? 'none'} · meat verified: {f.meat_verified ? 'yes' : 'no'} · FSMA: {f.fsma_compliant ? 'yes' : 'no'} · WPS: {f.wps_attested ? 'yes' : 'no'} · W-9: {pretty(f.w9_status)} · listings: {data.items.other} produce, {data.items.meat} meat</P>
        {f.suspension_reason ? <P small style={{ color: colors.danger }}>Suspended: {pretty(f.suspension_reason)}</P> : null}
        <Feedback error={error} notice={notice} />
      </Card>
      <Card>
        <H3>Capabilities</H3>
        <P small muted>Each permission is independent. Meat also needs a verified, unexpired inspection certificate; labor shifts also need the WPS attestation.</P>
        <ToggleRow label="Sell produce, eggs & dairy" value={value('can_sell_produce')} onChange={(v) => setCaps({ ...caps, can_sell_produce: v })} />
        <ToggleRow label="Sell retail meat" hint={f.meat_verified ? 'Inspection verified' : 'Inspection not verified yet'} value={value('can_sell_meat')} onChange={(v) => setCaps({ ...caps, can_sell_meat: v })} />
        <ToggleRow label="Post labor shifts" value={value('can_post_labor_shifts')} onChange={(v) => setCaps({ ...caps, can_post_labor_shifts: v })} />
        {dirty ? (
          <>
            <ReasonPicker group="farm_capability" value={capReason} onChange={setCapReason} />
            <Field label="Note to the farmer (optional)" value={capNote} onChangeText={setCapNote} />
            <Row><Button small title="Apply permission changes" disabled={!capReason} busy={busy === 'caps'}
              onPress={async () => { if (await run('caps', () => api.post('/api/admin/farm-capabilities', { farm_id: farmId, ...caps, reason_code: capReason, note: capNote || null }), 'Permissions updated')) { setCaps({}); setCapReason(null); setCapNote(''); } }} />
              <Button small variant="ghost" title="Discard" onPress={() => setCaps({})} /></Row>
          </>
        ) : null}
        <Divider />
        <ReasonPicker group="farm_suspend" value={suspendReason} onChange={setSuspendReason} label={f.suspended_at ? 'Reinstate reason' : 'Suspension reason'} />
        <Button small variant={f.suspended_at ? 'secondary' : 'danger'} title={f.suspended_at ? 'Reinstate farm' : 'Suspend farm'} disabled={!suspendReason} busy={busy === 'susp'}
          onPress={() => run('susp', () => api.post('/api/admin/farm-suspend', { farm_id: farmId, suspend: !f.suspended_at, reason_code: suspendReason }), f.suspended_at ? 'Farm reinstated' : 'Farm suspended')} />
      </Card>
      <H3>Documents</H3>
      {data.docs.length === 0 ? <Empty>No documents uploaded yet.</Empty> : data.docs.map((d) => <DocCard key={d.id} doc={d} />)}
      <AuditHistory rows={data.history} />
    </View>
  );
}

function DocCard({ doc }: { doc: Doc }) {
  const { run, busy, error, notice } = useAdminAction();
  const [inspection, setInspection] = useState(doc.inspection_number ?? '');
  const [expires, setExpires] = useState(doc.expires_at?.slice(0, 10) ?? '');
  const [reason, setReason] = useState<string | null>(null);
  const [mode, setMode] = useState<'reject' | 'resubmit'>('resubmit');
  const [note, setNote] = useState('');
  const isMeat = ['usda_grant_of_inspection', 'state_meat_inspection'].includes(doc.doc_type);
  const pending = doc.status === 'pending';
  const review = (decision: 'approve' | 'reject' | 'resubmit') => run(decision, () => api.post('/api/admin/farm-doc-review', {
    doc_id: doc.id, decision, reason_code: decision === 'approve' ? null : reason, note: note || null,
    inspection_number: isMeat ? inspection || null : undefined, expires_at: expires || null,
  }), decision === 'approve' ? 'Approved' : decision === 'resubmit' ? 'Resubmission requested' : 'Rejected');
  return (
    <Card tone={pending ? 'warn' : undefined}>
      <Row style={{ justifyContent: 'space-between' }} wrap>
        <H3>{DOC_LABEL[doc.doc_type] ?? pretty(doc.doc_type)}</H3>
        <Row><Badge tone={doc.status === 'approved' ? 'green' : doc.status === 'pending' ? 'amber' : 'red'}>{doc.resubmission_requested ? 'resubmit requested' : doc.status}</Badge>
          <Badge tone={expiryTone(doc.days_left)}>{daysLabel(doc.days_left)}</Badge></Row>
      </Row>
      <P small muted>Uploaded {ago(doc.created_at)}{doc.reviewer_name ? ` · reviewed by ${doc.reviewer_name}` : ''}{doc.reason_code ? ` · ${pretty(doc.reason_code)}` : ''}</P>
      {doc.review_notes ? <P small>{doc.review_notes}</P> : null}
      <DocViewer uploadId={doc.upload_id} mime={doc.mime_type} label={DOC_LABEL[doc.doc_type]} />
      {pending ? (
        <>
          <Row wrap>
            {isMeat ? <Field label="Verify establishment / inspection #" value={inspection} onChangeText={setInspection} autoCapitalize="characters" /> : null}
            <Field label="Verify expiry (YYYY-MM-DD)" value={expires} onChangeText={setExpires} placeholder="2027-06-30" />
          </Row>
          <Button small title="Approve" busy={busy === 'approve'} onPress={() => review('approve')} />
          <Divider />
          <Row><Chip label="Request resubmission" on={mode === 'resubmit'} onPress={() => { setMode('resubmit'); setReason(null); }} /><Chip label="Reject" on={mode === 'reject'} onPress={() => { setMode('reject'); setReason(null); }} /></Row>
          <ReasonPicker group={mode === 'resubmit' ? 'farm_doc_resubmit' : 'farm_doc_reject'} value={reason} onChange={setReason} />
          <Field label="Extra note (optional)" value={note} onChangeText={setNote} />
          <Button small variant={mode === 'reject' ? 'danger' : 'secondary'} title={mode === 'reject' ? 'Reject' : 'Send resubmission request'} disabled={!reason} busy={busy === mode} onPress={() => review(mode)} />
        </>
      ) : null}
      <Feedback error={error} notice={notice} />
    </Card>
  );
}
