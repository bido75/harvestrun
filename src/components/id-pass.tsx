// Avatar-activated Digital ID Pass: the ringed avatar in the top bar, the full-screen wallet-style pass it
// opens, and the scanner that checks someone else's pass with the server.
// Anti-spoofing on screen: a ticking clock, a moving shimmer border and a QR that is replaced every 30 s
// (each code is only accepted for 60 s). The QR holds a signed token, never personal data.
import { Image } from 'expo-image';
import { router, usePathname } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Animated, Easing, Modal, Pressable, ScrollView, Text, View } from 'react-native';
import QRCode from 'react-native-qrcode-svg';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { colors, radius, space } from '@/constants/theme';
import { RING_COLORS, type PassRole, type Ring } from '@/domain/id-pass';
import { api } from '@/lib/api';
import { currentFix } from '@/lib/device';
import { useNow } from '@/lib/hooks';
import { useSession } from '@/lib/session';
import { QrScanner } from './qr-scanner';
import { Badge, Button, Notice, P, Row, Segmented } from './ui';

interface PassView {
  role: PassRole; title: string; subtitle: string; id_label: string; badge_id: string; name: string; avatar_upload_id: string | null;
  ring: Ring; unlocked: boolean; missing: string[]; status_label: string; badges: string[]; details: Record<string, unknown>;
}
interface PassResponse { pass: PassView | null; qr: { token: string; expires_at: string; refresh_in_s: number } | null; server_time: string; roles: PassRole[] }
interface VerifyResponse {
  result: 'valid' | 'expired' | 'invalid' | 'inactive'; message: string; checked_at: string;
  subject: null | { role: PassRole; title: string; badge_id: string; display_name: string; avatar_upload_id?: string | null; status_label: string;
    badges?: string[]; details?: Record<string, unknown>; relationship?: string | null };
}

const ROLE_SHORT: Record<PassRole, string> = { customer: 'Member', farmer: 'Farm', gig_worker: 'Partner' };
const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0]?.toUpperCase()).join('');

/** Round portrait with a status ring. Falls back to initials. */
export function Avatar({ uploadId, name, size = 34, ring }: { uploadId: string | null | undefined; name: string; size?: number; ring?: Ring | null }) {
  const border = ring ? RING_COLORS[ring] : 'rgba(255,255,255,0.5)';
  const inner = size - 6;
  return (
    <View style={{ width: size, height: size, borderRadius: size / 2, borderWidth: 3, borderColor: border, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.primarySoft }}>
      {uploadId ? (
        <Image source={{ uri: api.fileUrl(uploadId) }} style={{ width: inner, height: inner, borderRadius: inner / 2 }} contentFit="cover" accessibilityIgnoresInvertColors />
      ) : (
        <Text style={{ color: colors.primaryDark, fontWeight: '800', fontSize: inner * 0.38 }}>{initials(name)}</Text>
      )}
    </View>
  );
}

/** The top-bar avatar. Tapping it opens the Digital ID Pass for the role the app is in. */
export function AvatarPassButton() {
  const { me } = useSession();
  const path = usePathname();
  const [open, setOpen] = useState(false);
  if (!me) return null;
  // Open the pass for the view the person is in (Gigs tab → partner pass), else their active role.
  const fromPath: PassRole | null = path.startsWith('/worker') ? 'gig_worker' : path.startsWith('/farmer') ? 'farmer' : path.startsWith('/customer') ? 'customer' : null;
  const held = me.id_pass?.roles ?? [];
  const initialRole = fromPath && held.includes(fromPath) ? fromPath : me.id_pass?.role ?? null;
  const ring = me.id_pass?.ring ?? null;
  const ringWord = ring === 'active' ? 'verified' : ring === 'suspended' ? 'suspended or expired' : ring === 'pending' ? 'verification pending' : 'no pass';
  return (
    <>
      <Pressable onPress={() => (me.id_pass?.role ? setOpen(true) : router.navigate('/profile'))} accessibilityRole="button"
        accessibilityLabel={`Your Digital ID Pass, ${ringWord}`} hitSlop={6}>
        <Avatar uploadId={me.id_pass?.avatar_upload_id} name={me.user.full_name} ring={ring} />
      </Pressable>
      {open && initialRole ? <IdPassModal initialRole={initialRole} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

/** Animated border: a slow colour sweep plus a moving sheen band. A still screenshot can't reproduce it. */
function Shimmer({ children, active }: { children: React.ReactNode; active: boolean }) {
  const [t] = useState(() => new Animated.Value(0));
  useEffect(() => {
    const loop = Animated.loop(Animated.timing(t, { toValue: 1, duration: 2600, easing: Easing.linear, useNativeDriver: false }));
    loop.start();
    return () => loop.stop();
  }, [t]);
  const borderColor = useMemo(() => (active
    ? t.interpolate({ inputRange: [0, 0.33, 0.66, 1], outputRange: ['#166534', '#C9A227', '#2C6E9B', '#166534'] })
    : t.interpolate({ inputRange: [0, 0.5, 1], outputRange: ['#D97706', '#F5C99B', '#D97706'] })), [t, active]);
  const sheen = useMemo(() => t.interpolate({ inputRange: [0, 1], outputRange: ['-60%', '160%'] }), [t]);
  return (
    <Animated.View style={{ borderWidth: 4, borderColor, borderRadius: radius.lg + 4, overflow: 'hidden', backgroundColor: colors.surface }}>
      <Animated.View pointerEvents="none" style={{ position: 'absolute', top: 0, bottom: 0, width: '35%', left: sheen, backgroundColor: 'rgba(255,255,255,0.22)', transform: [{ skewX: '-20deg' }] }} />
      {children}
    </Animated.View>
  );
}

function useLiveClock() {
  const now = useNow(1000);
  const d = new Date(now);
  return { now, label: d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' }), date: d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }) };
}

/** Full-screen pass. Multi-role accounts switch passes with the tabs at the top. */
export function IdPassModal({ onClose, initialRole }: { onClose: () => void; initialRole?: PassRole }) {
  const { me } = useSession();
  const insets = useSafeAreaInsets();
  const [role, setRole] = useState<PassRole>(initialRole ?? me?.id_pass?.role ?? 'customer');
  const [data, setData] = useState<PassResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<'pass' | 'scan'>('pass');
  const [skewMs, setSkewMs] = useState(0);
  const clock = useLiveClock();

  const load = useCallback(async () => {
    try {
      const r = await api.get<PassResponse>(`/api/v1/id-pass?role=${role}`);
      setSkewMs(new Date(r.server_time).getTime() - Date.now());
      setData(r); setError(null);
    } catch (e) { setError((e as Error).message); }
  }, [role]);

  // Fetch a fresh code every 30 s while the pass is open (each one is valid for 60 s).
  useEffect(() => {
    if (mode !== 'pass') return;
    const first = setTimeout(load, 0);
    const t = setInterval(load, 30_000);
    return () => { clearTimeout(first); clearInterval(t); };
  }, [load, mode]);

  const p = data?.pass;
  const expiresIn = data?.qr ? Math.max(0, Math.round((new Date(data.qr.expires_at).getTime() - (clock.now + skewMs)) / 1000)) : 0;
  const refreshIn = data?.qr ? Math.max(0, expiresIn - 30) : 0;
  const stale = !!data?.qr && expiresIn === 0;
  const roles = me?.id_pass?.roles ?? [];

  return (
    <Modal visible animationType="slide" onRequestClose={onClose} presentationStyle="fullScreen">
      <View style={{ flex: 1, backgroundColor: '#0F1F19', paddingTop: insets.top }}>
        <Row style={{ justifyContent: 'space-between', paddingHorizontal: space.lg, paddingVertical: space.sm }}>
          <Text style={{ color: colors.white, fontWeight: '800', fontSize: 16 }}>🌱 HarvestRun Digital ID</Text>
          <Pressable onPress={onClose} accessibilityRole="button" accessibilityLabel="Close pass" hitSlop={12}>
            <Text style={{ color: colors.white, fontSize: 22 }}>✕</Text>
          </Pressable>
        </Row>
        <ScrollView contentContainerStyle={{ padding: space.lg, paddingBottom: insets.bottom + space.xxl, gap: space.md, alignItems: 'center' }}>
          <View style={{ width: '100%', maxWidth: 440, gap: space.md }}>
            {roles.length > 1 && mode === 'pass' ? (
              <Segmented options={roles.map((r) => ({ value: r, label: ROLE_SHORT[r] }))} value={role} onChange={(r) => { setRole(r); setData(null); }} />
            ) : null}
            {mode === 'scan' ? <ScanPanel onBack={() => setMode('pass')} /> : (
              <>
                {error ? <Notice>{error}</Notice> : null}
                {!p ? <Text style={{ color: colors.white, textAlign: 'center', padding: space.xl }}>Loading your pass…</Text> : (
                  <Shimmer active={p.unlocked}>
                    <View style={{ padding: space.lg, gap: space.md }}>
                      <View style={{ gap: 2 }}>
                        <Text style={{ fontSize: 19, fontWeight: '900', color: colors.primaryDark }}>{p.title}</Text>
                        <Text style={{ fontSize: 12, fontWeight: '600', color: colors.textMuted }}>{p.subtitle}</Text>
                      </View>
                      <Row gap={space.md} style={{ alignItems: 'flex-start' }}>
                        <Avatar uploadId={p.avatar_upload_id} name={p.name} size={92} ring={p.ring} />
                        <View style={{ flex: 1, gap: 4 }}>
                          <Text style={{ fontSize: 20, fontWeight: '800', color: colors.text }}>{p.name}</Text>
                          <Text style={{ fontSize: 13, color: colors.textMuted }}>{p.id_label}</Text>
                          <Text style={{ fontSize: 18, fontWeight: '900', letterSpacing: 1, color: colors.text, fontVariant: ['tabular-nums'] }}>#{p.badge_id}</Text>
                          <View style={{ alignSelf: 'flex-start', backgroundColor: RING_COLORS[p.ring], borderRadius: radius.pill, paddingHorizontal: 10, paddingVertical: 3 }}>
                            <Text style={{ color: colors.white, fontWeight: '800', fontSize: 12 }}>{p.status_label}</Text>
                          </View>
                        </View>
                      </Row>
                      {p.badges.length ? <Row wrap>{p.badges.map((b) => <Badge key={b} tone={b.includes('Cold') ? 'cold' : 'green'}>{b}</Badge>)}</Row> : null}
                      <PassDetails pass={p} />
                      <View style={{ alignItems: 'center', gap: 6, paddingTop: space.sm }}>
                        <Text accessibilityLiveRegion="polite" style={{ fontSize: 30, fontWeight: '900', color: colors.text, fontVariant: ['tabular-nums'] }}>{clock.label}</Text>
                        <Text style={{ fontSize: 12, color: colors.textMuted }}>{clock.date} · live clock</Text>
                      </View>
                      {p.unlocked && data?.qr && !stale ? (
                        <View style={{ alignItems: 'center', gap: 8, padding: space.md, backgroundColor: colors.white, borderRadius: radius.md, borderWidth: 1, borderColor: colors.border }}>
                          <QRCode value={data.qr.token} size={210} ecl="M" />
                          <View style={{ width: 210, height: 6, backgroundColor: colors.border, borderRadius: 3, overflow: 'hidden' }}>
                            <View style={{ width: `${Math.min(100, (expiresIn / 60) * 100)}%`, height: 6, backgroundColor: expiresIn > 30 ? colors.verified : colors.accent }} />
                          </View>
                          <P small muted>{refreshIn > 0 ? `New code in ${refreshIn}s` : `Refreshing… this code expires in ${expiresIn}s`}</P>
                          <P small muted style={{ textAlign: 'center' }}>Show this to the farm, courier or customer. They scan it in HarvestRun to confirm it’s you.</P>
                        </View>
                      ) : p.unlocked ? (
                        <Button title="Show a fresh code" onPress={load} />
                      ) : (
                        <LockedNotice pass={p} onClose={onClose} />
                      )}
                    </View>
                  </Shimmer>
                )}
                <Row wrap style={{ justifyContent: 'center' }}>
                  <Button small variant="secondary" title="📷 Scan someone’s pass" onPress={() => setMode('scan')} />
                  <Button small variant="secondary" title="Profile & settings" onPress={() => { onClose(); router.navigate('/profile'); }} />
                </Row>
              </>
            )}
          </View>
        </ScrollView>
      </View>
    </Modal>
  );
}

function PassDetails({ pass: p }: { pass: PassView }) {
  const d = p.details as Record<string, string | number | null | undefined> & { ownership?: { ear_tag: string; species: string; breed: string; farm_name: string; order_number: number; fulfillment: string }[] };
  const rows: [string, string][] = [];
  if (p.role === 'gig_worker') {
    if (d.vehicle) rows.push(['Vehicle', String(d.vehicle)]);
    if (d.rating != null) rows.push(['Rating', `★ ${Number(d.rating).toFixed(2)} (${d.rating_count})`]);
    if (d.checkr_cleared_on) rows.push(['Checkr cleared', String(d.checkr_cleared_on)]);
  } else if (p.role === 'farmer') {
    if (d.owner) rows.push(['Owner', String(d.owner)]);
    if (d.farm_address) rows.push(['Farm address', String(d.farm_address)]);
    if (d.operating_hours) rows.push(['Hours', String(d.operating_hours)]);
  } else {
    if (d.delivery_zone) rows.push(['Delivery zone', String(d.delivery_zone)]);
    if (d.active_orders) rows.push(['Open orders', String(d.active_orders)]);
  }
  return (
    <View style={{ gap: 4 }}>
      {rows.map(([k, v]) => (
        <Row key={k} style={{ justifyContent: 'space-between' }}><P small muted>{k}</P><P small style={{ fontWeight: '700', flexShrink: 1, textAlign: 'right' }}>{v}</P></Row>
      ))}
      {d.ownership?.length ? (
        <View style={{ gap: 4, marginTop: 4, padding: space.sm, borderRadius: radius.sm, backgroundColor: colors.accentSoft }}>
          <Text style={{ fontWeight: '800', color: '#7A4A12', fontSize: 13 }}>Live animal ownership (bill of sale)</Text>
          {d.ownership.map((a) => (
            <P key={a.ear_tag} small>Tag #{a.ear_tag} · {a.breed} {a.species} · {a.farm_name} · ORD-{a.order_number} · Pre-slaughter owner</P>
          ))}
        </View>
      ) : null}
    </View>
  );
}

function LockedNotice({ pass: p, onClose }: { pass: PassView; onClose: () => void }) {
  const red = p.ring === 'suspended';
  return (
    <View style={{ gap: space.sm, padding: space.md, borderRadius: radius.md, backgroundColor: red ? colors.dangerSoft : colors.warningSoft }}>
      <Text style={{ fontWeight: '800', color: red ? colors.danger : colors.warning }}>{red ? '⛔ Compliance alert: pass not valid' : '🔒 Verification in progress'}</Text>
      <P small>No verification code is shown until these are done:</P>
      {p.missing.map((m) => <P key={m} small>• {m}</P>)}
      <Button small title={red ? 'Fix in onboarding' : 'Finish verification'} onPress={() => { onClose(); router.navigate('/onboarding'); }} />
    </View>
  );
}

/** Scan another member's pass and show the server's answer. */
function ScanPanel({ onBack }: { onBack: () => void }) {
  const [result, setResult] = useState<VerifyResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const check = async (token: string) => {
    setBusy(true); setError(null);
    try {
      const fix = await currentFix().catch(() => null);
      setResult(await api.post<VerifyResponse>('/api/v1/verify-id', { token, location: fix ? { lat: fix.lat, lng: fix.lng } : undefined }));
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <View style={{ gap: space.md, backgroundColor: colors.surface, borderRadius: radius.lg, padding: space.lg }}>
      <Text style={{ fontSize: 18, fontWeight: '800', color: colors.text }}>Verify a HarvestRun pass</Text>
      {result ? <VerifyResultCard r={result} /> : (
        <>
          <P small muted>Point the camera at the QR on their pass. The check happens on HarvestRun’s server, so a screenshot or an old code fails.</P>
          {busy ? <P>Checking…</P> : <QrScanner onCode={check} scanLabel="📷 Scan their pass" manualLabel="…or paste the code" />}
        </>
      )}
      {error ? <Notice>{error}</Notice> : null}
      <Row wrap>
        {result ? <Button small title="Scan another" onPress={() => setResult(null)} /> : null}
        <Button small variant="ghost" title="Back to my pass" onPress={onBack} />
      </Row>
    </View>
  );
}

export function VerifyResultCard({ r }: { r: VerifyResponse }) {
  const ok = r.result === 'valid';
  const s = r.subject;
  const d = (s?.details ?? {}) as Record<string, string | number | null>;
  return (
    <View style={{ gap: space.sm, borderRadius: radius.md, padding: space.md, backgroundColor: ok ? colors.primarySoft : colors.dangerSoft, borderWidth: 2, borderColor: ok ? colors.verified : colors.danger }}>
      <Text style={{ fontSize: 18, fontWeight: '900', color: ok ? colors.verified : colors.danger }}>{ok ? '✅ Verified Active Credential' : r.result === 'expired' ? '⌛ Code expired' : '⛔ Not verified'}</Text>
      {!ok ? <P small>{r.message}</P> : null}
      {s ? (
        <Row gap={space.md} style={{ alignItems: 'flex-start' }}>
          {ok ? <Avatar uploadId={s.avatar_upload_id} name={s.display_name} size={72} ring={ok ? 'active' : 'suspended'} /> : null}
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={{ fontWeight: '800', fontSize: 17, color: colors.text }}>{s.display_name}</Text>
            <P small muted>{s.title}</P>
            <P small style={{ fontWeight: '800' }}>#{s.badge_id} · {s.status_label}</P>
            {d.vehicle ? <P small>Vehicle: {d.vehicle}</P> : null}
            {d.farm_address ? <P small>{d.farm_address}</P> : null}
          </View>
        </Row>
      ) : null}
      {ok && s?.badges?.length ? <Row wrap>{s.badges.map((b) => <Badge key={b}>{b}</Badge>)}</Row> : null}
      {ok && s?.relationship ? <Notice tone="green">{s.relationship}</Notice> : null}
      {ok && !s?.relationship ? <P small muted>No order or shift links you to this person right now. Check why they’re here.</P> : null}
      <P small muted>Checked {new Date(r.checked_at).toLocaleTimeString()}</P>
    </View>
  );
}
