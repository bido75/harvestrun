import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { Linking, Platform, View } from 'react-native';
import { Avatar, IdPassModal } from '@/components/id-pass';
import { TwoStepCard } from '@/components/two-step';
import { Badge, Button, Card, Chip, Columns, Divider, Empty, Field, H1, H3, Loading, Notice, P, Row, Screen, Segmented, ToggleRow } from '@/components/ui';
import { RADIUS_CHOICES, TIP_CHOICES, type GigTypes } from '@/domain/preferences';
import { api } from '@/lib/api';
import { pickPortrait } from '@/lib/device';
import { money, MODE_LABEL } from '@/lib/format';
import { openHosted, useAction } from '@/lib/hooks';
import { useSession, type Me, type Role } from '@/lib/session';
import type { Address } from '@/lib/types';
import { useApi } from '@/lib/use-api';

type Tab = 'profile' | 'preferences' | 'payments' | 'security' | 'privacy';
type Mode = keyof typeof MODE_LABEL;

interface Prefs {
  push_order_updates: boolean; sms_order_updates: boolean; push_shift_alerts: boolean; sms_shift_alerts: boolean;
  push_compliance: boolean; sms_compliance: boolean; push_payouts: boolean; sms_payouts: boolean;
  quiet_hours_start: string | null; quiet_hours_end: string | null;
  default_fulfillment_mode: Mode | null; default_tip_cents: number | null; max_dispatch_radius_miles: number; preferred_gig_types: GigTypes;
}
interface Profile {
  user: { id: string; email: string; pending_email: string | null; phone: string | null; phone_verified_at: string | null; email_verified_at: string | null; full_name: string;
    timezone: string; language: 'en' | 'es'; avatar_upload_id: string | null; pending_avatar: boolean; has_password: boolean; two_step_on: boolean; avatar_locked: boolean; portrait_needs_review: boolean };
  roles: Role[]; preferences: Prefs;
  customer: { cold_chain_notes: string | null; allergen_notes: string | null; payment_method_label: string | null } | null;
  farms: { id: string; name: string; tagline: string | null; operating_hours: string | null; pickup_instructions: string | null; onboarding_status: string }[];
  worker: { vehicle_type: string; vehicle_verified: boolean; vehicle_make: string | null; vehicle_model: string | null; vehicle_year: number | null; background_status: string;
    cooler_status: string; has_insulated_cooler: boolean; labor_status: string; farm_labor_approved: boolean; license_status: string; license_expires_at: string | null;
    insurance_status: string; insurance_expires_at: string | null; emergency_contact_name: string | null; emergency_contact_phone: string | null } | null;
  sessions: { id: string; user_agent: string | null; ip: string | null; created_at: string; last_used_at: string; current: boolean }[];
  addresses: Address[];
  scans: { verified_at: string; subject_role: string; result: string; verifier: string | null }[];
  onboarding: Me['onboarding']; payments_provider: 'stripe' | 'ledger'; stripe_payouts_enabled: boolean;
}

const ROLE_NAME: Record<Exclude<Role, 'admin'>, string> = { customer: 'Customer', farmer: 'Farmer', gig_worker: 'Gig worker' };
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const device = (ua: string | null) => !ua ? 'Unknown device' : /iPhone|iPad/.test(ua) ? 'iPhone / iPad' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows PC' : ua.slice(0, 40);

/** Profile & Preferences center. Tabs: identity, preferences, addresses & cards, security, privacy. */
export default function ProfileCenter() {
  const { me, reloadMe, signOut } = useSession();
  const { data, error, refresh } = useApi<Profile>('/api/v1/profile', 0);
  const params = useLocalSearchParams<{ setup?: string; session_id?: string }>();
  const [tab, setTab] = useState<Tab>(params.setup === 'success' ? 'payments' : 'profile');
  const [passOpen, setPassOpen] = useState(false);
  // Back from Stripe's hosted card page: save the new card right away, without waiting for the webhook.
  useEffect(() => {
    if (params.setup !== 'success') return;
    void api.post('/api/onboarding/payment-method-refresh', params.session_id ? { session_id: params.session_id } : {})
      .catch(() => {}).finally(() => { router.setParams({ setup: undefined, session_id: undefined }); void reloadMe(); });
  }, [params.setup, params.session_id, reloadMe]);

  if (!me) return null;
  if (!data) return <Screen>{error ? <Notice>{error}</Notice> : <Loading />}</Screen>;
  const canPay = data.roles.includes('customer') || data.roles.includes('farmer');
  const tabs: { value: Tab; label: string }[] = [
    { value: 'profile', label: 'Profile' }, { value: 'preferences', label: 'Preferences' },
    ...(canPay ? [{ value: 'payments' as Tab, label: 'Addresses & cards' }] : []),
    { value: 'security', label: 'Security' }, { value: 'privacy', label: 'Privacy' },
  ];
  const done = async () => { await refresh(); await reloadMe(); };
  return (
    <Screen>
      <Row style={{ justifyContent: 'space-between' }} wrap>
        <Row gap={12}>
          <Avatar uploadId={data.user.avatar_upload_id} name={data.user.full_name} size={56} ring={me.id_pass?.ring} />
          <View><H1>{data.user.full_name}</H1><P small muted>{data.user.email}</P></View>
        </Row>
        <Row wrap>
          {me.id_pass?.role ? <Button small title="🪪 Open my Digital ID Pass" onPress={() => setPassOpen(true)} /> : null}
          <Button small variant="secondary" title="Sign out" onPress={signOut} />
        </Row>
      </Row>
      <Segmented options={tabs} value={tab} onChange={setTab} />
      {tab === 'profile' ? <IdentityTab p={data} onDone={done} /> : null}
      {tab === 'preferences' ? <PreferencesTab p={data} onDone={done} /> : null}
      {tab === 'payments' ? <PaymentsTab p={data} onDone={done} /> : null}
      {tab === 'security' ? <SecurityTab p={data} onDone={done} /> : null}
      {tab === 'privacy' ? <PrivacyTab p={data} /> : null}
      {passOpen ? <IdPassModal onClose={() => setPassOpen(false)} /> : null}
    </Screen>
  );
}

// ---------------------------------------------------------------------------------------------------
function IdentityTab({ p, onDone }: { p: Profile; onDone: () => Promise<void> }) {
  const { run, busy, error } = useAction();
  const [name, setName] = useState(p.user.full_name);
  const [tz, setTz] = useState(p.user.timezone);
  const [email, setEmail] = useState('');
  const [emailCode, setEmailCode] = useState('');
  const [emailDev, setEmailDev] = useState<string | null>(null);
  const [phoneDev, setPhoneDev] = useState<string | null>(null);
  const [phone, setPhone] = useState(p.user.phone ?? '');
  const [phoneCode, setPhoneCode] = useState('');
  const [phoneSent, setPhoneSent] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [ecName, setEcName] = useState(p.worker?.emergency_contact_name ?? '');
  const [ecPhone, setEcPhone] = useState(p.worker?.emergency_contact_phone ?? '');
  const deviceTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const roles = p.roles.filter((r) => r !== 'admin') as Exclude<Role, 'admin'>[];
  const missing = (['customer', 'farmer', 'gig_worker'] as const).filter((r) => !roles.includes(r));

  const changePortrait = () => run('avatar', async () => {
    const uri = await pickPortrait(p.user.portrait_needs_review);
    if (!uri) return;
    const id = await api.upload('avatar', uri);
    const r = await api.post<{ status: 'updated' | 'pending_review' }>('/api/v1/profile/avatar', { upload_id: id });
    setNote(r.status === 'pending_review' ? 'Thanks. Your new pass photo goes live once HarvestRun matches it to your verified identity (usually within a day). Your current photo stays on your pass until then.' : 'Photo updated.');
    await onDone();
  });

  return (
    <Columns
      left={(
        <>
          <Card>
            <H3>Photo</H3>
            <Row gap={16}>
              <Avatar uploadId={p.user.avatar_upload_id} name={p.user.full_name} size={88} />
              <View style={{ flex: 1, gap: 6 }}>
                {p.user.avatar_locked ? <Badge tone="cold">🔒 Locked verified portrait</Badge> : null}
                {p.user.pending_avatar ? <Badge tone="amber">New photo waiting for review</Badge> : null}
                <P small muted>{p.user.portrait_needs_review
                  ? 'This photo is on your Verified Independent Partner Pass. To change it, take a live selfie; it is checked against your verified identity before it replaces this one.'
                  : 'Square photo, JPEG, PNG or WEBP up to 5 MB. Location and camera details are removed before it is saved.'}</P>
                <Button small title={p.user.portrait_needs_review ? '📸 Take a live selfie' : 'Change photo'} busy={busy === 'avatar'} disabled={p.user.pending_avatar} onPress={changePortrait} />
              </View>
            </Row>
            {note ? <Notice tone="green">{note}</Notice> : null}
          </Card>
          <Card>
            <H3>Name and region</H3>
            <Field label="Full name" value={name} onChangeText={setName} autoComplete="name" />
            <Field label="Time zone (used for quiet hours)" value={tz} onChangeText={setTz} autoCapitalize="none" />
            {deviceTz && deviceTz !== tz ? <Button small variant="ghost" title={`Use this device's time zone (${deviceTz})`} onPress={() => setTz(deviceTz)} /> : null}
            <Button small title="Save" busy={busy === 'identity'} disabled={name.trim().length < 2}
              onPress={() => run('identity', async () => { await api.patch('/api/v1/profile', { full_name: name.trim(), timezone: tz.trim() }); await onDone(); })} />
          </Card>
          <Card>
            <H3>Email</H3>
            <Row><P>{p.user.email}</P>{p.user.email_verified_at ? <Badge>Verified</Badge> : <Badge tone="amber">Not verified</Badge>}</Row>
            {!p.user.email_verified_at ? <VerifyCurrentEmail email={p.user.email} onDone={onDone} /> : null}
            <Field label="New email" value={email} onChangeText={setEmail} autoCapitalize="none" keyboardType="email-address" autoComplete="email" />
            <Button small variant="secondary" title="Send a code to the new email" busy={busy === 'email'} disabled={!email.includes('@')}
              onPress={() => run('email', async () => { const r = await api.post<{ dev_code?: string }>('/api/v1/profile/email-request', { email: email.trim() }); setEmailDev(r.dev_code ?? null); await onDone(); })} />
            {p.user.pending_email ? (
              <>
                <P small muted>We sent a 6-digit code to {p.user.pending_email}. Your email changes once you enter it.{emailDev ? ` (Dev code: ${emailDev})` : ''}</P>
                <Field label="Code" value={emailCode} onChangeText={setEmailCode} keyboardType="number-pad" maxLength={6} />
                <Button small title="Confirm new email" busy={busy === 'email-ok'} disabled={emailCode.length !== 6}
                  onPress={() => run('email-ok', async () => { await api.post('/api/v1/profile/email-confirm', { code: emailCode }); setEmail(''); setEmailCode(''); await onDone(); })} />
              </>
            ) : null}
          </Card>
          <Card>
            <H3>Mobile number</H3>
            <Row><P>{p.user.phone ?? 'None'}</P>{p.user.phone ? (p.user.phone_verified_at ? <Badge>Verified</Badge> : <Badge tone="amber">Not verified</Badge>) : null}</Row>
            <Field label="Mobile (international format)" value={phone} onChangeText={setPhone} keyboardType="phone-pad" placeholder="+15555550123" autoComplete="tel" />
            <Button small variant="secondary" title="Text me a code" busy={busy === 'phone'}
              onPress={() => run('phone', async () => { const r = await api.post<{ dev_code?: string }>('/api/v1/profile/phone-request', { phone: phone.trim() }); setPhoneDev(r.dev_code ?? null); setPhoneSent(true); await onDone(); })} />
            {phoneSent ? (
              <>
                {phoneDev ? <P small muted>🧪 Dev code (texts are not delivered from this server): {phoneDev}</P> : null}
                <Field label="Code" value={phoneCode} onChangeText={setPhoneCode} keyboardType="number-pad" maxLength={6} />
                <Button small title="Verify number" busy={busy === 'phone-ok'} disabled={phoneCode.length !== 6}
                  onPress={() => run('phone-ok', async () => { await api.post('/api/v1/profile/phone-confirm', { code: phoneCode }); setPhoneSent(false); setPhoneCode(''); await onDone(); })} />
              </>
            ) : null}
          </Card>
          {p.worker ? (
            <Card>
              <H3>Emergency contact</H3>
              <P small muted>Required for gig workers. Texted only if you press SOS.</P>
              <Field label="Name" value={ecName} onChangeText={setEcName} />
              <Field label="Mobile (international format)" value={ecPhone} onChangeText={setEcPhone} keyboardType="phone-pad" />
              <Button small title="Save contact" busy={busy === 'ec'} onPress={() => run('ec', async () => { await api.post('/api/v1/profile/emergency-contact', { name: ecName.trim(), phone: ecPhone.trim() }); await onDone(); })} />
            </Card>
          ) : null}
          {error ? <Notice>{error}</Notice> : null}
        </>
      )}
      right={(
        <>
          <Card tone="alt">
            <H3>Your roles</H3>
            {roles.map((r) => {
              const ob = p.onboarding[r] as { steps: Record<string, unknown>; complete: boolean } | undefined;
              const flags = ob ? Object.values(ob.steps).filter((v) => typeof v === 'boolean') as boolean[] : [];
              const doneN = flags.filter(Boolean).length;
              return (
                <View key={r} style={{ gap: 4 }}>
                  <Row style={{ justifyContent: 'space-between' }}>
                    <P style={{ fontWeight: '700' }}>{ROLE_NAME[r]}</P>
                    {ob?.complete ? <Badge>Complete</Badge> : <Badge tone="amber">{doneN}/{flags.length} steps</Badge>}
                  </Row>
                  <View style={{ height: 6, backgroundColor: '#fff', borderRadius: 3 }}>
                    <View style={{ height: 6, borderRadius: 3, width: `${flags.length ? (doneN / flags.length) * 100 : 0}%`, backgroundColor: ob?.complete ? '#166534' : '#D97706' }} />
                  </View>
                  {!ob?.complete ? <Button small variant="ghost" title="Continue setup" onPress={() => router.navigate({ pathname: '/onboarding', params: { role: r } })} /> : null}
                </View>
              );
            })}
            {missing.length ? (
              <>
                <Divider />
                <P small muted>Add another role to this account</P>
                <Row wrap>{missing.map((r) => <Chip key={r} on={false} label={`+ ${ROLE_NAME[r]}`}
                  onPress={() => run('role', async () => { await api.post('/api/me', { role: r }); await onDone(); router.navigate({ pathname: '/onboarding', params: { role: r } }); })} />)}</Row>
              </>
            ) : null}
          </Card>
          {p.worker ? (
            <Card>
              <H3>Vehicle and equipment</H3>
              <P small>{p.worker.vehicle_verified ? `${[p.worker.vehicle_year, p.worker.vehicle_make, p.worker.vehicle_model].filter(Boolean).join(' ')} · VIN verified` : 'Vehicle not verified yet'}</P>
              <Row wrap>
                <Badge tone={p.worker.background_status === 'clear' ? 'green' : 'amber'}>Checkr: {p.worker.background_status.replace('_', ' ')}</Badge>
                <Badge tone={p.worker.license_status === 'approved' ? 'green' : 'amber'}>Licence: {p.worker.license_status}</Badge>
                <Badge tone={p.worker.insurance_status === 'approved' ? 'green' : 'amber'}>Insurance: {p.worker.insurance_status}</Badge>
                <Badge tone={p.worker.has_insulated_cooler ? 'cold' : 'gray'}>Cooler: {p.worker.cooler_status}</Badge>
                <Badge tone={p.worker.farm_labor_approved ? 'green' : 'gray'}>Farm labor: {p.worker.labor_status}</Badge>
                <Badge tone={p.stripe_payouts_enabled || p.payments_provider === 'ledger' ? 'green' : 'amber'}>Payouts: {p.stripe_payouts_enabled || p.payments_provider === 'ledger' ? 'ready' : 'set up'}</Badge>
              </Row>
              <P small muted>To change your vehicle type, verify the new VIN in setup.</P>
              <Button small variant="ghost" title="Open gig worker setup" onPress={() => router.navigate({ pathname: '/onboarding', params: { role: 'gig_worker' } })} />
            </Card>
          ) : null}
          <Card>
            <H3>Who checked my pass</H3>
            {p.scans.length ? p.scans.slice(0, 8).map((s, i) => (
              <P key={i} small>{when(s.verified_at)} · {s.verifier ?? 'Someone'} · {s.subject_role.replace('_', ' ')} pass · {s.result}</P>
            )) : <P small muted>Nobody has scanned your pass yet.</P>}
          </Card>
        </>
      )}
    />
  );
}

// ---------------------------------------------------------------------------------------------------
function PreferencesTab({ p, onDone }: { p: Profile; onDone: () => Promise<void> }) {
  const { run, busy, error } = useAction();
  const [prefs, setPrefs] = useState<Prefs>(p.preferences);
  const [quiet, setQuiet] = useState(!!p.preferences.quiet_hours_start);
  const [qs, setQs] = useState(p.preferences.quiet_hours_start ?? '21:00');
  const [qe, setQe] = useState(p.preferences.quiet_hours_end ?? '07:00');
  const [cold, setCold] = useState(p.customer?.cold_chain_notes ?? '');
  const [allergy, setAllergy] = useState(p.customer?.allergen_notes ?? '');
  const [farmEdits, setFarmEdits] = useState<Record<string, { operating_hours: string; pickup_instructions: string }>>(
    Object.fromEntries(p.farms.map((f) => [f.id, { operating_hours: f.operating_hours ?? '', pickup_instructions: f.pickup_instructions ?? '' }])));
  const set = <K extends keyof Prefs>(k: K, v: Prefs[K]) => setPrefs((x) => ({ ...x, [k]: v }));
  const save = () => run('prefs', async () => {
    await api.post('/api/v1/profile/preferences', { ...prefs, quiet_hours_start: quiet ? qs : null, quiet_hours_end: quiet ? qe : null });
    if (p.customer) await api.post('/api/v1/profile/customer-defaults', { cold_chain_notes: cold, allergen_notes: allergy });
    await onDone();
  });
  const isWorker = p.roles.includes('gig_worker');
  const isFarmer = p.roles.includes('farmer');
  const channel = (title: string, hint: string, push: keyof Prefs, sms: keyof Prefs) => (
    <View style={{ gap: 2 }}>
      <P style={{ fontWeight: '700' }}>{title}</P>
      <P small muted>{hint}</P>
      <ToggleRow label="Push notification" value={!!prefs[push]} onChange={(v) => set(push, v as never)} />
      <ToggleRow label="Text message (SMS)" value={!!prefs[sms]} onChange={(v) => set(sms, v as never)} />
    </View>
  );
  return (
    <Columns
      left={(
        <Card>
          <H3>Notifications</H3>
          <P small muted>Everything always lands in your in-app alerts. These switches control texts and push. Safety alerts (SOS) always go through.</P>
          {channel('Order updates', 'Ready for pickup, courier assigned, ETA, substitutions, cold-chain alerts', 'push_order_updates', 'sms_order_updates')}
          <Divider />
          {channel('Farm shift alerts', 'Urgent shifts nearby, clock-in reminders', 'push_shift_alerts', 'sms_shift_alerts')}
          <Divider />
          {channel('Compliance', 'Expiring licence, insurance or farm documents, selfie checks', 'push_compliance', 'sms_compliance')}
          <Divider />
          {channel('Payouts', 'When a payout settles', 'push_payouts', 'sms_payouts')}
          <Divider />
          <ToggleRow label="Quiet hours" hint={`No texts in this window (${p.user.timezone}). Push still arrives silently.`} value={quiet} onChange={setQuiet} />
          {quiet ? <Row><Field label="From (HH:MM)" value={qs} onChangeText={setQs} /><Field label="Until (HH:MM)" value={qe} onChangeText={setQe} /></Row> : null}
          <Button title="Save preferences" busy={busy === 'prefs'} onPress={save} />
          {error ? <Notice>{error}</Notice> : null}
        </Card>
      )}
      right={(
        <>
          {p.customer ? (
            <Card>
              <H3>Checkout defaults</H3>
              <P small muted>Default delivery</P>
              <Row wrap>{(['express_delivery', 'scheduled_batch', 'hybrid_pick_deliver'] as Mode[]).map((m) => (
                <Chip key={m} label={MODE_LABEL[m]} on={prefs.default_fulfillment_mode === m} onPress={() => set('default_fulfillment_mode', prefs.default_fulfillment_mode === m ? null : m)} />))}</Row>
              <P small muted>Default driver tip</P>
              <Row wrap>{TIP_CHOICES.map((t) => <Chip key={t} label={t ? money(t) : 'No tip'} on={prefs.default_tip_cents === t} onPress={() => set('default_tip_cents', t)} />)}</Row>
              <Field label="Cooler / cold-chain drop-off instructions" value={cold} onChangeText={setCold} multiline />
              <Field label="Dietary needs and allergens" value={allergy} onChangeText={setAllergy} multiline />
              <P small muted>Saved with “Save preferences”.</P>
            </Card>
          ) : null}
          {isWorker ? (
            <Card>
              <H3>Gig preferences</H3>
              <P small muted>Show gigs within</P>
              <Row wrap>{RADIUS_CHOICES.map((r) => <Chip key={r} label={`${r} mi`} on={prefs.max_dispatch_radius_miles === r} onPress={() => set('max_dispatch_radius_miles', r)} />)}</Row>
              <P small muted>Gig types</P>
              <Row wrap>{([['deliveries', 'Deliveries only'], ['farm_shifts', 'Farm shifts only'], ['both', 'Both + Pick & Deliver']] as [GigTypes, string][]).map(([v, l]) => (
                <Chip key={v} label={l} on={prefs.preferred_gig_types === v} onPress={() => set('preferred_gig_types', v)} />))}</Row>
              <P small muted>Saved with “Save preferences”.</P>
            </Card>
          ) : null}
          {isFarmer ? p.farms.map((f) => (
            <Card key={f.id}>
              <H3>{f.name}</H3>
              <Field label="Operating hours" value={farmEdits[f.id]?.operating_hours ?? ''} onChangeText={(v) => setFarmEdits((e) => ({ ...e, [f.id]: { ...e[f.id], operating_hours: v } }))} />
              <Field label="Pickup dock / gate instructions" value={farmEdits[f.id]?.pickup_instructions ?? ''} multiline
                onChangeText={(v) => setFarmEdits((e) => ({ ...e, [f.id]: { ...e[f.id], pickup_instructions: v } }))} />
              <Row wrap>
                <Button small title="Save farm details" busy={busy === `farm${f.id}`} onPress={() => run(`farm${f.id}`, async () => { await api.post('/api/v1/profile/farm', { farm_id: f.id, ...farmEdits[f.id] }); await onDone(); })} />
                <Badge tone={p.stripe_payouts_enabled || p.payments_provider === 'ledger' ? 'green' : 'amber'}>Payouts: {p.stripe_payouts_enabled || p.payments_provider === 'ledger' ? 'Stripe Connect ready' : 'finish Stripe setup'}</Badge>
              </Row>
            </Card>
          )) : null}
        </>
      )}
    />
  );
}

// ---------------------------------------------------------------------------------------------------
function PaymentsTab({ p, onDone }: { p: Profile; onDone: () => Promise<void> }) {
  const { run, busy, error } = useAction();
  const { data: cards, refresh } = useApi<{ provider: 'stripe' | 'ledger'; cards: { id: string; label: string; exp: string | null; is_default: boolean }[] }>('/api/v1/profile/payment-methods', 0);
  const [label, setLabel] = useState('Home');
  const [address, setAddress] = useState('');
  const [gate, setGate] = useState('');
  const after = async () => { await refresh(); await onDone(); };
  return (
    <Columns
      left={p.roles.includes('customer') ? (
        <Card>
          <H3>Delivery addresses</H3>
          {p.addresses.length ? p.addresses.map((a) => (
            <Row key={a.id} style={{ justifyContent: 'space-between' }} wrap>
              <View style={{ flex: 1, minWidth: 200 }}>
                <P style={{ fontWeight: '700' }}>{a.label} {a.is_default ? <Badge>Default</Badge> : null}</P>
                <P small muted>{a.address}{a.gate_notes ? ` · ${a.gate_notes}` : ''}</P>
              </View>
              <Button small variant="ghost" title="Remove" busy={busy === `rm${a.id}`} onPress={() => run(`rm${a.id}`, async () => { await api.del(`/api/addresses/${a.id}`); await onDone(); })} />
            </Row>
          )) : <Empty>No saved addresses yet.</Empty>}
          <Divider />
          <Row><Field label="Label" value={label} onChangeText={setLabel} /><Field label="Gate code / drop-off notes" value={gate} onChangeText={setGate} /></Row>
          <Field label="Street address" value={address} onChangeText={setAddress} autoComplete="street-address" />
          <Button small title="Add address" busy={busy === 'addr'} disabled={address.trim().length < 5}
            onPress={() => run('addr', async () => { await api.post('/api/onboarding/address', { label: label.trim() || 'Home', address: address.trim(), gate_notes: gate || null }); setAddress(''); setGate(''); await onDone(); })} />
        </Card>
      ) : <Empty>Addresses are for customer accounts.</Empty>}
      right={(
        <Card>
          <H3>Payment methods</H3>
          {!cards ? <Loading /> : cards.cards.length ? cards.cards.map((c) => (
            <Row key={c.id} style={{ justifyContent: 'space-between' }} wrap>
              <View>
                <P style={{ fontWeight: '700' }}>💳 {c.label} {c.is_default ? <Badge>Default</Badge> : null}</P>
                {c.exp ? <P small muted>Expires {c.exp}</P> : null}
              </View>
              {cards.provider === 'stripe' ? (
                <Row>
                  {!c.is_default ? <Button small variant="secondary" title="Make default" busy={busy === `d${c.id}`} onPress={() => run(`d${c.id}`, async () => { await api.post('/api/v1/profile/card-default', { payment_method: c.id }); await after(); })} /> : null}
                  <Button small variant="ghost" title="Remove" busy={busy === `x${c.id}`} onPress={() => run(`x${c.id}`, async () => { await api.post('/api/v1/profile/card-remove', { payment_method: c.id }); await after(); })} />
                </Row>
              ) : null}
            </Row>
          )) : <Empty>No card saved yet.</Empty>}
          <P small muted>{cards?.provider === 'ledger' ? 'Payments are in test-ledger mode until Stripe keys are added. No card is needed.' : 'Cards are saved by Stripe; HarvestRun never sees the full number.'}</P>
          {cards?.provider === 'stripe' || !cards ? (
            <Row wrap>
              <Button small title="Add a card with Stripe" busy={busy === 'add'} onPress={() => run('add', async () => {
                const r = await api.post<{ url: string | null }>('/api/onboarding/payment-method', { return_path: '/profile' });
                await openHosted(r.url);
                // Phones: the in-app browser has closed by now, so pull the new card in straight away.
                if (r.url && Platform.OS !== 'web') await api.post('/api/onboarding/payment-method-refresh', {});
                await after();
              })} />
              <Button small variant="secondary" title="I added a card, check again" busy={busy === 'sync'} onPress={() => run('sync', async () => { await api.post('/api/onboarding/payment-method-refresh', {}); await after(); })} />
            </Row>
          ) : null}
          {error ? <Notice>{error}</Notice> : null}
        </Card>
      )}
    />
  );
}

// ---------------------------------------------------------------------------------------------------
function SecurityTab({ p, onDone }: { p: Profile; onDone: () => Promise<void> }) {
  const { run, busy, error } = useAction();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [ok, setOk] = useState<string | null>(null);
  return (
    <Columns
      left={(
        <>
        <TwoStepCard on={!!p.user.two_step_on} onDone={onDone} />
        <Card>
          <H3>{p.user.has_password ? 'Change password' : 'Set a password'}</H3>
          {p.user.has_password ? <Field label="Current password" value={current} onChangeText={setCurrent} secureTextEntry autoComplete="current-password" /> : null}
          <Field label="New password (10+ characters, letters and numbers)" value={next} onChangeText={setNext} secureTextEntry autoComplete="new-password" />
          <Button small title="Save password" busy={busy === 'pw'} disabled={next.length < 10}
            onPress={() => run('pw', async () => { await api.post('/api/v1/profile/password', { current_password: current || undefined, new_password: next }); setCurrent(''); setNext(''); setOk('Password changed. Your other devices were signed out.'); await onDone(); })} />
          {ok ? <Notice tone="green">{ok}</Notice> : null}
          <Divider />
          <P small muted>Two-step sign-in with an authenticator app is coming in a follow-up release.</P>
          {error ? <Notice>{error}</Notice> : null}
        </Card>
        </>
      )}
      right={(
        <Card>
          <H3>Signed-in devices</H3>
          {p.sessions.map((s) => (
            <Row key={s.id} style={{ justifyContent: 'space-between' }} wrap>
              <View>
                <P style={{ fontWeight: '700' }}>{device(s.user_agent)} {s.current ? <Badge>This device</Badge> : null}</P>
                <P small muted>Last active {when(s.last_used_at)}{s.ip ? ` · ${s.ip}` : ''}</P>
              </View>
              {!s.current ? <Button small variant="ghost" title="Sign out device" busy={busy === s.id} onPress={() => run(s.id, async () => { await api.post('/api/v1/profile/sign-out-device', { session_id: s.id }); await onDone(); })} /> : null}
            </Row>
          ))}
          {p.sessions.length > 1 ? <Button small variant="secondary" title="Sign out all other devices" busy={busy === 'others'} onPress={() => run('others', async () => { await api.post('/api/v1/profile/sign-out-others'); await onDone(); })} /> : null}
        </Card>
      )}
    />
  );
}

// ---------------------------------------------------------------------------------------------------
function PrivacyTab({ p }: { p: Profile }) {
  const { signOut } = useSession();
  const { run, busy, error } = useAction();
  const [confirm, setConfirm] = useState('');
  const [pw, setPw] = useState('');
  return (
    <Columns
      left={(
        <Card>
          <H3>Download my data</H3>
          <P small muted>A JSON file with your account, roles, preferences, addresses, orders, gigs, earnings, reviews, alerts, devices and pass scans.</P>
          <Button small title="⬇ Download my data (JSON)" onPress={() => Linking.openURL(api.authedUrl('/api/v1/profile/export'))} />
        </Card>
      )}
      right={(
        <Card tone="warn">
          <H3>Close my account</H3>
          <P small>Your name, email, phone, photo, addresses and emergency contact are erased and you are signed out everywhere. Order history, tax (1099) and food-safety records are kept because the law requires it.</P>
          <P small muted>You can’t close the account while an order, delivery, shift or payout is still open.</P>
          {p.user.has_password ? <Field label="Password" value={pw} onChangeText={setPw} secureTextEntry /> : null}
          <Field label="Type DELETE to confirm" value={confirm} onChangeText={setConfirm} autoCapitalize="characters" />
          <Button small variant="danger" title="Close my account" busy={busy === 'close'} disabled={confirm !== 'DELETE'}
            onPress={() => run('close', async () => { await api.post('/api/v1/profile/deactivate', { password: pw || undefined, confirm }); await signOut(); })} />
          {error ? <Notice>{error}</Notice> : null}
        </Card>
      )}
    />
  );
}

/** Confirms the email already on the account (no change of address). */
function VerifyCurrentEmail({ email, onDone }: { email: string; onDone: () => Promise<void> | void }) {
  const { run, busy, error } = useAction();
  const [sent, setSent] = useState(false);
  const [dev, setDev] = useState<string | null>(null);
  const [code, setCode] = useState('');
  return (
    <View style={{ gap: 6 }}>
      <Button small title={sent ? 'Send a new code' : `Send a code to ${email}`} busy={busy === 'send'}
        onPress={() => run('send', async () => { const r = await api.post<{ dev_code?: string }>('/api/v1/profile/email-verify-request', {}); setDev(r.dev_code ?? null); setSent(true); })} />
      {sent ? (
        <>
          <P small muted>Check {email} (and spam) for a 6-digit code.{dev ? ` (Dev code: ${dev})` : ''}</P>
          <Field label="Code" value={code} onChangeText={(v) => setCode(v.replace(/\D/g, ''))} keyboardType="number-pad" maxLength={6} />
          <Button small title="Verify email" busy={busy === 'ok'} disabled={code.length !== 6}
            onPress={() => run('ok', async () => { await api.post('/api/v1/profile/email-verify-confirm', { code }); setSent(false); setCode(''); await onDone(); })} />
        </>
      ) : null}
      {error ? <Notice>{error}</Notice> : null}
    </View>
  );
}
