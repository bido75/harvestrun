import { useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { InlineLink, PublicPage } from '@/components/marketing-consent';
import { Button, Card, Chip, Field, Notice, P, Row, Screen } from '@/components/ui';
import { api } from '@/lib/api';

/** /unsubscribe: public opt-out. From an email link (?t=) it is one tap; otherwise enter an email or number. */
export default function Unsubscribe() {
  const { t } = useLocalSearchParams<{ t?: string }>();
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [channels, setChannels] = useState<('sms' | 'email')[]>(['email', 'sms']);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const send = async (body: object) => {
    setBusy(true); setError(null);
    try { setDone((await api.post<{ message: string }>('/api/marketing/unsubscribe', body)).message); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const toggle = (c: 'sms' | 'email') => setChannels((x) => (x.includes(c) ? x.filter((y) => y !== c) : [...x, c]));
  return (
    <Screen>
      <PublicPage title="Unsubscribe">
        {done ? <Notice tone="green">{done}</Notice> : t ? (
          <Card>
            <P>Stop HarvestRun marketing emails to the address this link was sent to?</P>
            {error ? <Notice>{error}</Notice> : null}
            <Button title="Unsubscribe me" busy={busy} onPress={() => send({ token: t })} />
          </Card>
        ) : (
          <Card>
            <P>Enter your email or mobile number and choose what to stop. It takes effect right away.</P>
            <Row wrap>
              <Field label="Email" value={email} onChangeText={setEmail} keyboardType="email-address" autoCapitalize="none" autoComplete="email" />
              <Field label="Mobile number" value={phone} onChangeText={setPhone} keyboardType="phone-pad" autoComplete="tel" />
            </Row>
            <Row wrap>
              <Chip label="Offer emails" on={channels.includes('email')} onPress={() => toggle('email')} />
              <Chip label="Offer texts" on={channels.includes('sms')} onPress={() => toggle('sms')} />
            </Row>
            {error ? <Notice>{error}</Notice> : null}
            <Button title="Unsubscribe" busy={busy} disabled={(!email.trim() && !phone.trim()) || !channels.length} onPress={() => send({ email: email || null, phone: phone || null, channels })} />
          </Card>
        )}
        <P small muted>To stop every HarvestRun text, including order updates, reply STOP to any of our texts. Signed in? Manage everything in Profile › Preferences. <InlineLink href="/sms-terms">SMS Terms</InlineLink></P>
      </PublicPage>
    </Screen>
  );
}
