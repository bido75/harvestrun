// 3-tier verification UI: tier badges, the tier progress card and the legal agreements step
// (explicit checkbox, timestamped and versioned on the server via /api/compliance/accept-agreements).
import { useState } from 'react';
import { Platform, Text, View } from 'react-native';
import { colors } from '@/constants/theme';
import { Badge, Button, Card, Field, H3, Notice, P, Row, ToggleRow } from '@/components/ui';
import { api, auth } from '@/lib/api';
import { firebasePhone } from '@/lib/auth/firebase-phone';
import { backupPlan, callAvailable, confirmPhoneCode, describePath, sendPhoneCode, startBackup, type FallbackOptions, type VerifyPath } from '@/lib/auth/otp-fallback';
import { useAction } from '@/lib/hooks';
import { useApi } from '@/lib/use-api';

export interface TierStatus {
  tier1: { met: boolean; missing: string[] };
  tier2: { met: boolean; missing: string[] };
  tier3: { met: boolean; missing: string[]; eligible_by: 'gigs' | 'earnings' | null; gigs: number; gigs_needed: number; earnings_cents: number; earnings_needed_cents: number };
  tracks: { delivery: boolean; farm: boolean; equipment: boolean };
  badges: string[];
  background_check_policy: 'all_paid_gigs' | 'home_delivery_and_high_risk' | 'high_risk_only';
  background_check_after_gigs?: number;
  gigs_before_background_check?: number | null;
  outstanding_agreements: string[];
  grace: { active: boolean; until: string | null };
}

const BADGE_ICON: Record<string, string> = { 'Identity Verified': '🪪', 'Approved Worker': '✅', 'Trusted Worker': '⭐' };

export function TierBadges({ badges }: { badges: string[] }) {
  if (!badges.length) return null;
  return <Row wrap gap={6}>{badges.map((b) => <Badge key={b} tone={b === 'Trusted Worker' ? 'amber' : 'green'}>{`${BADGE_ICON[b] ?? ''} ${b}`.trim()}</Badge>)}</Row>;
}

export const POLICY_TEXT: Record<TierStatus['background_check_policy'], string> = {
  all_paid_gigs: 'Paid gigs open at Approved Worker. A clear background check is needed to keep going after your first gigs.',
  home_delivery_and_high_risk: 'Deliveries and supervised farm shifts open at Approved Worker. A clear background check is needed to keep delivering after your first gigs, and from the start for livestock hauls and equipment gigs.',
  high_risk_only: 'A clear background check is needed for livestock hauls and equipment gigs.',
};

/** One line on when the background check becomes necessary for this worker. */
export function backgroundCheckLine(t: Pick<TierStatus, 'background_check_policy' | 'background_check_after_gigs' | 'gigs_before_background_check'>) {
  if (t.background_check_policy === 'high_risk_only' || t.gigs_before_background_check == null) return POLICY_TEXT[t.background_check_policy];
  const left = t.gigs_before_background_check;
  if (left > 0) return `You can take ${left} more gig${left === 1 ? '' : 's'} before you need a clear background check (it is also part of Trusted Worker). Livestock hauls and equipment gigs need it from the start.`;
  return `You have done ${t.background_check_after_gigs ?? 0} gigs: finish your background check to keep taking deliveries and to unlock Trusted Worker.`;
}

function Bar({ value, max }: { value: number; max: number }) {
  const pct = Math.max(0, Math.min(1, max ? value / max : 0));
  return (
    <View style={{ height: 6, borderRadius: 3, backgroundColor: colors.surfaceAlt, overflow: 'hidden' }}>
      <View style={{ height: 6, width: `${pct * 100}%`, backgroundColor: pct >= 1 ? colors.primary : '#D97706' }} />
    </View>
  );
}

/** Where the worker stands on Tier 1 → 2 → 3, with the next missing items for each. */
export function TierProgress({ tiers }: { tiers: TierStatus }) {
  const rows: [string, string, { met: boolean; missing: string[] }][] = [
    ['Tier 1', 'Identity Verified', tiers.tier1],
    ['Tier 2', 'Approved Worker: claim paid gigs', tiers.tier2],
    ['Tier 3', 'Trusted Worker: equipment and higher-value gigs', tiers.tier3],
  ];
  const t3 = tiers.tier3;
  return (
    <Card tone="alt">
      <Row style={{ justifyContent: 'space-between' }}>
        <H3>Your verification</H3>
        <TierBadges badges={tiers.badges} />
      </Row>
      {tiers.grace.active && tiers.grace.until ? (
        <Notice tone="amber">{`You can keep taking gigs under the old rules until ${new Date(`${tiers.grace.until}T12:00:00`).toLocaleDateString()}. Finish Tier 1 and Tier 2 before then to keep working.`}</Notice>
      ) : null}
      {rows.map(([tier, label, r]) => (
        <View key={tier} style={{ gap: 2, marginTop: 6 }}>
          <Text style={{ fontWeight: '600', color: r.met ? colors.primaryDark : colors.text }}>{r.met ? '✓' : '○'} {tier} · {label}</Text>
          {!r.met && r.missing.length ? <P small muted>Next: {r.missing.slice(0, 3).join(' · ')}{r.missing.length > 3 ? ` (+${r.missing.length - 3} more)` : ''}</P> : null}
        </View>
      ))}
      {!t3.met ? (
        <View style={{ gap: 4, marginTop: 8 }}>
          <P small muted>Trusted Worker unlocks at {t3.gigs_needed} completed gigs or ${t3.earnings_needed_cents / 100} earned, whichever comes first.</P>
          <P small>{Math.min(t3.gigs, t3.gigs_needed)} / {t3.gigs_needed} gigs</P>
          <Bar value={t3.gigs} max={t3.gigs_needed} />
          <P small>${(t3.earnings_cents / 100).toFixed(0)} / ${t3.earnings_needed_cents / 100} earned</P>
          <Bar value={t3.earnings_cents} max={t3.earnings_needed_cents} />
        </View>
      ) : null}
      <P small muted style={{ marginTop: 8 }}>{backgroundCheckLine(tiers)}</P>
    </Card>
  );
}

interface AgreementDoc { id: string; doc_key: string; version: string; title: string; state_code: string | null; enforced: boolean; draft: boolean; body_markdown: string; accepted_at: string | null }
interface AgreementsResponse { states: string[]; documents: AgreementDoc[]; outstanding: string[]; blocking: string[] }

/**
 * Lists every agreement this role needs (base documents + state addenda), lets the person read each one,
 * and records acceptance of the exact versions shown after an explicit checkbox.
 */
export function AgreementsStep({ role, onAccepted }: { role: 'gig_worker' | 'farmer' | 'customer'; onAccepted?: () => Promise<void> | void }) {
  const { data, refresh } = useApi<AgreementsResponse>(`/api/compliance/agreements?role=${role}`, 0);
  const [open, setOpen] = useState<string | null>(null);
  const [agree, setAgree] = useState(false);
  const { run, busy, error } = useAction();
  if (!data) return <P small muted>Loading agreements…</P>;
  const todo = data.documents.filter((d) => !d.accepted_at);
  return (
    <View style={{ gap: 8 }}>
      {data.states.length ? <P small muted>State terms for: {data.states.join(', ')}. {"Gigs at farms in other states add that state's addendum."}</P>
        : <P small muted>Add your home state in Identity to see your state addendum.</P>}
      {data.documents.map((d) => (
        <View key={d.id} style={{ gap: 4 }}>
          <Row style={{ justifyContent: 'space-between' }}>
            <Text onPress={() => setOpen(open === d.id ? null : d.id)} accessibilityRole="button" style={{ color: colors.primaryDark, fontWeight: '600', flexShrink: 1 }}>
              {open === d.id ? '▾' : '▸'} {d.title}
            </Text>
            {d.accepted_at ? <Badge>Accepted</Badge> : d.enforced ? <Badge tone="red">Required</Badge> : <Badge tone="gray">{d.draft ? 'Draft' : 'To accept'}</Badge>}
          </Row>
          {open === d.id ? (
            <Card>
              <P small muted>Version {d.version}{d.accepted_at ? ` · accepted ${new Date(d.accepted_at).toLocaleString()}` : ''}</P>
              <P small>{d.body_markdown.replace(/^#+\s*/gm, '').replace(/\*\*/g, '').replace(/^>\s?/gm, '')}</P>
            </Card>
          ) : null}
        </View>
      ))}
      {todo.length ? (
        <>
          <ToggleRow label="I have read and agree to the documents above" hint="We record the version, date and time of your acceptance." value={agree} onChange={setAgree} />
          <Button title={`Accept ${todo.length} document${todo.length === 1 ? '' : 's'}`} busy={busy === 'accept'} disabled={!agree}
            onPress={() => run('accept', async () => {
              await api.post('/api/compliance/accept-agreements', { role, document_ids: todo.map((d) => d.id), agree: true });
              setAgree(false);
              await refresh();
              await onAccepted?.();
            })} />
        </>
      ) : <Notice tone="green">All current agreements accepted.</Notice>}
      {error ? <Notice>{error}</Notice> : null}
    </View>
  );
}

/**
 * Phone verification, primary first: our own SMS code, then the backup automatically when that text fails, takes
 * too long or does not go out. The backup is Firebase Phone Auth (invisible reCAPTCHA on web), then Twilio Verify.
 * "Use backup OTP verification" switches by hand (text, or a call through Twilio Verify). On web, when no backup
 * can run, the user is pointed to email. Rules: src/lib/auth/otp-fallback.ts.
 */
export function PhoneVerify({ phone, onDone, purpose = 'onboarding' }: { phone: string | null; onDone: () => Promise<void> | void; purpose?: 'onboarding' | 'phone_change' }) {
  const [number, setNumber] = useState(phone ?? '');
  const [path, setPath] = useState<VerifyPath | null>(null);
  const [code, setCode] = useState('');
  const { data: options } = useApi<FallbackOptions>('/api/auth/otp-fallback-options', 0);
  const { run, busy, error } = useAction();
  const [backupFailed, setBackupFailed] = useState(false);
  const deps = { post: api.post, options: options ?? null, firebase: firebasePhone };
  const valid = /^\+[1-9]\d{7,14}$/.test(number);
  const plan = backupPlan(Platform.OS, options ?? null, firebasePhone);
  /** Runs a send; on web a failed backup (e.g. reCAPTCHA blocked) also shows the email route. */
  const send = (key: string, fn: () => Promise<VerifyPath>) => run(key, async () => {
    try {
      setPath(await fn());
      setCode('');
      setBackupFailed(false);
    } catch (e) {
      if (Platform.OS === 'web' && (e as { status?: number }).status === 503) setBackupFailed(true);
      throw e;
    }
  });
  return (
    <View style={{ gap: 8 }}>
      <Field label="Mobile number" value={number} onChangeText={(v) => { setNumber(v); setPath(null); }} keyboardType="phone-pad" placeholder="+15555550123" />
      <Button title={path ? 'Send a new code' : 'Text me a code'} variant={path ? 'secondary' : 'primary'} busy={busy === 'send'} disabled={!valid}
        onPress={() => send('send', () => sendPhoneCode(deps, number, purpose))} />
      {plan === 'phone_otp' ? (
        <Row wrap gap={6}>
          <Button small variant="ghost" title="Use backup OTP verification" busy={busy === 'backup'} disabled={!valid}
            onPress={() => send('backup', () => startBackup(deps, number, purpose, 'sms'))} />
          {callAvailable(options ?? null) ? (
            <Button small variant="ghost" title="Call me with a code" busy={busy === 'call'} disabled={!valid}
              onPress={() => send('call', () => startBackup(deps, number, purpose, 'call'))} />
          ) : null}
        </Row>
      ) : null}
      {plan === 'email_on_web' || backupFailed ? (
        <P small muted>If the text does not arrive, finish phone verification in the HarvestRun mobile app. Your email stays your sign-in on the web.</P>
      ) : null}
      {path ? (
        <>
          <P small muted>{describePath(path)}</P>
          {path.kind === 'primary' && path.devCode ? <P small muted>🧪 Dev code (the text did not go out from this server): {path.devCode}</P> : null}
          <Field label="Code" value={code} onChangeText={(v) => setCode(v.replace(/\D/g, ''))} maxLength={path.kind === 'primary' ? 6 : 10} keyboardType="number-pad" autoComplete="one-time-code" />
          <Button title="Verify" busy={busy === 'verify'} disabled={code.length < (path.kind === 'primary' ? 6 : 4)} onPress={() => run('verify', async () => {
            const r = await confirmPhoneCode(deps, path, number, purpose, code);
            // The backup hands back an access token that already says phone_verified: true.
            if (r.access_token) auth.setAccess(r.access_token);
            setPath(null);
            await onDone();
          })} />
        </>
      ) : null}
      {error ? <Notice>{error}</Notice> : null}
    </View>
  );
}
