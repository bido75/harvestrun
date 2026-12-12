// Admin console chrome: section nav filtered by the admin's sub-role permissions, the step-up prompt
// (sensitive actions retry automatically after re-authentication), reason-code pickers and a document viewer.
import { router, usePathname } from 'expo-router';
import { createContext, createElement, useCallback, useContext, useRef, useState, type ReactNode } from 'react';
import { Image, Linking, Modal, Platform, Pressable, ScrollView, Text, View } from 'react-native';
import { Badge, Button, Card, Chip, Field, H3, Notice, P, Row } from '@/components/ui';
import { colors, radius, space } from '@/constants/theme';
import { permissionsFor, REASON_CODES, SUB_ROLE_LABEL, type AdminPermission, type AdminSubRole, type ReasonGroup } from '@/domain/admin';
import { api, ApiError } from '@/lib/api';
import { invalidateAll, useApi } from '@/lib/use-api';

export type AdminMe = { user_id: string; full_name: string; email: string; sub_roles: AdminSubRole[]; step_up_until: string | null; two_step_on: boolean };

export function useAdminMe() {
  const { data, error } = useApi<AdminMe>('/api/admin/me', 60_000);
  return { me: data, error, perms: permissionsFor(data?.sub_roles ?? []) };
}

const SECTIONS: { href: string; label: string; perm: AdminPermission }[] = [
  { href: '/admin', label: 'Overview', perm: 'console.view' },
  { href: '/admin/farms', label: 'Farms', perm: 'farms.review' },
  { href: '/admin/workers', label: 'Workers', perm: 'workers.screen' },
  { href: '/admin/dispatch', label: 'Dispatch', perm: 'dispatch.view' },
  { href: '/admin/disputes', label: 'Disputes', perm: 'disputes.view' },
  { href: '/admin/finance', label: 'Finance', perm: 'finance.view' },
  { href: '/admin/audit', label: 'Audit log', perm: 'audit.view' },
  { href: '/admin/users', label: 'Users', perm: 'users.view' },
  { href: '/admin/marketing', label: 'Marketing', perm: 'marketing.read' },
  { href: '/admin/team', label: 'Team', perm: 'team.manage' },
  { href: '/admin/ai', label: 'AI', perm: 'console.view' },
];

export function AdminNav({ me, perms }: { me?: AdminMe; perms: Set<AdminPermission> }) {
  const path = usePathname();
  const visible = SECTIONS.filter((s) => perms.has(s.perm));
  return (
    <View style={{ gap: space.sm }}>
      <Row wrap style={{ justifyContent: 'space-between' }}>
        <Text style={{ fontSize: 26, fontWeight: '800', color: colors.text }}>Admin & Compliance</Text>
        <Row wrap>
          {(me?.sub_roles ?? []).map((r) => <Badge key={r} tone="cold">{SUB_ROLE_LABEL[r] ?? r}</Badge>)}
          {me?.step_up_until ? <Badge tone="green">Verified until {new Date(me.step_up_until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</Badge> : null}
        </Row>
      </Row>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space.xs }}>
        {visible.map((s) => {
          const on = s.href === '/admin' ? path === '/admin' : path.startsWith(s.href);
          return (
            <Pressable key={s.href} onPress={() => router.navigate(s.href as never)} accessibilityRole="tab" accessibilityState={{ selected: on }}
              style={{ paddingHorizontal: space.md, paddingVertical: space.sm, borderRadius: radius.pill, backgroundColor: on ? colors.primary : colors.surface, borderWidth: 1, borderColor: on ? colors.primary : colors.border }}>
              <Text style={{ color: on ? colors.white : colors.primaryDark, fontWeight: '600' }}>{s.label}</Text>
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

// ---------------------------------------------------------------------------
// Step-up
// ---------------------------------------------------------------------------
const StepUpCtx = createContext<(() => Promise<boolean>) | null>(null);

export function StepUpProvider({ email, children }: { email?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<'password' | 'code'>('password');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [codeSent, setCodeSent] = useState(false);
  const resolver = useRef<((ok: boolean) => void) | null>(null);

  const request = useCallback(() => new Promise<boolean>((resolve) => {
    resolver.current = resolve;
    setValue(''); setError(null); setOpen(true);
  }), []);
  const close = (ok: boolean) => { setOpen(false); resolver.current?.(ok); resolver.current = null; };
  const submit = async () => {
    setBusy(true); setError(null);
    try {
      await api.post('/api/admin/step-up', mode === 'password' ? { password: value } : { code: value.trim() });
      invalidateAll();
      close(true);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const sendCode = async () => {
    if (!email) return;
    setBusy(true); setError(null);
    try { await api.post('/api/auth/request-code', { email, purpose: 'login' }); setCodeSent(true); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  return (
    <StepUpCtx.Provider value={request}>
      {children}
      <Modal visible={open} transparent animationType="fade" onRequestClose={() => close(false)}>
        <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.4)', alignItems: 'center', justifyContent: 'center', padding: space.lg }}>
          <Card style={{ backgroundColor: colors.surface, width: '100%', maxWidth: 420 }}>
            <H3>Confirm it is you</H3>
            <P small muted>Refunds, payout holds, FCRA notices, commission changes, suspensions and team changes need a fresh check. It lasts 10 minutes on this device.</P>
            <Row>
              <Chip label="Password" on={mode === 'password'} onPress={() => setMode('password')} />
              <Chip label="Email code" on={mode === 'code'} onPress={() => setMode('code')} />
            </Row>
            {mode === 'code' ? <Button small variant="secondary" title={codeSent ? 'Code sent. Send again' : 'Email me a code'} busy={busy && !value} onPress={sendCode} /> : null}
            <Field label={mode === 'password' ? 'Password' : '6-digit code'} value={value} onChangeText={setValue} secureTextEntry={mode === 'password'}
              keyboardType={mode === 'code' ? 'number-pad' : 'default'} autoCapitalize="none" onSubmitEditing={submit} />
            {error ? <Notice>{error}</Notice> : null}
            <Row style={{ justifyContent: 'flex-end' }}>
              <Button small variant="ghost" title="Cancel" onPress={() => close(false)} />
              <Button small title="Verify" busy={busy && !!value} disabled={!value} onPress={submit} />
            </Row>
          </Card>
        </View>
      </Modal>
    </StepUpCtx.Provider>
  );
}

/** Like useAction, but a "step_up_required" answer opens the step-up prompt and retries once. */
export function useAdminAction() {
  const stepUp = useContext(StepUpCtx);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const run = useCallback(async <R,>(key: string, fn: () => Promise<R>, done?: string): Promise<R | undefined> => {
    setBusy(key); setError(null); setNotice(null);
    try {
      let r: R;
      try { r = await fn(); } catch (e) {
        if (e instanceof ApiError && e.code === 'step_up_required' && stepUp && (await stepUp())) r = await fn();
        else throw e;
      }
      invalidateAll();
      if (done) setNotice(done);
      return r;
    } catch (e) { setError((e as Error).message); return undefined; } finally { setBusy(null); }
  }, [stepUp]);
  return { run, busy, error, notice, setError };
}

export function Feedback({ error, notice }: { error?: string | null; notice?: string | null }) {
  return <>{error ? <Notice>{error}</Notice> : null}{notice ? <Notice tone="green">{notice}</Notice> : null}</>;
}

// ---------------------------------------------------------------------------
// Reason codes, documents, small helpers
// ---------------------------------------------------------------------------
export const pretty = (s: string | null | undefined) => (s ?? '').replace(/_/g, ' ');

export function ReasonPicker({ group, value, onChange, label = 'Reason code' }: { group: ReasonGroup; value: string | null; onChange: (v: string) => void; label?: string }) {
  return (
    <View style={{ gap: space.xs }}>
      <P small muted>{label}</P>
      <Row wrap>{REASON_CODES[group].map((r) => <Chip key={r} label={pretty(r)} on={value === r} onPress={() => onChange(r)} />)}</Row>
    </View>
  );
}

/** Embedded viewer: images inline, PDFs in an iframe on web (or opened in the browser on a phone). */
export function DocViewer({ uploadId, mime, height = 320, label }: { uploadId: string | null; mime?: string | null; height?: number; label?: string }) {
  if (!uploadId) return <P small muted>No file uploaded</P>;
  const url = api.fileUrl(uploadId);
  const isPdf = mime === 'application/pdf';
  return (
    <View style={{ gap: space.xs }}>
      {isPdf
        ? Platform.OS === 'web'
          ? createElement('iframe', { src: url, title: label ?? 'Document', style: { width: '100%', height, border: `1px solid ${colors.border}`, borderRadius: 8, background: '#fff' } })
          : <P small muted>PDF document</P>
        : <Image source={{ uri: url }} style={{ width: '100%', height, borderRadius: 8, backgroundColor: colors.surfaceAlt }} resizeMode="contain" accessibilityLabel={label ?? 'Uploaded document'} />}
      <Button small variant="ghost" title="Open full size" onPress={() => Linking.openURL(url)} />
    </View>
  );
}

export function Stat({ label, value, tone }: { label: string; value: string | number; tone?: 'warn' | 'cold' }) {
  return (
    <Card tone={tone} style={{ minWidth: 150, flexGrow: 1 }}>
      <P small muted>{label}</P>
      <Text style={{ fontSize: 22, fontWeight: '800', color: colors.text, fontVariant: ['tabular-nums'] }}>{value}</Text>
    </Card>
  );
}

export function daysLabel(days: number | null | undefined) {
  if (days == null) return 'no expiry';
  if (days < 0) return `expired ${-days}d ago`;
  if (days === 0) return 'expires today';
  return `${days}d left`;
}
export const expiryTone = (days: number | null | undefined) => (days == null ? 'gray' : days < 0 ? 'red' : days <= 30 ? 'amber' : 'green') as 'gray' | 'red' | 'amber' | 'green';
