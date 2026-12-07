import { useState } from 'react';
import { View } from 'react-native';
import { AuditLine, type AuditRow } from '@/components/admin/audit-history';
import { Feedback, useAdminAction, useAdminMe } from '@/components/admin/shell';
import { Button, Card, Chip, Field, Loading, Notice, P, Row } from '@/components/ui';
import { api } from '@/lib/api';
import { useApi } from '@/lib/use-api';

const PREFIXES = ['', 'farm', 'worker', 'dispatch', 'finance', 'dispute', 'compliance', 'team', 'user', 'admin'];

export default function AdminAudit() {
  const [action, setAction] = useState('');
  const [target, setTarget] = useState('');
  const q = new URLSearchParams({ ...(action ? { action } : {}), ...(target.trim() ? { target_id: target.trim() } : {}) }).toString();
  const { data } = useApi<{ rows: AuditRow[]; chain: { ok: boolean; rows: number; first_bad_id: number | null } }>(`/api/admin/audit${q ? `?${q}` : ''}`, 30_000);
  const { perms } = useAdminMe();
  const { run, busy, error, notice } = useAdminAction();
  return (
    <View style={{ gap: 12 }}>
      {data ? (data.chain.ok
        ? <Notice tone="green">Hash chain intact across {data.chain.rows} entries. The log is append-only: updates and deletes are refused by the database.</Notice>
        : <Notice>Hash chain broken at entry #{data.chain.first_bad_id}. An entry was changed outside the application. Escalate to a super admin.</Notice>) : null}
      <Row wrap>{PREFIXES.map((p) => <Chip key={p || 'all'} label={p || 'all actions'} on={action === p} onPress={() => setAction(p)} />)}</Row>
      <Row wrap>
        <Field label="Target id (farm, worker, order, dispute…)" value={target} onChangeText={setTarget} autoCapitalize="none" />
        {perms.has('compliance.run_watchdog') ? <Button small variant="secondary" title="Run compliance watchdog now" busy={busy === 'wd'}
          onPress={() => run('wd', () => api.post('/api/admin/run-compliance-watchdog', {}), 'Compliance watchdog finished')} /> : null}
      </Row>
      <Feedback error={error} notice={notice} />
      <Card>
        {!data ? <Loading /> : data.rows.length === 0 ? <P muted>No entries.</P> : data.rows.map((r) => <AuditLine key={r.id} r={r} showTarget />)}
      </Card>
    </View>
  );
}
