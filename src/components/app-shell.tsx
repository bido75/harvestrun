import { router, usePathname } from 'expo-router';
import { useEffect, type ReactNode } from 'react';
import { Platform, Pressable, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { colors, radius, space } from '@/constants/theme';
import { watchWifiForDeviceModels } from '@/lib/ai/native-gemma';
import { api } from '@/lib/api';
import { useRealtimeConnected } from '@/lib/realtime';
import { useSession, type Role } from '@/lib/session';
import { AvatarPassButton } from './id-pass';
import { LegalFooter } from './marketing-consent';
import { useIsWide } from './ui';

const ROLE_TABS: { role: Role; href: string; label: string; short: string; emoji: string }[] = [
  { role: 'customer', href: '/customer', label: '1. Customer App', short: 'Shop', emoji: '🛒' },
  { role: 'farmer', href: '/farmer', label: '2. Farmer Portal', short: 'Farm', emoji: '🚜' },
  { role: 'gig_worker', href: '/worker', label: '3. Gig Worker App', short: 'Gigs', emoji: '🚚' },
  { role: 'admin', href: '/admin', label: '4. Admin Ops', short: 'Admin', emoji: '🛡️' },
];
/** Signed-out only: a signed-in visitor is sent on to the app. */
const PUBLIC = ['/sign-in'];
/** Open to everyone, signed in or not: carrier reviewers must reach these without an account. */
export const OPEN = ['/welcome', '/subscribe', '/sms-opt-in', '/unsubscribe', '/privacy', '/terms', '/sms-terms'];

/** Top bar: one tab per role the account holds (multi-role accounts switch views here), live status, alerts, profile, and the avatar that opens the Digital ID Pass. */
export function AppShell({ children }: { children: ReactNode }) {
  const path = usePathname();
  const insets = useSafeAreaInsets();
  const wide = useIsWide();
  const { status, me, cart } = useSession();
  const cartCount = Object.values(cart.lines).reduce((a, b) => a + b, 0);
  const live = useRealtimeConnected();

  useEffect(() => {
    if (OPEN.includes(path)) return;
    if (status === 'signed_out' && !PUBLIC.includes(path)) router.replace(Platform.OS === 'web' && path === '/' ? '/welcome' : '/sign-in');
    if (status === 'signed_in' && PUBLIC.includes(path)) router.replace('/');
  }, [status, path]);

  // Farmers and workers get the on-device Gemma models fetched automatically on Wi-Fi.
  const fieldUser = status === 'signed_in' && !!me?.roles.some((r) => r === 'farmer' || r === 'gig_worker');
  useEffect(() => {
    if (!fieldUser) return;
    return watchWifiForDeviceModels(() => api.get<{ models: { name: string; url: string }[] }>('/api/v1/ai/device-models'));
  }, [fieldUser]);

  const tabs = ROLE_TABS.filter((t) => me?.roles.includes(t.role));
  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <View style={{ backgroundColor: colors.primaryDark, paddingTop: insets.top }}>
        <View style={{ flexDirection: wide ? 'row' : 'column', alignItems: wide ? 'center' : 'stretch', gap: space.sm, paddingHorizontal: space.lg, paddingVertical: space.sm }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flex: wide ? 1 : undefined }}>
            <Pressable onPress={() => router.navigate('/')} accessibilityRole="link">
              <Text style={{ color: colors.white, fontSize: 20, fontWeight: '800' }}>🌱 HarvestRun</Text>
              <Text style={{ color: '#A7C4B5', fontSize: 11, fontWeight: '600' }}>Farm-to-Table & Gig Labor</Text>
            </Pressable>
            {me ? (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: space.md }}>
                {path.startsWith('/customer') && cartCount ? (
                  <Pressable onPress={() => router.navigate('/customer/checkout')} accessibilityRole="link" accessibilityLabel={`Cart, ${cartCount} items`}
                    style={{ backgroundColor: 'rgba(255,255,255,0.14)', borderRadius: radius.pill, paddingHorizontal: 10, paddingVertical: 3 }}>
                    <Text style={{ color: colors.white, fontSize: 12, fontWeight: '800' }}>🧺 {cartCount}</Text>
                  </Pressable>
                ) : null}
                <Text accessibilityLabel={live ? 'Live updates on' : 'Live updates reconnecting'} style={{ color: live ? '#9FE3B0' : '#F5C99B', fontSize: 12, fontWeight: '700' }}>
                  {live ? '● Live' : '○ Reconnecting'}
                </Text>
                <Pressable onPress={() => router.navigate('/notifications')} accessibilityRole="button" accessibilityLabel={`${me.unread_notifications} unread alerts`}>
                  <Text style={{ color: colors.white, fontSize: 14, fontWeight: '700' }}>🔔{me.unread_notifications ? ` ${me.unread_notifications}` : ''}</Text>
                </Pressable>
                <Pressable onPress={() => router.navigate('/profile')} accessibilityRole="link" accessibilityLabel="Profile and settings" hitSlop={6}>
                  <Text style={{ color: '#CFE3D2', fontSize: 16 }}>⚙️</Text>
                </Pressable>
                <AvatarPassButton />
              </View>
            ) : null}
          </View>
          {tabs.length > 1 ? (
            <View style={{ flexDirection: 'row', backgroundColor: 'rgba(255,255,255,0.12)', borderRadius: radius.md, padding: 3, gap: 3, width: wide ? 150 * tabs.length : undefined }}>
              {tabs.map((r) => {
                const on = path.startsWith(r.href);
                return (
                  <Pressable key={r.href} accessibilityRole="tab" accessibilityState={{ selected: on }}
                    onPress={() => { router.navigate(r.href as never); api.post('/api/me', { active_role: r.role }).catch(() => {}); }}
                    style={{ flex: 1, paddingVertical: 8, paddingHorizontal: 6, borderRadius: radius.sm, backgroundColor: on ? colors.white : 'transparent', alignItems: 'center' }}>
                    <Text numberOfLines={1} style={{ fontWeight: '700', fontSize: wide ? 14 : 13, color: on ? colors.primaryDark : colors.white }}>
                      {r.emoji} {wide ? r.label : r.short}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
        </View>
      </View>
      <View style={{ flex: 1 }}>{children}</View>
      {Platform.OS === 'web' ? <LegalFooter /> : null}
    </View>
  );
}
