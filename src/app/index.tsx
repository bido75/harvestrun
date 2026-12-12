import { Redirect } from 'expo-router';
import { Platform } from 'react-native';
import { Loading } from '@/components/ui';
import { useSession } from '@/lib/session';

/** Routes a signed-in user to onboarding (if a role is unfinished) or to their first role view. */
export default function Index() {
  const { status, me } = useSession();
  if (status === 'loading') return <Loading />;
  // Signed-out web visitors see the public landing page (with the opt-in form); the apps go straight to sign-in.
  if (status === 'signed_out' || !me) return <Redirect href={Platform.OS === 'web' ? '/welcome' : '/sign-in'} />;
  // Land on the first role that is ready to use; only send people to setup when none is.
  const order = [['customer', '/customer'], ['farmer', '/farmer'], ['gig_worker', '/worker']] as const;
  // The role the user last switched to wins when it is ready.
  if (me.user.active_role === 'admin' && me.roles.includes('admin')) return <Redirect href="/admin" />;
  const preferred = order.find(([r]) => r === me.user.active_role && me.onboarding[r]?.complete);
  if (preferred) return <Redirect href={preferred[1]} />;
  const ready = order.find(([r]) => me.onboarding[r]?.complete);
  if (ready) return <Redirect href={ready[1]} />;
  const unfinished = order.find(([r]) => me.onboarding[r]);
  if (unfinished) return <Redirect href={{ pathname: '/onboarding', params: { role: unfinished[0] } }} />;
  return <Redirect href="/admin" />;
}
