import { useState } from 'react';
import { View } from 'react-native';
import { ConsentCheckboxes, currentPageUrl, InlineLink, useProgram, type Consents } from '@/components/marketing-consent';
import { PhoneBackupSignIn } from '@/components/phone-backup';
import { Badge, Button, Card, Chip, Field, H1, H3, Notice, P, Row, Screen, Segmented } from '@/components/ui';
import { api } from '@/lib/api';
import { useSession, type Role } from '@/lib/session';

type Mode = 'password' | 'code' | 'signup' | 'reset';
type Tokens = { access_token: string; refresh_token: string; expires_in: number; dev_code?: string };

const ROLES: { value: Exclude<Role, 'admin'>; label: string }[] = [
  { value: 'customer', label: '🛒 Buy food' },
  { value: 'farmer', label: '🚜 Sell from my farm' },
  { value: 'gig_worker', label: '🚚 Deliver & work shifts' },
];

export default function SignIn() {
  const { signIn } = useSession();
  const [mode, setMode] = useState<Mode>('password');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [roles, setRoles] = useState<Role[]>(['customer']);
  // Optional, separate and unchecked: creating an account never depends on these.
  const [consents, setConsents] = useState<Consents>({});
  const { data: program } = useProgram();
  const [code, setCode] = useState('');
  const [mfaTicket, setMfaTicket] = useState<string | null>(null);
  const [codeSent, setCodeSent] = useState(false);
  const [devCode, setDevCode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setError(null); setInfo(null);
    try { await fn(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const sendCode = (purpose: 'login' | 'reset_password') => run(async () => {
    const r = await api.post<{ dev_code?: string }>('/api/auth/request-code', { email, purpose });
    setCodeSent(true); setDevCode(r.dev_code ?? null);
    setInfo('If that email has an account, a 6-digit code is on its way. It expires in 10 minutes.');
  });

  return (
    <Screen>
      <View style={{ maxWidth: 460, width: '100%', alignSelf: 'center', gap: 12 }}>
        <H1>Welcome to HarvestRun</H1>
        <P muted>Farm-fresh food, delivered by neighbors.</P>
        <Segmented<Mode> value={mode} onChange={(m) => { setMode(m); setError(null); setCodeSent(false); setDevCode(null); setMfaTicket(null); }}
          options={[{ value: 'password', label: 'Sign in' }, { value: 'code', label: 'Email code' }, { value: 'signup', label: 'Create account' }]} />
        <Card>
          <View style={{ gap: 10 }}>
            <Field label="Email" value={email} onChangeText={setEmail} autoCapitalize="none" keyboardType="email-address" autoComplete="email" textContentType="emailAddress" />
            {mode === 'signup' ? (
              <>
                <Field label="Full name" value={name} onChangeText={setName} autoComplete="name" />
                <Field label="Mobile number (optional)" value={phone} onChangeText={setPhone} keyboardType="phone-pad" autoComplete="tel" />
                <H3>I want to…</H3>
                <Row wrap>{ROLES.map((r) => <Chip key={r.value} label={r.label} on={roles.includes(r.value)} onPress={() => setRoles((x) => (x.includes(r.value) ? x.filter((y) => y !== r.value) : [...x, r.value]))} />)}</Row>
                <P small muted>You can add more roles later from the same account.</P>
                {program ? (
                  <ConsentCheckboxes program={program}
                    channels={phone.trim() ? ['sms_transactional', 'sms_marketing', 'email_marketing'] : ['email_marketing']}
                    value={consents} onChange={setConsents} />
                ) : null}
                {!phone.trim() ? <P small muted>Add a mobile number to see text-message options.</P> : null}
              </>
            ) : null}
            {mode === 'password' || mode === 'signup' ? (
              <Field label={mode === 'signup' ? 'Password (10+ characters, letters and numbers)' : 'Password'} value={password} onChangeText={setPassword} secureTextEntry autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} />
            ) : null}
            {(mode === 'code' || mode === 'reset') && codeSent ? (
              <>
                <Field label="6-digit code" value={code} onChangeText={setCode} keyboardType="number-pad" maxLength={6} autoComplete="one-time-code" textContentType="oneTimeCode" />
                {mode === 'reset' ? <Field label="New password" value={password} onChangeText={setPassword} secureTextEntry autoComplete="new-password" /> : null}
              </>
            ) : null}
            {devCode ? <Notice tone="amber">Development mode: your code is {devCode} (the email did not go out, so the code is shown here).</Notice> : null}
            {info ? <Notice tone="green">{info}</Notice> : null}
            {error ? <Notice>{error}</Notice> : null}

            {mode === 'password' ? (
              <>
                {mfaTicket ? (
                  <>
                    <Field label="6-digit code from your authenticator app" value={code} onChangeText={(v) => setCode(v.replace(/\D/g, ''))} keyboardType="number-pad" maxLength={6} autoComplete="one-time-code" />
                    <Button title="Verify and sign in" busy={busy} disabled={code.length !== 6}
                      onPress={() => run(async () => signIn(await api.post<Tokens>('/api/auth/mfa-verify', { ticket: mfaTicket, code })))} />
                    <PhoneBackupSignIn purpose="mfa_fallback" mfaTicket={mfaTicket} onSignedIn={signIn} />
                  </>
                ) : (
                  <Button title="Sign in" busy={busy} disabled={!email || !password}
                    onPress={() => run(async () => {
                      const r = await api.post<Tokens & { mfa_required?: boolean; mfa_ticket?: string }>('/api/auth/login', { email, password });
                      if (r.mfa_required && r.mfa_ticket) { setMfaTicket(r.mfa_ticket); setCode(''); return; }
                      await signIn(r);
                    })} />
                )}
                <Button title="Forgot password?" variant="ghost" small onPress={() => { setMode('reset'); setCodeSent(false); }} />
              </>
            ) : null}
            {mode === 'code' ? (
              !codeSent
                ? <Button title="Email me a sign-in code" busy={busy} disabled={!email} onPress={() => sendCode('login')} />
                : <Button title="Sign in" busy={busy} disabled={code.length !== 6} onPress={() => run(async () => signIn(await api.post<Tokens>('/api/auth/verify-code', { email, code, purpose: 'login' })))} />
            ) : null}
            {mode === 'code' ? <PhoneBackupSignIn purpose="recovery" onSignedIn={signIn} /> : null}
            {mode === 'reset' ? (
              !codeSent
                ? <Button title="Email me a reset code" busy={busy} disabled={!email} onPress={() => sendCode('reset_password')} />
                : <Button title="Set new password" busy={busy} disabled={code.length !== 6 || !password} onPress={() => run(async () => {
                    await api.post('/api/auth/reset-password', { email, code, password });
                    setMode('password'); setCodeSent(false); setDevCode(null); setInfo('Password updated. Sign in with your new password.');
                  })} />
            ) : null}
            {mode === 'signup' ? (
              <Button title="Create account" busy={busy} disabled={!email || !password || !name || !roles.length} onPress={() => run(async () => {
                // Text boxes only count when a number was given (they are hidden otherwise).
                const chosen: Consents = phone.trim() ? consents : { email_marketing: consents.email_marketing };
                const t = await api.post<Tokens>('/api/auth/signup', { email, password, full_name: name, phone: phone || undefined, roles,
                  consents: chosen, consent_version: program?.version, page_url: currentPageUrl('/sign-in') });
                if (t.dev_code) setDevCode(t.dev_code);
                await signIn(t);
              })} />
            ) : null}
          </View>
        </Card>
        <P small muted>Not ready for an account? <InlineLink href="/subscribe">Get updates</InlineLink> · <InlineLink href="/sms-opt-in">Get texts</InlineLink></P>
        <Card tone="alt">
          <Row wrap><Badge tone="gray">Demo accounts</Badge></Row>
          <P small muted>jordan@ (customer), sam@ and lea@ (farmers), marcus@, ana@ and ray@ (workers; ray@ has a pickup truck for live-animal hauls), admin@ — all at demo.harvestrun.app. Password is the SEED_DEMO_PASSWORD in your .env, or use “Email code”.</P>
        </Card>
      </View>
    </Screen>
  );
}
