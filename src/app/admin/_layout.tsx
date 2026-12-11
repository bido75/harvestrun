import { router, Slot } from 'expo-router';
import { AdminNav, StepUpProvider, useAdminMe } from '@/components/admin/shell';
import { Button, Card, Loading, Notice, P, Screen } from '@/components/ui';

/** /admin: Admin & Compliance console. Sections are filtered by the admin's sub-role; the API enforces the same RBAC. */
export default function AdminLayout() {
  const { me, error, perms } = useAdminMe();
  return (
    <StepUpProvider email={me?.email}>
      <Screen>
        {error ? <Notice>{error}</Notice> : !me ? <Loading /> : (
          <>
            <AdminNav me={me} perms={perms} />
            {!me.two_step_on ? (
              <Card>
                <Notice tone="amber">Admin tools need two-step sign-in. Turn it on in your profile, then come back here.</Notice>
                <P small muted>This keeps a stolen password alone from reaching the console.</P>
                <Button title="Set up two-step sign-in" onPress={() => router.navigate('/profile')} />
              </Card>
            ) : me.sub_roles.length ? <Slot /> : <Notice tone="amber">Your account has admin access but no admin role yet. Ask a super admin to assign one in Team.</Notice>}
          </>
        )}
      </Screen>
    </StepUpProvider>
  );
}
