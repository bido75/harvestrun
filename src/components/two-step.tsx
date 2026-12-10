// Two-step sign-in settings: turn on with an authenticator app (secret shown once, then a code confirms
// it), or turn off with a current code. Talks to /api/auth/mfa-* (see src/server/services/mfa.ts).
import { useState } from 'react';
import { View } from 'react-native';
import QRCode from 'react-native-qrcode-svg';
import { Badge, Button, Card, Field, H3, Notice, P, Row } from '@/components/ui';
import { api } from '@/lib/api';

export function TwoStepCard({ on, onDone }: { on: boolean; onDone: () => Promise<void> }) {
  const [secret, setSecret] = useState<string | null>(null);
  const [uri, setUri] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setError(null); setDone(null);
    try { await fn(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  return (
    <Card>
      <H3>Two-step sign-in</H3>
      <Row><P>{on ? 'On. Signing in asks for a code from your authenticator app.' : 'Off. Add an authenticator app for an extra check when you sign in.'}</P>{on ? <Badge>On</Badge> : <Badge tone="amber">Off</Badge>}</Row>
      {error ? <Notice>{error}</Notice> : null}
      {done ? <Notice tone="green">{done}</Notice> : null}

      {!on && !secret ? (
        <Button small variant="secondary" title="Set up an authenticator app" busy={busy}
          onPress={() => run(async () => {
            const r = await api.post<{ secret: string; otpauth_uri: string }>('/api/auth/mfa-enroll', {});
            setSecret(r.secret); setUri(r.otpauth_uri); setCode('');
          })} />
      ) : null}

      {!on && secret ? (
        <>
          <P small>Scan this code with your authenticator app (Google Authenticator, 1Password, Authy or similar), then type the 6-digit code it shows.</P>
          {uri ? <View style={{ alignSelf: 'center', padding: 12, backgroundColor: '#fff', borderRadius: 8 }}><QRCode value={uri} size={160} /></View> : null}
          <P small muted>Cannot scan it? Type this key into the app instead: {secret}</P>
          <Field label="6-digit code" value={code} onChangeText={(v) => setCode(v.replace(/\D/g, ''))} keyboardType="number-pad" maxLength={6} />
          <Button small title="Turn on" busy={busy} disabled={code.length !== 6}
            onPress={() => run(async () => {
              await api.post('/api/auth/mfa-confirm', { code });
              setSecret(null); setUri(null); setCode('');
              setDone('Two-step sign-in is on.');
              await onDone();
            })} />
        </>
      ) : null}

      {on ? (
        <>
          <Field label="Current 6-digit code, to turn it off" value={code} onChangeText={(v) => setCode(v.replace(/\D/g, ''))} keyboardType="number-pad" maxLength={6} />
          <Button small variant="secondary" title="Turn off two-step sign-in" busy={busy} disabled={code.length !== 6}
            onPress={() => run(async () => {
              await api.post('/api/auth/mfa-disable', { code });
              setCode('');
              setDone('Two-step sign-in is off.');
              await onDone();
            })} />
        </>
      ) : null}
    </Card>
  );
}
