// Sign in with a backup code sent to the account's verified phone (OTP fallback).
//   recovery      can't get into email: the number must be verified on an account without two-step sign-in.
//   mfa_fallback  password is right but the authenticator app is gone: texts the account's verified number.
// Texts go through Firebase Phone Auth when it is set up, otherwise Twilio Verify (which also offers a call).
// The server signs the account in only after it verified the code or Firebase token itself
// (src/server/services/otp-fallback.ts).
import { useState } from 'react';
import { View } from 'react-native';
import { Button, Field, Notice, P, Row } from '@/components/ui';
import { api } from '@/lib/api';
import { firebasePhone } from '@/lib/auth/firebase-phone';
import { backupAvailable, callAvailable, confirmPhoneCode, describePath, startBackup, type BackupChannel, type FallbackOptions, type VerifyPath } from '@/lib/auth/otp-fallback';
import { useApi } from '@/lib/use-api';

type Tokens = { access_token: string; refresh_token: string; expires_in: number };

export function PhoneBackupSignIn({ purpose, mfaTicket, onSignedIn }: { purpose: 'recovery' | 'mfa_fallback'; mfaTicket?: string; onSignedIn: (t: Tokens) => Promise<void> | void }) {
  const { data: options } = useApi<FallbackOptions>('/api/auth/otp-fallback-options', 0);
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [path, setPath] = useState<VerifyPath | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const deps = { post: api.post, options: options ?? null, firebase: firebasePhone };
  if (!backupAvailable(options ?? null, firebasePhone)) return null;
  const run = async (k: string, fn: () => Promise<void>) => {
    setBusy(k); setError(null);
    try { await fn(); } catch (e) { setError((e as Error).message); } finally { setBusy(null); }
  };
  const send = (channel: BackupChannel) => run(channel, async () => {
    setPath(await startBackup(deps, phone.trim(), purpose, channel, 'user_requested', mfaTicket));
    setCode('');
  });
  const valid = /^\+[1-9]\d{7,14}$/.test(phone.trim());
  return (
    <View style={{ gap: 8 }}>
      <P small muted>{purpose === 'mfa_fallback'
        ? 'Lost your authenticator app? We can send a code to the verified mobile number on this account instead.'
        : 'Can\'t get into your email? Use the verified mobile number on your account.'}</P>
      <Field label="Verified mobile number" value={phone} onChangeText={(v) => { setPhone(v); setPath(null); }} keyboardType="phone-pad" placeholder="+15555550123" autoComplete="tel" />
      <Row wrap gap={6}>
        <Button small variant="secondary" title="Use backup OTP verification" busy={busy === 'sms'} disabled={!valid} onPress={() => send('sms')} />
        {callAvailable(options ?? null) ? <Button small variant="ghost" title="Call me instead" busy={busy === 'call'} disabled={!valid} onPress={() => send('call')} /> : null}
      </Row>
      {path ? (
        <>
          <P small muted>{purpose === 'recovery' ? 'If that number is verified on an account, a code is on its way.' : describePath(path)}</P>
          <Field label="Code" value={code} onChangeText={(v) => setCode(v.replace(/\D/g, ''))} keyboardType="number-pad" maxLength={10} autoComplete="one-time-code" />
          <Button title="Verify and sign in" busy={busy === 'verify'} disabled={code.length < 4} onPress={() => run('verify', async () => {
            const r = await confirmPhoneCode(deps, path, phone.trim(), purpose, code, mfaTicket);
            await onSignedIn({ access_token: r.access_token!, refresh_token: r.refresh_token!, expires_in: r.expires_in });
          })} />
        </>
      ) : null}
      {error ? <Notice>{error}</Notice> : null}
    </View>
  );
}
