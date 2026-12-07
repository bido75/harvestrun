import { Slot } from 'expo-router';
import { AdminNav, StepUpProvider, useAdminMe } from '@/components/admin/shell';
import { Loading, Notice, Screen } from '@/components/ui';

/** /admin: Admin & Compliance console. Sections are filtered by the admin's sub-role; the API enforces the same RBAC. */
export default function AdminLayout() {
  const { me, error, perms } = useAdminMe();
  return (
    <StepUpProvider email={me?.email}>
      <Screen>
        {error ? <Notice>{error}</Notice> : !me ? <Loading /> : (
          <>
            <AdminNav me={me} perms={perms} />
            {me.sub_roles.length ? <Slot /> : <Notice tone="amber">Your account has admin access but no admin role yet. Ask a super admin to assign one in Team.</Notice>}
          </>
        )}
      </Screen>
    </StepUpProvider>
  );
}
