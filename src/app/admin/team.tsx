import { useState } from 'react';
import { View } from 'react-native';
import { Feedback, useAdminAction } from '@/components/admin/shell';
import { Badge, Button, Card, Chip, Field, H3, Loading, P, Row } from '@/components/ui';
import { ADMIN_SUB_ROLES, ROLE_PERMISSIONS, STEP_UP_PERMISSIONS, SUB_ROLE_LABEL, type AdminSubRole } from '@/domain/admin';
import { api } from '@/lib/api';
import { useApi } from '@/lib/use-api';

export default function AdminTeam() {
  const { data } = useApi<{ id: string; email: string; full_name: string; sub_roles: AdminSubRole[] }[]>('/api/admin/team');
  const { run, busy, error, notice } = useAdminAction();
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<AdminSubRole>('support_agent');
  const set = (e: string, sub_role: AdminSubRole, grant: boolean) => run(`${e}${sub_role}${grant}`, () => api.post('/api/admin/team', { email: e, sub_role, grant }), grant ? 'Role granted' : 'Role removed');
  return (
    <View style={{ gap: 12 }}>
      <Feedback error={error} notice={notice} />
      <Card>
        <H3>Grant an admin role</H3>
        <Row wrap>{ADMIN_SUB_ROLES.map((r) => <Chip key={r} label={SUB_ROLE_LABEL[r]} on={role === r} onPress={() => setRole(r)} />)}</Row>
        <P small muted>{[...ROLE_PERMISSIONS[role]].map((p) => `${p}${STEP_UP_PERMISSIONS.has(p) ? ' (step-up)' : ''}`).join(' · ')}</P>
        <Row><Field label="Email of an existing account" value={email} onChangeText={setEmail} autoCapitalize="none" keyboardType="email-address" />
          <Button small title="Grant" disabled={!email.includes('@')} busy={busy === `${email}${role}true`} onPress={() => set(email.trim(), role, true)} /></Row>
      </Card>
      {!data ? <Loading /> : data.map((u) => (
        <Card key={u.id}>
          <Row style={{ justifyContent: 'space-between' }} wrap>
            <View><P style={{ fontWeight: '700' }}>{u.full_name}</P><P small muted>{u.email}</P></View>
            <Row wrap>{u.sub_roles.length ? u.sub_roles.map((r) => (
              <Row key={r} gap={2}><Badge tone="cold">{SUB_ROLE_LABEL[r] ?? r}</Badge><Button small variant="ghost" title="✕" busy={busy === `${u.email}${r}false`} onPress={() => set(u.email, r, false)} /></Row>
            )) : <Badge tone="gray">no sub-role</Badge>}</Row>
          </Row>
        </Card>
      ))}
    </View>
  );
}
