// Marketing consent UI: the three separate, optional, unchecked checkboxes with their disclosure text
// right beside them, the public lead-capture card, the signed-in opt-in card (checkout, order delivered),
// the profile switches and the public legal footer. Texts come from /api/marketing/program so what a
// person sees is exactly what the server stores as proof.
import { Link, router } from 'expo-router';
import { useState, type ReactNode } from 'react';
import { Platform, Pressable, Text, TextInput, View } from 'react-native';
import { Badge, Button, Card, Chip, Field, H3, Loading, Notice, P, Row, ToggleRow } from '@/components/ui';
import { colors, radius, space } from '@/constants/theme';
import { INTEREST_LABEL, INTERESTED_AS_LABEL, type ConsentChannel, type ConsentStatus, type LeadSource } from '@/domain/marketing';
import { api } from '@/lib/api';
import { useSession } from '@/lib/session';
import { useApi } from '@/lib/use-api';

export interface Program {
  version: string;
  brand: string;
  disclosures: Record<ConsentChannel, { channel: ConsentChannel; label: string; text: string; links: { label: string; path: string }[] }>;
  sms_frequency: string;
  legal_name: string;
  support_email: string;
  support_phone: string;
  postal_address: string;
  sms_number: string | null;
  privacy_sms_clause: string;
  sample_messages: { marketing: string; transactional: string };
  keyword_replies: { stop: string; start: string; help: string; join: string };
  interested_as: (keyof typeof INTERESTED_AS_LABEL)[];
  interests: (keyof typeof INTEREST_LABEL)[];
}

export interface MyConsent {
  version: string;
  sms_transactional: ConsentStatus; sms_marketing: ConsentStatus; email_marketing: ConsentStatus;
  sms_marketing_opted_in_at: string | null; email_opted_in_at: string | null; source: string | null;
  history: { channel: ConsentChannel; action: string; method: string; created_at: string }[];
}

export type Consents = Partial<Record<ConsentChannel, boolean>>;

export function useProgram() {
  return useApi<Program>('/api/marketing/program', 0);
}

/** The page the person is on, for the consent record (web only; native apps send the screen path). */
export function currentPageUrl(fallbackPath: string) {
  if (Platform.OS === 'web' && typeof window !== 'undefined') return window.location.href;
  return `app://harvestrun${fallbackPath}`;
}

function utmFromUrl(): Record<string, string> {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return {};
  const out: Record<string, string> = {};
  new URLSearchParams(window.location.search).forEach((v, k) => { if (/^utm_[a-z]{2,10}$/.test(k)) out[k] = v.slice(0, 200); });
  return out;
}

const deviceZone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return null; } };

/** Inline link that is a real <a href> on web, so reviewers and crawlers can follow it. */
export function InlineLink({ href, children }: { href: string; children: ReactNode }) {
  return <Link href={href as never} style={{ color: colors.primary, fontWeight: '700', textDecorationLine: 'underline' }}>{children}</Link>;
}

/** One checkbox with its full disclosure beside it. Starts unchecked; the parent owns the state. */
export function ConsentCheckbox({ d, checked, onChange }: { d: Program['disclosures'][ConsentChannel]; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <Pressable onPress={() => onChange(!checked)} accessibilityRole="checkbox" accessibilityState={{ checked }} accessibilityLabel={d.label}
      style={{ flexDirection: 'row', gap: space.sm, alignItems: 'flex-start', paddingVertical: 4 }}>
      <View style={{ width: 22, height: 22, borderRadius: 5, borderWidth: 2, borderColor: checked ? colors.primary : colors.textMuted, backgroundColor: checked ? colors.primary : colors.surface,
        alignItems: 'center', justifyContent: 'center', marginTop: 1 }}>
        {checked ? <Text style={{ color: colors.white, fontWeight: '900', fontSize: 14, lineHeight: 16 }}>✓</Text> : null}
      </View>
      <Text style={{ flex: 1, color: colors.text, fontSize: 14, lineHeight: 20 }}>
        {/* The bold part plus the rest is exactly d.text, the wording stored with the consent. */}
        <Text style={{ fontWeight: '700' }}>{d.text.slice(0, d.label.length)}</Text>
        {d.text.slice(d.label.length)}{' '}
        {d.links.map((l, i) => <Text key={l.path}>{i ? ' · ' : ''}<InlineLink href={l.path}>{l.label}</InlineLink></Text>)}
      </Text>
    </Pressable>
  );
}

export function ConsentCheckboxes({ program, channels, value, onChange }: { program: Program; channels: ConsentChannel[]; value: Consents; onChange: (v: Consents) => void }) {
  return (
    <View style={{ gap: space.xs }}>
      <Row><P small style={{ fontWeight: '700' }}>Texts and emails</P><Badge tone="gray">Optional</Badge></Row>
      {channels.map((ch) => <ConsentCheckbox key={ch} d={program.disclosures[ch]} checked={!!value[ch]} onChange={(v) => onChange({ ...value, [ch]: v })} />)}
    </View>
  );
}

/** Hidden field real people never see or fill. */
function Honeypot({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <View style={{ position: 'absolute', left: -10000, width: 1, height: 1, overflow: 'hidden' }} aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      <TextInput value={value} onChangeText={onChange} placeholder="Website" tabIndex={-1 as 0} autoComplete="off" />
    </View>
  );
}

/** Public lead capture: name, contact, ZIP, interests and the three optional boxes. */
export function LeadCaptureCard({ source, title, intro, showInterestedAs = true, smsFirst = false }: {
  source: LeadSource; title: string; intro?: string; showInterestedAs?: boolean; smsFirst?: boolean;
}) {
  const { data: program, error: loadError } = useProgram();
  const [first, setFirst] = useState('');
  const [last, setLast] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [zip, setZip] = useState('');
  const [as, setAs] = useState<string[]>(showInterestedAs ? [] : ['customer']);
  const [interests, setInterests] = useState<string[]>([]);
  const [consents, setConsents] = useState<Consents>({});
  const [website, setWebsite] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ saved: Record<string, string>; message: string } | null>(null);
  const toggle = (list: string[], set: (v: string[]) => void, v: string) => set(list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);

  if (loadError) return <Card><Notice>{loadError}</Notice></Card>;
  if (!program) return <Card><Loading /></Card>;
  if (done) {
    const sms = done.saved.sms_marketing || done.saved.sms_transactional;
    return (
      <Card>
        <H3>You&apos;re on the list 🌱</H3>
        <Notice tone="green">{done.message}</Notice>
        {sms ? <P small>Watch for a confirmation text from {program.sms_number ?? 'HarvestRun'}. Reply <Text style={{ fontWeight: '800' }}>STOP</Text> at any time to cancel or <Text style={{ fontWeight: '800' }}>HELP</Text> for help.</P> : null}
        <P small muted>Changed your mind? <InlineLink href="/unsubscribe">Unsubscribe here</InlineLink>.</P>
      </Card>
    );
  }
  const channels: ConsentChannel[] = smsFirst ? ['sms_marketing', 'sms_transactional', 'email_marketing'] : ['email_marketing', 'sms_marketing', 'sms_transactional'];
  const submit = async () => {
    setBusy(true); setError(null);
    try {
      const r = await api.post<{ saved: Record<string, string>; message: string }>('/api/marketing/subscribe', {
        first_name: first, last_name: last || null, email: email || null, phone: phone || null, zip, interested_as: as, interests, source,
        page_url: currentPageUrl(`/${source}`), utm: utmFromUrl(), timezone: deviceZone(), consents, consent_version: program.version, website: website || null,
      });
      setDone(r);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card>
      <H3>{title}</H3>
      {intro ? <P small muted>{intro}</P> : null}
      <Row wrap><Field label="First name" value={first} onChangeText={setFirst} autoComplete="given-name" /><Field label="Last name (optional)" value={last} onChangeText={setLast} autoComplete="family-name" /></Row>
      <Row wrap>
        <Field label="Mobile number" value={phone} onChangeText={setPhone} keyboardType="phone-pad" autoComplete="tel" placeholder="(410) 555-0123" />
        <Field label="Email" value={email} onChangeText={setEmail} keyboardType="email-address" autoCapitalize="none" autoComplete="email" />
      </Row>
      <Field label="ZIP code" value={zip} onChangeText={(v) => setZip(v.replace(/\D/g, '').slice(0, 5))} keyboardType="number-pad" autoComplete="postal-code" maxLength={5} />
      {showInterestedAs ? (
        <>
          <P small style={{ fontWeight: '700' }}>I&apos;m interested in</P>
          <Row wrap>{program.interested_as.map((k) => <Chip key={k} label={INTERESTED_AS_LABEL[k]} on={as.includes(k)} onPress={() => toggle(as, setAs, k)} />)}</Row>
        </>
      ) : null}
      {as.includes('customer') ? (
        <>
          <P small style={{ fontWeight: '700' }}>What would you buy?</P>
          <Row wrap>{program.interests.map((k) => <Chip key={k} label={INTEREST_LABEL[k]} on={interests.includes(k)} onPress={() => toggle(interests, setInterests, k)} />)}</Row>
        </>
      ) : null}
      <ConsentCheckboxes program={program} channels={channels} value={consents} onChange={setConsents} />
      <Honeypot value={website} onChange={setWebsite} />
      {error ? <Notice>{error}</Notice> : null}
      <Button title="Sign me up" busy={busy} disabled={!first.trim() || zip.length !== 5 || (!email.trim() && !phone.trim())} onPress={submit} />
      <P small muted>You can submit this form without checking any box. We never sell or share your number or text consent.</P>
    </Card>
  );
}

/** Signed-in opt-in card for checkout and the delivered order. Saving is separate from placing an order. */
export function MarketingOptInCard({ source, title, onlyMarketing, dismissKey }: {
  source: 'checkout' | 'order_delivered'; title: string; onlyMarketing?: boolean; dismissKey?: string;
}) {
  const { me } = useSession();
  const { data: program } = useProgram();
  const { data: mine, refresh } = useApi<MyConsent>('/api/marketing/me', 0);
  const [consents, setConsents] = useState<Consents>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [dismissed, setDismissed] = useState(() => !!dismissKey && Platform.OS === 'web' && typeof localStorage !== 'undefined' && localStorage.getItem(dismissKey) === '1');
  if (!program || !mine || dismissed) return null;
  const hasPhone = !!me?.user.phone;
  const open = (['sms_transactional', 'sms_marketing', 'email_marketing'] as ConsentChannel[])
    .filter((ch) => !(onlyMarketing && ch === 'sms_transactional'))
    .filter((ch) => mine[ch] !== 'opted_in')
    .filter((ch) => ch === 'email_marketing' || hasPhone);
  if (saved) return <Notice tone="green">Saved. Reply STOP to any text to opt out, or use the link in any email.</Notice>;
  if (!open.length) return null;
  const dismiss = () => {
    if (dismissKey && Platform.OS === 'web' && typeof localStorage !== 'undefined') localStorage.setItem(dismissKey, '1');
    setDismissed(true);
  };
  return (
    <Card tone="alt">
      <Row style={{ justifyContent: 'space-between' }}>
        <H3>{title}</H3>
        {dismissKey ? <Pressable onPress={dismiss} accessibilityRole="button" accessibilityLabel="Dismiss"><Text style={{ color: colors.textMuted, fontSize: 18 }}>✕</Text></Pressable> : null}
      </Row>
      <ConsentCheckboxes program={program} channels={open} value={consents} onChange={setConsents} />
      {!hasPhone ? <P small muted>Want texts? Add a mobile number in <InlineLink href="/profile">your profile</InlineLink>.</P> : null}
      {error ? <Notice>{error}</Notice> : null}
      <Button small variant="secondary" title="Save my choices" busy={busy} disabled={!Object.values(consents).some(Boolean)} onPress={async () => {
        setBusy(true); setError(null);
        try {
          await api.post('/api/marketing/me', { consents, consent_version: program.version, source, page_url: currentPageUrl(`/${source}`) });
          setSaved(true);
          void refresh();
        } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
      }} />
    </Card>
  );
}

/** Profile > Preferences: current consent per channel, with the disclosure under each switch. */
export function MarketingPrefsCard() {
  const { me } = useSession();
  const { data: program } = useProgram();
  const { data: mine, refresh } = useApi<MyConsent>('/api/marketing/me', 0);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!program || !mine) return <Card><Loading /></Card>;
  const set = async (ch: ConsentChannel | 'all_off', on: boolean) => {
    setBusy(ch); setError(null);
    try {
      const consents: Consents = ch === 'all_off' ? { sms_marketing: false, email_marketing: false } : { [ch]: on };
      await api.post('/api/marketing/me', { consents, consent_version: program.version, source: 'profile', page_url: currentPageUrl('/profile') });
      await refresh();
    } catch (e) { setError((e as Error).message); } finally { setBusy(null); }
  };
  const since = (iso: string | null) => (iso ? ` since ${new Date(iso).toLocaleDateString()}` : '');
  const hasPhone = !!me?.user.phone;
  const row = (ch: ConsentChannel, title: string, needsPhone: boolean) => (
    <View style={{ gap: 2 }}>
      <ToggleRow label={title} value={mine[ch] === 'opted_in'} disabled={!!busy || (needsPhone && !hasPhone && mine[ch] !== 'opted_in')} onChange={(v) => set(ch, v)}
        hint={mine[ch] === 'opted_in' ? `On${ch === 'sms_marketing' ? since(mine.sms_marketing_opted_in_at) : ch === 'email_marketing' ? since(mine.email_opted_in_at) : ''}` : mine[ch] === 'opted_out' ? 'Off (you opted out)' : 'Off'} />
      <P small muted>{program.disclosures[ch].text}</P>
    </View>
  );
  return (
    <Card>
      <H3>Texts and emails from HarvestRun</H3>
      <P small muted>All optional. Turning one on records your consent with the wording below; turning it off stops it right away.</P>
      {row('sms_transactional', 'Order & delivery texts', true)}
      {row('sms_marketing', 'Offer & farm-drop texts', true)}
      {row('email_marketing', 'Offer emails', false)}
      {!hasPhone ? <P small muted>Add a mobile number above to turn on texts.</P> : null}
      {error ? <Notice>{error}</Notice> : null}
      {mine.sms_marketing === 'opted_in' || mine.email_marketing === 'opted_in'
        ? <Button small variant="secondary" title="Unsubscribe from all marketing" busy={busy === 'all_off'} onPress={() => set('all_off', false)} /> : null}
      <P small muted>Texts: reply STOP to any HarvestRun text to stop all texts, HELP for help. <InlineLink href="/sms-terms">SMS Terms</InlineLink> · <InlineLink href="/privacy">Privacy</InlineLink></P>
    </Card>
  );
}

/** Web footer on every page: legal links reviewers look for. */
export function LegalFooter() {
  const links: [string, string][] = [['Privacy', '/privacy'], ['Terms', '/terms'], ['SMS Terms', '/sms-terms'], ['Get texts', '/sms-opt-in'], ['Unsubscribe', '/unsubscribe']];
  return (
    <View style={{ borderTopWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, paddingVertical: space.sm, paddingHorizontal: space.lg }}>
      <Row wrap gap={space.md} style={{ justifyContent: 'center' }}>
        {links.map(([label, href]) => <Link key={href} href={href as never} style={{ color: colors.primaryDark, fontSize: 13, fontWeight: '600' }}>{label}</Link>)}
        <Text style={{ color: colors.textMuted, fontSize: 12 }}>Texts: reply STOP to opt out, HELP for help.</Text>
      </Row>
    </View>
  );
}

/** Small markdown renderer for the legal pages (headings, bullets, quotes, bold). */
export function LegalText({ markdown }: { markdown: string }) {
  const blocks = markdown.split(/\n{2,}/);
  return (
    <View style={{ gap: space.sm }}>
      {blocks.map((b, i) => {
        const t = b.trim();
        if (!t) return null;
        const h = /^(#{1,3}) ([^\n]*)$/.exec(t);
        if (h) return <Text key={i} style={{ fontSize: h[1].length === 1 ? 22 : 18, fontWeight: '800', color: colors.text, marginTop: space.sm }}>{strip(h[2])}</Text>;
        if (t.startsWith('>')) return <View key={i} style={{ borderLeftWidth: 3, borderColor: colors.accent, paddingLeft: space.sm, backgroundColor: colors.accentSoft, borderRadius: radius.sm, padding: space.sm }}><P small>{strip(t.replace(/^>\s?/gm, ''))}</P></View>;
        if (/^[-*]\s/m.test(t)) return <View key={i} style={{ gap: 2 }}>{t.split('\n').map((l, j) => <P key={j}>{/^[-*]\s/.test(l) ? `•  ${strip(l.replace(/^[-*]\s+/, ''))}` : strip(l)}</P>)}</View>;
        return <P key={i}>{strip(t)}</P>;
      })}
    </View>
  );
}
const strip = (s: string) => s.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)');

/** Shared layout for the public pages: readable width plus a way back. */
export function PublicPage({ title, children }: { title: string; children: ReactNode }) {
  const { status } = useSession();
  return (
    <View style={{ maxWidth: 760, width: '100%', alignSelf: 'center', gap: space.md }}>
      <Text accessibilityRole="header" style={{ fontSize: 28, fontWeight: '800', color: colors.text, letterSpacing: -0.4 }}>{title}</Text>
      {children}
      <Row wrap style={{ marginTop: space.lg }}>
        <Button small variant="ghost" title={status === 'signed_in' ? '← Back to the app' : '← HarvestRun home'} onPress={() => router.navigate((status === 'signed_in' ? '/' : '/welcome') as never)} />
      </Row>
    </View>
  );
}
