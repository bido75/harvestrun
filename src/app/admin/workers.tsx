import { useState, type ReactNode } from 'react';
import { Pressable, View } from 'react-native';
import { AuditHistory, type AuditRow } from '@/components/admin/audit-history';
import { TierBadges } from '@/components/compliance';
import { DocViewer, Feedback, ReasonPicker, daysLabel, expiryTone, pretty, useAdminAction } from '@/components/admin/shell';
import { Badge, Button, Card, Chip, Columns, Divider, Empty, Field, Grid, H2, H3, Loading, Notice, P, Row, Segmented } from '@/components/ui';
import { BULK_APPROVE_CONFIDENCE, FCRA_WAITING_DAYS, RETAKE_TEMPLATES } from '@/domain/admin';
import { api } from '@/lib/api';
import { ago } from '@/lib/format';
import { useApi } from '@/lib/use-api';

const STATUSES = ['consider', 'pending', 'invitation_sent', 'clear', 'suspended'] as const;
type Status = (typeof STATUSES)[number];
type WorkerRow = { user_id: string; full_name: string; email: string; vehicle_type: string; bg_check_status: string; checkr_result: string | null; fcra_stage: string;
  fcra_pre_adverse_at: string | null; background_updated_at: string | null; strike_count: number };

export default function AdminWorkers() {
  const [tab, setTab] = useState<'screening' | 'gear' | 'legal'>('screening');
  return (
    <View style={{ gap: 12 }}>
      <Segmented value={tab} onChange={setTab} options={[{ value: 'screening', label: 'Background & FCRA' }, { value: 'gear', label: 'Gear, vehicle & ID' }, { value: 'legal', label: 'Agreements & policy' }]} />
      {tab === 'screening' ? <Screening /> : tab === 'gear' ? <Gear /> : <Legal />}
    </View>
  );
}

function Screening() {
  const [status, setStatus] = useState<Status>('consider');
  const [selected, setSelected] = useState<string | null>(null);
  const { data } = useApi<{ counts: Record<Status, number>; workers: WorkerRow[] }>(`/api/admin/workers?status=${status}`);
  return (
    <View style={{ gap: 12 }}>
      <Row wrap>{STATUSES.map((s) => <Chip key={s} label={`${pretty(s)}${data?.counts ? ` · ${data.counts[s]}` : ''}`} on={status === s} onPress={() => { setStatus(s); setSelected(null); }} />)}</Row>
      <Columns ratio={0.8}
        left={!data ? <Loading /> : data.workers.length === 0 ? <Empty>No workers with this Checkr status.</Empty> : (
          <View style={{ gap: 8 }}>
            {data.workers.map((w) => (
              <Pressable key={w.user_id} onPress={() => setSelected(w.user_id)}>
                <Card tone={selected === w.user_id ? 'alt' : undefined}>
                  <Row style={{ justifyContent: 'space-between' }}><H3>{w.full_name}</H3><Badge tone={w.bg_check_status === 'clear' ? 'green' : w.bg_check_status === 'consider' ? 'red' : 'amber'}>{pretty(w.bg_check_status)}</Badge></Row>
                  <P small muted>{w.email} · {pretty(w.vehicle_type)}{w.fcra_stage !== 'none' ? ` · FCRA: ${pretty(w.fcra_stage)}` : ''}{w.background_updated_at ? ` · ${ago(w.background_updated_at)}` : ''}</P>
                </Card>
              </Pressable>
            ))}
          </View>
        )}
        right={selected ? <FcraPanel workerId={selected} /> : <Empty>Pick a worker. Reports marked consider need an individualized assessment before any adverse action.</Empty>}
      />
    </View>
  );
}

type WorkerDetail = { worker: Record<string, any>; history: AuditRow[]; report: { status: string; result: string | null; adjudication: string | null } | null; report_error: string | null; checkr_mode: string };

function FcraPanel({ workerId }: { workerId: string }) {
  const { data } = useApi<WorkerDetail>(`/api/admin/worker?id=${workerId}`);
  const { run, busy, error, notice } = useAdminAction();
  const [a, setA] = useState({ nature_gravity: '', time_elapsed: '', job_relevance: '', mitigating_evidence: '', notes: '' });
  const [reason, setReason] = useState<string | null>(null);
  if (!data) return <Loading />;
  const w = data.worker;
  const stage: string = w.fcra_stage === 'none' && w.fcra_assessment ? 'assessment' : w.fcra_stage;
  const canAdjudicate = w.background_status === 'consider' && !!w.checkr_report_id;
  const waitUntil = w.fcra_pre_adverse_at ? new Date(new Date(w.fcra_pre_adverse_at).getTime() + FCRA_WAITING_DAYS * 86_400_000) : null;
  const act = (action: string, extra: object = {}, done?: string) => run(action, () => api.post('/api/admin/fcra', { worker_id: workerId, action, reason_code: reason, ...extra }), done);
  return (
    <View style={{ gap: 12 }}>
      <Card>
        <Row style={{ justifyContent: 'space-between' }} wrap><H2>{w.full_name}</H2><Badge tone={w.background_status === 'clear' ? 'green' : 'red'}>{pretty(w.background_status)}</Badge></Row>
        <P small muted>{w.email}{w.phone ? ` · ${w.phone}` : ''} · Checkr report {w.checkr_report_id ?? 'none'} · result {w.checkr_result ?? '–'} · adjudication {pretty(w.checkr_adjudication) || '–'}</P>
        {data.report ? <P small>Live from Checkr: {data.report.status} · {data.report.result ?? 'no result'}{data.report.adjudication ? ` · ${data.report.adjudication}` : ''}</P> : null}
        {data.report_error ? <Notice tone="amber">{data.report_error}</Notice> : null}
        {data.checkr_mode === 'unconfigured' ? <Notice tone="amber">CHECKR_API_KEY is not set. Pre-adverse notices are sent by Checkr, so that step is unavailable until the staging key is configured.</Notice> : null}
        <P small>FCRA stage: <P small style={{ fontWeight: '700' }}>{pretty(stage)}</P>{w.fcra_post_notice_at ? ` · post-adverse notice scheduled ${new Date(w.fcra_post_notice_at).toLocaleDateString()}` : ''}</P>
        <Feedback error={error} notice={notice} />
      </Card>
      <PerformanceCard workerId={workerId} w={w} />
      {canAdjudicate && !['adverse_sent', 'cleared'].includes(stage) ? (
        <Card>
          <H3>Individualized assessment</H3>
          <P small muted>Record the EEOC factors before deciding. This is stored with the case and in the audit log.</P>
          {w.fcra_assessment ? <Notice tone="green">Recorded {ago(w.fcra_assessment.recorded_at)}: {w.fcra_assessment.nature_gravity} · {w.fcra_assessment.time_elapsed} · {w.fcra_assessment.job_relevance}</Notice> : null}
          <Field label="Nature and gravity of the offense" value={a.nature_gravity} onChangeText={(v) => setA({ ...a, nature_gravity: v })} multiline />
          <Field label="Time elapsed since the offense / sentence" value={a.time_elapsed} onChangeText={(v) => setA({ ...a, time_elapsed: v })} />
          <Field label="Relevance to delivery / farm work" value={a.job_relevance} onChangeText={(v) => setA({ ...a, job_relevance: v })} multiline />
          <Field label="Mitigating evidence (optional)" value={a.mitigating_evidence} onChangeText={(v) => setA({ ...a, mitigating_evidence: v })} multiline />
          <Field label="Reviewer notes (optional)" value={a.notes} onChangeText={(v) => setA({ ...a, notes: v })} multiline />
          <ReasonPicker group="fcra" value={reason} onChange={setReason} />
          <Row wrap>
            <Button small variant="secondary" title="Save assessment" disabled={!reason || a.nature_gravity.length < 3 || !a.time_elapsed || a.job_relevance.length < 3} busy={busy === 'assess'}
              onPress={() => act('assess', { assessment: a }, 'Assessment saved')} />
            <Button small title="Clear candidate (engage)" disabled={!reason} busy={busy === 'clear'} onPress={() => act('clear', {}, 'Candidate cleared')} />
          </Row>
          <Divider />
          <H3>Adverse action</H3>
          {stage === 'assessment' ? (
            <Button small variant="danger" title="Send pre-adverse action notice (via Checkr)" disabled={!reason} busy={busy === 'pre_adverse'} onPress={() => act('pre_adverse', {}, 'Checkr is sending the pre-adverse notice')} />
          ) : stage === 'pre_adverse_sent' ? (
            <>
              <P small>Pre-adverse notice sent {ago(w.fcra_pre_adverse_at)}. The candidate can respond until {waitUntil?.toLocaleDateString()}.</P>
              <Row wrap>
                <Button small variant="danger" title="Final adverse action" disabled={!reason || (waitUntil != null && waitUntil > new Date())} busy={busy === 'final_adverse'} onPress={() => act('final_adverse', {}, 'Final adverse action recorded')} />
                <Button small variant="secondary" title="Cancel adverse action" disabled={!reason} busy={busy === 'cancel'} onPress={() => act('cancel', {}, 'Adverse action cancelled')} />
              </Row>
            </>
          ) : <P small muted>Save an assessment first.</P>}
        </Card>
      ) : !canAdjudicate ? <Notice tone="amber">Only Checkr reports marked consider can be adjudicated. Clear results arrive from Checkr automatically.</Notice> : null}
      <AuditHistory rows={data.history} />
    </View>
  );
}

type GearRow = { user_id: string; full_name: string; vehicle_type: string; vin: string | null; vehicle_make: string | null; vehicle_model: string | null; vehicle_year: number | null;
  vehicle_body_class: string | null; vehicle_verified: boolean; vehicle_verify_note: string | null; license_last4: string | null;
  cooler_status: string; cooler_upload_id: string | null; insurance_status: string; insurance_policy_number: string | null; insurance_expires_at: string | null; insurance_upload_id: string | null;
  license_status: string; license_expires_at: string | null; license_upload_id: string | null; driving_suspended_at: string | null; driving_suspended_reason: string | null;
  ai_verdict: string | null; ai_source: string | null; ai_confidence: number | null; ai_tags: string[] | null; ai_warnings: string[] | null; ai_approved: boolean | null;
  identity_status: string; identity_upload_id: string | null; identity_doc_type: string | null; equipment_status: string; equipment_experience: string | null;
  tier1_identity_verified: boolean; tier2_active_worker: boolean; tier3_trusted_worker: boolean };

const daysTo = (d: string | null) => (d ? Math.round((Date.parse(`${d.slice(0, 10)}T00:00:00Z`) - Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`)) / 86_400_000) : null);

function Gear() {
  const { data } = useApi<GearRow[]>('/api/admin/gear');
  const { run, busy, error, notice } = useAdminAction();
  if (!data) return <Loading />;
  const eligible = data.filter((w) => w.cooler_status === 'pending' && w.ai_approved && (w.ai_confidence ?? 0) >= BULK_APPROVE_CONFIDENCE).length;
  return (
    <View style={{ gap: 12 }}>
      <Row wrap style={{ justifyContent: 'space-between' }}>
        <P small muted>{data.length} worker(s) waiting · sorted by Gemma confidence</P>
        <Button small title={`Bulk-approve ${eligible} cooler(s) at ≥ ${BULK_APPROVE_CONFIDENCE.toFixed(2)}`} disabled={!eligible} busy={busy === 'bulk'}
          onPress={() => run('bulk', () => api.post<{ approved: number }>('/api/admin/gear-bulk-approve', { min_confidence: BULK_APPROVE_CONFIDENCE }), 'High-confidence coolers approved')} />
      </Row>
      <Feedback error={error} notice={notice} />
      {data.length === 0 ? <Empty>No gear, vehicle or ID checks waiting.</Empty> : data.map((w) => <GearCard key={w.user_id} w={w} />)}
    </View>
  );
}

function GearCard({ w }: { w: GearRow }) {
  return (
    <Card>
      <Row style={{ justifyContent: 'space-between' }} wrap>
        <H3>{w.full_name}</H3>
        <TierBadges badges={[w.tier1_identity_verified && 'Identity Verified', w.tier2_active_worker && 'Approved Worker', w.tier3_trusted_worker && 'Trusted Worker'].filter((b): b is string => !!b)} />
        {w.driving_suspended_at ? <Badge tone="red">Driving paused: {w.driving_suspended_reason}</Badge> : null}
      </Row>
      <P small muted>VIN {w.vin ?? 'not entered'} · NHTSA: {[w.vehicle_year, w.vehicle_make, w.vehicle_model].filter(Boolean).join(' ') || '–'} · {w.vehicle_body_class ?? 'no body class'} · declared {pretty(w.vehicle_type)}
        {' '}· {w.vehicle_verified ? 'VIN verified' : w.vehicle_verify_note ?? 'VIN not verified'}</P>
      <Grid min={240}>
        <GearItem workerId={w.user_id} item="cooler" title="Insulated cooler + ice packs" status={w.cooler_status} uploadId={w.cooler_upload_id}
          meta={w.ai_confidence != null ? (
            <View style={{ gap: 4 }}>
              <Row wrap><Badge tone={w.ai_verdict === 'approved' ? 'green' : w.ai_verdict === 'blocked' ? 'red' : 'amber'}>Gemma {pretty(w.ai_verdict)}{w.ai_source === 'device' ? ' · on device' : ''}</Badge>
                <Badge tone={(w.ai_confidence ?? 0) >= BULK_APPROVE_CONFIDENCE ? 'green' : 'amber'}>confidence {w.ai_confidence.toFixed(2)}</Badge></Row>
              {w.ai_tags?.length ? <P small muted>Detected: {w.ai_tags.join(', ')}</P> : null}
              {(w.ai_warnings ?? []).map((x, i) => <P key={i} small muted>• {x}</P>)}
            </View>
          ) : <P small muted>No AI pre-screen</P>} />
        <GearItem workerId={w.user_id} item="license" title={`Driver's licence ${w.license_last4 ? `…${w.license_last4}` : ''}`} status={w.license_status} uploadId={w.license_upload_id}
          meta={<Badge tone={expiryTone(daysTo(w.license_expires_at))}>{w.license_expires_at ? `${w.license_expires_at.slice(0, 10)} · ${daysLabel(daysTo(w.license_expires_at))}` : 'no expiry on file'}</Badge>} />
        <GearItem workerId={w.user_id} item="insurance" title="Auto insurance" status={w.insurance_status} uploadId={w.insurance_upload_id}
          meta={<View style={{ gap: 4 }}><P small>Policy {w.insurance_policy_number ?? '–'}</P>
            <Badge tone={expiryTone(daysTo(w.insurance_expires_at))}>{w.insurance_expires_at ? `${w.insurance_expires_at.slice(0, 10)} · ${daysLabel(daysTo(w.insurance_expires_at))}` : 'no expiry on file'}</Badge></View>} />
        {w.identity_status !== 'none' ? (
          <GearItem workerId={w.user_id} item="identity" title="Government ID" status={w.identity_status} uploadId={w.identity_upload_id}
            meta={<P small muted>{pretty(w.identity_doc_type ?? 'other')} · check the name and date of birth match the account</P>} />
        ) : null}
        {w.equipment_status !== 'none' ? (
          <GearItem workerId={w.user_id} item="equipment" title="Equipment operator" status={w.equipment_status} uploadId={null}
            meta={<P small>{w.equipment_experience ?? 'No experience given'}</P>} />
        ) : null}
      </Grid>
    </Card>
  );
}

const REJECT_REASONS: Record<'cooler' | 'license' | 'insurance' | 'identity' | 'equipment', string[]> = {
  cooler: ['cooler_not_insulated', 'no_ice_packs_visible', 'photo_unclear'],
  license: ['license_expired', 'license_unreadable', 'photo_unclear'],
  insurance: ['insurance_expired', 'insurance_name_mismatch', 'vin_mismatch', 'photo_unclear'],
  identity: ['id_unreadable', 'id_expired', 'id_name_mismatch', 'photo_unclear'],
  equipment: ['equipment_experience_insufficient'],
};

function GearItem({ workerId, item, title, status, uploadId, meta }: { workerId: string; item: keyof typeof REJECT_REASONS; title: string; status: string; uploadId: string | null; meta: ReactNode }) {
  const { run, busy, error } = useAdminAction();
  const [reason, setReason] = useState<string | null>(null);
  const reasons = REJECT_REASONS[item];
  return (
    <View style={{ gap: 6 }}>
      <Row style={{ justifyContent: 'space-between' }}><P style={{ fontWeight: '700' }}>{title}</P><Badge tone={status === 'approved' ? 'green' : status === 'pending' ? 'amber' : status === 'rejected' ? 'red' : 'gray'}>{status}</Badge></Row>
      {uploadId ? <DocViewer uploadId={uploadId} height={180} label={title} /> : null}
      {meta}
      {status === 'pending' ? (
        <>
          <Row wrap>{reasons.map((r) => <Chip key={r} label={pretty(r)} on={reason === r} onPress={() => setReason(r)} />)}</Row>
          {reason ? <P small muted>Worker sees: {RETAKE_TEMPLATES[reason]}</P> : null}
          <Row>
            <Button small title="Approve" busy={busy === 'a'} onPress={() => run('a', () => api.post('/api/admin/gear-review', { worker_id: workerId, item, decision: 'approve' }))} />
            <Button small variant="danger" title="Reject · ask for retake" disabled={!reason} busy={busy === 'r'} onPress={() => run('r', () => api.post('/api/admin/gear-review', { worker_id: workerId, item, decision: 'reject', reason_code: reason }))} />
          </Row>
        </>
      ) : null}
      {error ? <Notice>{error}</Notice> : null}
    </View>
  );
}

type LegalDoc = { id: string; doc_key: string; version: string; title: string; state_code: string | null; enforced: boolean; is_active: boolean; published_at: string; acceptances: number };
type Policy = 'all_paid_gigs' | 'home_delivery_and_high_risk' | 'high_risk_only';
const POLICY_LABEL: Record<Policy, string> = { all_paid_gigs: 'All paid gigs', home_delivery_and_high_risk: 'Home deliveries + high-risk', high_risk_only: 'High-risk only' };

/** Background check policy and which agreement versions block work. Changes need a reason code and step-up. */
function Legal() {
  const { data } = useApi<{ documents: LegalDoc[]; background_check_policy: Policy; background_check_after_gigs: number; auto_suspend_severe_reports: boolean }>('/api/admin/legal');
  const { run, busy, error, notice } = useAdminAction();
  const [reason, setReason] = useState<string | null>(null);
  const [afterGigs, setAfterGigs] = useState('');
  if (!data) return <Loading />;
  const current = data.documents.filter((d) => d.is_active);
  return (
    <View style={{ gap: 12 }}>
      <Feedback error={error} notice={notice} />
      <ReasonPicker group="legal_policy" value={reason} onChange={setReason} label="Reason code (needed for any change here)" />
      <Card>
        <H3>Background check policy</H3>
        <P small muted>Which gigs need a clear Checkr report before they can be claimed. Tier 2 (Approved Worker) is always needed for paid gigs.</P>
        <Segmented value={data.background_check_policy} onChange={(policy) => reason && run('policy', () => api.post('/api/admin/background-policy', { policy, reason_code: reason }), 'Policy updated')}
          options={(Object.keys(POLICY_LABEL) as Policy[]).map((p) => ({ value: p, label: POLICY_LABEL[p] }))} />
        {!reason ? <P small muted>Pick a reason code above to change it.</P> : null}
        <P small muted style={{ marginTop: 8 }}>
          {`Approved Workers take standard deliveries without a background check until they have completed ${data.background_check_after_gigs} gigs; after that, and for Trusted Worker, the check must be clear. Livestock hauls and equipment gigs always need it. 0 means the check is needed before the first gig.`}
        </P>
        <Row wrap gap={8}>
          <Field label="Gigs before the check is needed" value={afterGigs} onChangeText={(v) => setAfterGigs(v.replace(/\D/g, ''))} keyboardType="number-pad" placeholder={String(data.background_check_after_gigs)} />
          <Button small title="Save" busy={busy === 'after'} disabled={!reason || afterGigs === ''}
            onPress={() => reason && run('after', () => api.post('/api/admin/background-after-gigs', { gigs: Number(afterGigs), reason_code: reason }), 'Threshold updated')} />
        </Row>
      </Card>
      <Card>
        <H3>Severe reports</H3>
        <P small muted>When on, a report of identity fraud, theft, threats, tampering or a severe safety/equipment violation pauses the reported account at once, pending a P1/P2 review. Reinstate from the incident card.</P>
        <Segmented value={data.auto_suspend_severe_reports ? 'on' : 'off'}
          onChange={(v) => reason && run('auto', () => api.post('/api/admin/auto-suspend-policy', { on: v === 'on', reason_code: reason }), 'Policy updated')}
          options={[{ value: 'on', label: 'Pause at once' }, { value: 'off', label: 'Review first' }]} />
      </Card>
      <Card>
        <H3>Agreements</H3>
        <P small muted>Drafts are shown to people but never block work. Enforce a version only after counsel approves it: anyone who has not accepted it is then paused until they do.</P>
        {current.map((d) => (
          <Row key={d.id} wrap style={{ justifyContent: 'space-between', paddingVertical: 4 }}>
            <View style={{ flexShrink: 1 }}>
              <P style={{ fontWeight: '600' }}>{d.title}</P>
              <P small muted>{d.doc_key} · v{d.version} · {d.acceptances} accepted</P>
            </View>
            <Row>
              <Badge tone={d.enforced ? 'red' : 'gray'}>{d.enforced ? 'Enforced' : 'Not enforced'}</Badge>
              <Button small variant={d.enforced ? 'secondary' : 'primary'} title={d.enforced ? 'Stop enforcing' : 'Enforce'} disabled={!reason} busy={busy === d.id}
                onPress={() => run(d.id, () => api.post('/api/admin/legal-enforce', { document_id: d.id, enforced: !d.enforced, reason_code: reason }), d.enforced ? 'No longer enforced' : 'Enforced')} />
            </Row>
          </Row>
        ))}
      </Card>
    </View>
  );
}

const pct = (v: unknown) => (v == null ? '–' : `${Math.round(Number(v) * 100)}%`);

/** 90-day reliability and ratings from the nightly performance watchdog, and the review flag if one is open. */
function PerformanceCard({ workerId, w }: { workerId: string; w: Record<string, any> }) {
  const { run, busy, error, notice } = useAdminAction();
  const [reason, setReason] = useState<string | null>(null);
  return (
    <Card tone={w.review_flagged_at ? 'warn' : undefined}>
      <Row style={{ justifyContent: 'space-between' }} wrap>
        <H3>Performance (last 90 days)</H3>
        {w.review_flagged_at ? <Badge tone="red">Under review</Badge> : <Badge>No review flag</Badge>}
      </Row>
      <P small>Completion {pct(w.completion_rate)} · on time {pct(w.on_time_arrival_rate)} · cancellations {pct(w.cancellation_rate)} · no-shows {w.no_show_count_90d ?? 0}</P>
      <P small>Customer rating {w.customer_rating_avg ?? '–'} · farmer rating {w.farmer_rating_avg ?? '–'} · strikes {w.strike_count}</P>
      {w.metrics_evaluated_at ? <P small muted>Updated {ago(w.metrics_evaluated_at)}</P> : <P small muted>Not measured yet (runs nightly)</P>}
      {w.review_flagged_at ? (
        <>
          <P small>Flagged {ago(w.review_flagged_at)} ({pretty(w.review_flag_source ?? 'admin')}): {w.review_flag_reason}</P>
          <P small muted>A review flag pauses Trusted Worker status only. Standard gigs stay open unless the account is suspended.</P>
          <ReasonPicker group="review_flag" value={reason} onChange={setReason} />
          <Button small title="Close the review" disabled={!reason} busy={busy === 'clear'}
            onPress={() => run('clear', () => api.post('/api/admin/review-flag-clear', { worker_id: workerId, reason_code: reason }), 'Review closed')} />
        </>
      ) : null}
      <Feedback error={error} notice={notice} />
    </Card>
  );
}
