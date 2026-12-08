import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { Badge, Button, Card, Chip, Field, H1, H2, H3, Notice, P, Row, Screen, Segmented, ToggleRow } from '@/components/ui';
import { api } from '@/lib/api';
import { currentFix, pickDocument, takePhoto } from '@/lib/device';
import { inspectEquipmentPhoto, type InspectionOutcome } from '@/lib/ai/vision';
import { openHosted, useAction } from '@/lib/hooks';
import { useSession, type Me, type Role } from '@/lib/session';

const Step = ({ n, title, done, children }: { n: number; title: string; done: boolean | string; children?: React.ReactNode }) => (
  <Card tone={done === true ? 'alt' : undefined}>
    <Row style={{ justifyContent: 'space-between' }}>
      <H3>{n}. {title}</H3>
      {done === true ? <Badge>Done</Badge> : typeof done === 'string' && done !== 'none' ? <Badge tone={done === 'approved' || done === 'clear' ? 'green' : done === 'rejected' ? 'red' : 'amber'}>{done}</Badge> : <Badge tone="gray">To do</Badge>}
    </Row>
    {done === true ? null : <View style={{ gap: 8, marginTop: 8 }}>{children}</View>}
  </Card>
);

export default function Onboarding() {
  const { me, reloadMe } = useSession();
  const params = useLocalSearchParams<{ role?: Role }>();
  const roles = (me?.roles ?? []).filter((r) => r !== 'admin') as Exclude<Role, 'admin'>[];
  const [picked, setRole] = useState<Exclude<Role, 'admin'>>((params.role as never) ?? roles[0] ?? 'customer');
  const { run, busy, error } = useAction();
  if (!me) return null;
  const act = async (key: string, fn: () => Promise<unknown>) => { await run(key, fn); await reloadMe(); };
  // The link or an earlier tab may name a role this account doesn't hold (e.g. an admin-only account):
  // fall back to a role it has, and render no checklist when the profile has none for it.
  const role = roles.includes(picked) ? picked : roles[0] ?? picked;
  const ob = me.onboarding[role];
  const missing = (['customer', 'farmer', 'gig_worker'] as const).filter((r) => !roles.includes(r));

  return (
    <Screen>
      <View style={{ maxWidth: 720, width: '100%', alignSelf: 'center', gap: 12 }}>
        <H1>Set up your account</H1>
        {roles.length > 1 ? <Segmented value={role} onChange={setRole} options={roles.map((r) => ({ value: r, label: { customer: 'Customer', farmer: 'Farmer', gig_worker: 'Gig worker' }[r] }))} /> : null}
        {error ? <Notice>{error}</Notice> : null}
        {!ob ? <Notice tone="amber">This account has no {role.replace('_', ' ')} setup yet. Add the role below to start it.</Notice> : null}
        {role === 'customer' && me.onboarding.customer ? <CustomerSteps me={me} act={act} busy={busy} /> : null}
        {role === 'farmer' && me.onboarding.farmer ? <FarmerSteps me={me} act={act} busy={busy} /> : null}
        {role === 'gig_worker' && me.onboarding.gig_worker ? <WorkerSteps me={me} act={act} busy={busy} /> : null}
        {ob?.complete ? <Button title="Continue" onPress={() => router.replace('/')} /> : null}
        {missing.length ? (
          <Card tone="alt">
            <H3>Add another role to this account</H3>
            <Row wrap>{missing.map((r) => <Chip key={r} on={false} label={`+ ${{ customer: 'Customer', farmer: 'Farmer', gig_worker: 'Gig worker' }[r]}`} onPress={() => act('role', () => api.post('/api/me', { role: r })).then(() => setRole(r))} />)}</Row>
          </Card>
        ) : null}
      </View>
    </Screen>
  );
}

type StepProps = { me: Me; act: (k: string, fn: () => Promise<unknown>) => Promise<void>; busy: string | null };

const syncCard = (sessionId?: string) => api.post('/api/onboarding/payment-method-refresh', sessionId ? { session_id: sessionId } : {});

function CustomerSteps({ me, act, busy }: StepProps) {
  const s = me.onboarding.customer!.steps;
  const { setup, session_id } = useLocalSearchParams<{ setup?: string; session_id?: string }>();
  // Stripe sends the person back to /onboarding?setup=success&session_id=cs_...: save that card right away.
  useEffect(() => {
    if (setup !== 'success') return;
    void act('pm-sync', () => syncCard(session_id)).finally(() => router.setParams({ setup: undefined, session_id: undefined }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [setup, session_id]);
  const [notes, setNotes] = useState('');
  const [label, setLabel] = useState('Home');
  const [address, setAddress] = useState('');
  const [gate, setGate] = useState('');
  const [pin, setPin] = useState<{ lat: number; lng: number } | null>(null);
  return (
    <>
      <Step n={1} title="Delivery preferences" done={s.profile}>
        <Field label="Cold-chain / drop-off notes (optional)" value={notes} onChangeText={setNotes} placeholder="Leave cooler bags in the shaded porch bin" />
        <Button title="Save" busy={busy === 'profile'} onPress={() => act('profile', () => api.post('/api/onboarding/customer-profile', { cold_chain_notes: notes || null }))} />
      </Step>
      <Step n={2} title="Delivery address" done={s.address}>
        <Field label="Label" value={label} onChangeText={setLabel} />
        <Field label="Street address" value={address} onChangeText={setAddress} autoComplete="street-address" />
        <Field label="Gate code / instructions (optional)" value={gate} onChangeText={setGate} />
        <Row wrap>
          <Button small variant="secondary" title={pin ? '📍 Pin set from my location' : '📍 Use my current location as the pin'} busy={busy === 'pin'} onPress={() => act('pin', async () => setPin(await currentFix()))} />
        </Row>
        <P small muted>Addresses are geocoded with Mapbox when configured; otherwise set the pin from your location.</P>
        <Button title="Save address" busy={busy === 'addr'} disabled={!address} onPress={() => act('addr', () => api.post('/api/onboarding/address', { label, address, gate_notes: gate || null, location: pin ? { lat: pin.lat, lng: pin.lng } : undefined, is_default: true }))} />
      </Step>
      <Step n={3} title="Payment method" done={s.payment_method}>
        <P small muted>{me.payments_provider === 'stripe' ? 'Cards are saved securely by Stripe. Orders place a temporary hold and are charged after weighing.' : 'Payments are in test-ledger mode until Stripe keys are added. No card is needed.'}</P>
        <Button title={me.payments_provider === 'stripe' ? 'Add a card with Stripe' : 'Use the test ledger'} busy={busy === 'pm'}
          onPress={() => act('pm', async () => {
            const r = await api.post<{ url: string | null }>('/api/onboarding/payment-method', { return_path: '/onboarding' });
            await openHosted(r.url);
            // Native: the browser has closed by now, so pick up the card without waiting for the webhook.
            if (r.url) await syncCard();
          })} />
        {me.payments_provider === 'stripe' ? (
          <Button small variant="secondary" title="I've added my card, check again" busy={busy === 'pm-sync'} onPress={() => act('pm-sync', () => syncCard())} />
        ) : null}
      </Step>
    </>
  );
}

function FarmerSteps({ me, act, busy }: StepProps) {
  const o = me.onboarding.farmer!;
  const farm = o.farms[0];
  const [f, setF] = useState({ name: '', tagline: '', address: '', operating_hours: '', pickup_instructions: '', supports_hybrid_pick: false });
  const [pin, setPin] = useState<{ lat: number; lng: number } | null>(null);
  const [docType, setDocType] = useState<'usda_grant_of_inspection' | 'state_meat_inspection' | 'cold_storage'>('usda_grant_of_inspection');
  const [inspection, setInspection] = useState('');
  const [insExpiry, setInsExpiry] = useState('');
  return (
    <>
      <Step n={1} title="Farm profile" done={o.steps.farm_profile}>
        <Field label="Farm name" value={f.name} onChangeText={(v) => setF({ ...f, name: v })} />
        <Field label="Tagline" value={f.tagline} onChangeText={(v) => setF({ ...f, tagline: v })} placeholder="Orchard & berries" />
        <Field label="Farm address" value={f.address} onChangeText={(v) => setF({ ...f, address: v })} />
        <Field label="Operating hours" value={f.operating_hours} onChangeText={(v) => setF({ ...f, operating_hours: v })} placeholder="Mon–Sat 7 AM – 6 PM" />
        <Field label="Pickup instructions for drivers" value={f.pickup_instructions} onChangeText={(v) => setF({ ...f, pickup_instructions: v })} />
        <ToggleRow label="Offer Pick & Deliver" hint="Gig workers harvest to order, then deliver" value={f.supports_hybrid_pick} onChange={(v) => setF({ ...f, supports_hybrid_pick: v })} />
        <Button small variant="secondary" title={pin ? '📍 Farm pin set' : '📍 I\'m at the farm: set pin from my location'} busy={busy === 'pin'} onPress={() => act('pin', async () => setPin(await currentFix()))} />
        <P small muted>The pin is the center of the 200 m clock-in geofence for shifts.</P>
        <Button title="Save farm" busy={busy === 'farm'} disabled={!f.name || !f.address} onPress={() => act('farm', () => api.post('/api/onboarding/farm', { ...f, location: pin ?? undefined }))} />
      </Step>
      <Step n={2} title="Payouts (Stripe Connect)" done={o.steps.payouts}>
        <Button title="Set up payouts" busy={busy === 'payouts'} onPress={() => act('payouts', async () => { const r = await api.post<{ url: string | null }>('/api/onboarding/payouts', { kind: 'farmer', return_path: '/onboarding' }); await openHosted(r.url); await api.post('/api/onboarding/payouts-refresh'); })} />
      </Step>
      {farm ? (
        <>
          <Step n={3} title="Food safety" done={o.steps.food_safety}>
            <ToggleRow label="FSMA Produce Safety Rule" hint="I attest our produce handling meets FSMA requirements" value={!!farm.fsma_attested_at} onChange={(v) => v && act('fsma', () => api.post('/api/onboarding/attest', { farm_id: farm.id, fsma: true }))} />
            <ToggleRow label="Cold storage at or below 40°F" value={!!farm.cold_storage_attested_at} onChange={(v) => v && act('cold', () => api.post('/api/onboarding/attest', { farm_id: farm.id, cold_storage: true }))} />
            <H3>Meat sales: USDA or state inspection</H3>
            <Segmented value={docType} onChange={setDocType} options={[{ value: 'usda_grant_of_inspection', label: 'USDA grant' }, { value: 'state_meat_inspection', label: 'State inspection' }, { value: 'cold_storage', label: 'Cold storage log' }]} />
            {docType !== 'cold_storage' ? <Field label="Establishment / inspection number" value={inspection} onChangeText={setInspection} placeholder="USDA-EST-4492" /> : null}
            <Button title="Upload document photo" busy={busy === 'doc'} onPress={() => act('doc', async () => {
              const d = await pickDocument(); if (!d) return;
              const id = await api.upload('compliance_doc', d.uri, d.mime);
              await api.post('/api/onboarding/compliance-doc', { farm_id: farm.id, doc_type: docType, upload_id: id, inspection_number: inspection || null });
            })} />
            {farm.docs.map((d, i) => <P key={i} small>{d.doc_type.replace(/_/g, ' ')}: <P small style={{ fontWeight: '700' }}>{d.status}</P></P>)}
            <P small muted>Meat listings unlock after an admin verifies the certificate.</P>
          </Step>
          <Step n={4} title="Worker Protection Standard, water & shade" done={o.steps.wps_attestation}>
            <P small>I attest that workers get EPA WPS pesticide safety training, decontamination supplies, and restricted-entry intervals are respected; water, shade and rest are provided.</P>
            <Button title="I attest" busy={busy === 'wps'} onPress={() => act('wps', () => api.post('/api/onboarding/attest', { farm_id: farm.id, wps: true }))} />
          </Step>
          <Step n={5} title="Liability insurance" done={o.steps.liability_insurance}>
            <P small muted>Upload your farm liability policy (declarations page). An admin checks it; it must be current.</P>
            <Field label="Policy expiry date (YYYY-MM-DD)" value={insExpiry} onChangeText={setInsExpiry} placeholder="2027-06-30" />
            <Button title="Upload policy" busy={busy === 'ins'} disabled={!/^\d{4}-\d{2}-\d{2}$/.test(insExpiry)} onPress={() => act('ins', async () => {
              const d = await pickDocument(); if (!d) return;
              const id = await api.upload('compliance_doc', d.uri, d.mime);
              await api.post('/api/onboarding/compliance-doc', { farm_id: farm.id, doc_type: 'liability_insurance', upload_id: id, expires_at: insExpiry });
            })} />
          </Step>
          <Step n={6} title="Tax form (W-9)" done={o.steps.w9}><W9Form act={act} busy={busy} /></Step>
          <Card tone={farm.onboarding_status === 'approved' ? 'alt' : undefined}>
            <Row style={{ justifyContent: 'space-between' }}>
              <H3>Listing status</H3>
              <Badge tone={farm.onboarding_status === 'approved' ? 'green' : farm.onboarding_status === 'rejected' ? 'red' : 'amber'}>{farm.onboarding_status.replace('_', ' ')}</Badge>
            </Row>
            <P small muted>{farm.onboarding_status === 'approved' ? 'Your farm is visible to customers.' : 'Customers see your farm once food safety, WPS and insurance are approved.'}{farm.onboarding_note ? ` ${farm.onboarding_note}` : ''}</P>
          </Card>
        </>
      ) : null}
    </>
  );
}

function W9Form({ act, busy }: Pick<StepProps, 'act' | 'busy'>) {
  const [w, setW] = useState({ legal_name: '', tax_classification: 'individual', tin_last4: '', signature_name: '' });
  const [certify, setCertify] = useState(false);
  return (
    <>
      <P small muted>Needed for your 1099. We keep only the last 4 digits of your SSN or EIN; Stripe collects the full number for filing.</P>
      <Field label="Legal name (as on your tax return)" value={w.legal_name} onChangeText={(v) => setW({ ...w, legal_name: v })} />
      <Segmented value={w.tax_classification} onChange={(v) => setW({ ...w, tax_classification: v })} options={[{ value: 'individual', label: 'Individual' }, { value: 'sole_proprietor', label: 'Sole prop' }, { value: 'llc', label: 'LLC' }, { value: 'c_corp', label: 'Corp' }, { value: 'partnership', label: 'Partnership' }]} />
      <Field label="SSN / EIN last 4" value={w.tin_last4} onChangeText={(v) => setW({ ...w, tin_last4: v.replace(/\D/g, '') })} maxLength={4} keyboardType="number-pad" />
      <ToggleRow label="I certify under penalties of perjury" hint="The number shown is my correct TIN and I am a U.S. person (IRS Form W-9, Part II)." value={certify} onChange={setCertify} />
      <Field label="Type your legal name to sign" value={w.signature_name} onChangeText={(v) => setW({ ...w, signature_name: v })} />
      <Button title="Sign W-9" busy={busy === 'w9'} disabled={!certify || w.tin_last4.length !== 4 || !w.legal_name || !w.signature_name}
        onPress={() => act('w9', () => api.post('/api/onboarding/w9', { ...w, certify: true }))} />
    </>
  );
}

function WorkerSteps({ me, act, busy }: StepProps) {
  const o = me.onboarding.gig_worker!;
  const [vehicle, setVehicle] = useState<'sedan' | 'suv' | 'pickup_truck' | 'refrigerated_van'>((o.profile?.vehicle_type as never) ?? 'sedan');
  const [desc, setDesc] = useState('');
  const [last4, setLast4] = useState('');
  const [vin, setVin] = useState('');
  const [gear, setGear] = useState<InspectionOutcome | null>(null);
  const [ec, setEc] = useState({ name: o.profile?.emergency_contact_name ?? '', phone: o.profile?.emergency_contact_phone ?? '' });
  return (
    <>
      <Step n={1} title="Vehicle and license" done={o.steps.vehicle}>
        <Segmented value={vehicle} onChange={setVehicle} options={[{ value: 'sedan', label: 'Sedan' }, { value: 'suv', label: 'SUV' }, { value: 'pickup_truck', label: 'Pickup' }, { value: 'refrigerated_van', label: 'Reefer van' }]} />
        <Field label="Make, model, year" value={desc} onChangeText={setDesc} />
        <Field label="Driver's license, last 4" value={last4} onChangeText={setLast4} maxLength={4} autoCapitalize="characters" />
        <Button title="Save" busy={busy === 'veh'} onPress={() => act('veh', () => api.post('/api/onboarding/worker-profile', { vehicle_type: vehicle, vehicle_description: desc || null, license_last4: last4 || null }))} />
      </Step>
      <Step n={2} title="VIN check (NHTSA)" done={o.steps.vin_verified}>
        <P small muted>We decode your VIN with the free NHTSA database and match the body type to the vehicle you chose. Orders over 40 lb need a verified SUV, pickup or van.</P>
        {o.profile?.vehicle_verify_note ? <Notice tone="amber">{o.profile.vehicle_verify_note}</Notice> : null}
        <Field label="17-character VIN" value={vin} onChangeText={(v) => setVin(v.toUpperCase())} maxLength={17} autoCapitalize="characters" />
        <Button title="Check VIN" busy={busy === 'vin'} disabled={!o.steps.vehicle || vin.length !== 17} onPress={() => act('vin', () => api.post('/api/onboarding/vin', { vin }))} />
      </Step>
      <Step n={3} title="Independent contractor agreement" done={o.steps.contractor_agreement}>
        <P small>You choose when to work and which gigs to accept, provide your own vehicle, and are paid per delivery or per shift as an independent contractor. You are responsible for your own taxes. You agree to follow cold-chain and food-safety rules and farm safety instructions.</P>
        <Button title="I agree" busy={busy === 'agree'} disabled={!o.steps.vehicle} onPress={() => act('agree', () => api.post('/api/onboarding/contractor-agreement'))} />
      </Step>
      <Step n={4} title="Background check (Checkr)" done={o.steps.background ? true : o.steps.background_status.replace('_', ' ')}>
        <P small muted>{{
          not_started: 'Checkr runs the check. You enter your SSN and consent on Checkr\'s secure page, not in HarvestRun.',
          invitation_sent: 'Finish the Checkr form. Come back here when you are done.',
          pending: 'Checkr is processing your report (usually 1–3 days). We will notify you.',
          consider: 'Your report needs review. Checkr will contact you before any decision.',
          suspended: 'Checkr needs more information. Check your email from Checkr.',
        }[o.steps.background_status] ?? ''}</P>
        {['not_started', 'invitation_sent'].includes(o.steps.background_status) ? (
          <Button title={o.steps.background_status === 'invitation_sent' ? 'Open the Checkr form' : 'Start background check'} busy={busy === 'bg'} disabled={!o.steps.contractor_agreement}
            onPress={() => act('bg', async () => {
              const url = o.profile?.checkr_invitation_url && o.steps.background_status === 'invitation_sent' ? o.profile.checkr_invitation_url
                : (await api.post<{ invitation_url: string | null }>('/api/onboarding/background-check')).invitation_url;
              await openHosted(url);
            })} />
        ) : null}
        {['invitation_sent', 'pending'].includes(o.steps.background_status) ? (
          <Button small variant="secondary" title="Refresh status" busy={busy === 'bgr'} onPress={() => act('bgr', () => api.post('/api/onboarding/background-check-refresh'))} />
        ) : null}
      </Step>
      <Step n={5} title="Tax form (W-9)" done={o.steps.w9}><W9Form act={act} busy={busy} /></Step>
      <Step n={6} title="Payouts (Stripe Connect)" done={o.steps.payouts}>
        <Button title="Set up payouts" busy={busy === 'payouts'} onPress={() => act('payouts', async () => { const r = await api.post<{ url: string | null }>('/api/onboarding/payouts', { kind: 'gig_worker', return_path: '/onboarding' }); await openHosted(r.url); await api.post('/api/onboarding/payouts-refresh'); })} />
      </Step>
      <Step n={7} title="Emergency contact (for SOS)" done={o.steps.emergency_contact}>
        <Field label="Name" value={ec.name} onChangeText={(v) => setEc({ ...ec, name: v })} />
        <Field label="Mobile (+1…)" value={ec.phone} onChangeText={(v) => setEc({ ...ec, phone: v })} keyboardType="phone-pad" placeholder="+15555550123" />
        <Button title="Save contact" busy={busy === 'ec'} disabled={!ec.name || !/^\+[1-9]\d{7,14}$/.test(ec.phone)} onPress={() => act('ec', () => api.post('/api/onboarding/emergency-contact', ec))} />
      </Step>
      <H2>Optional verifications</H2>
      <Step n={8} title="Insulated cooler (cold-chain gigs)" done={o.steps.cooler === 'approved' ? true : o.steps.cooler}>
        <P small muted>Photo of your insulated cooler or reefer in the vehicle. Unlocks meat and dairy deliveries.</P>
        <Button title="Take cooler photo" busy={busy === 'cooler'} disabled={!o.steps.vehicle} onPress={() => act('cooler', async () => {
          const uri = await takePhoto(); if (!uri) return;
          const uploadId = await api.upload('cooler_verification', uri);
          // Gemma pre-screen (on device when available). A confident 'no cooler' asks for a retake; anything else goes to a person.
          const check = await inspectEquipmentPhoto({ uploadId, localUri: uri });
          setGear(check);
          if (check.verdict === 'blocked') return;
          await api.post('/api/onboarding/cooler', { upload_id: uploadId });
        })} />
        {gear?.verdict === 'blocked' ? <Notice tone="amber">We could not see an insulated cooler in that photo{gear.result?.warnings.length ? `: ${gear.result.warnings.join('; ')}` : ''}. Try again with the lid open and ice packs visible.</Notice> : null}
        {gear && gear.verdict !== 'blocked' ? <P small muted>Photo sent for review{gear.verdict === 'approved' ? ' (looks good)' : ''}.</P> : null}
      </Step>
      <Step n={9} title="Farm Labor readiness" done={o.steps.farm_labor === 'approved' ? true : o.steps.farm_labor}>
        <P small>I can lift 50 lb, work outdoors in heat with breaks, and will follow WPS safety instructions on farms.</P>
        <Button title="Request Farm Labor approval" busy={busy === 'labor'} disabled={!o.steps.vehicle} onPress={() => act('labor', () => api.post('/api/onboarding/farm-labor'))} />
      </Step>
    </>
  );
}
