import { View } from 'react-native';
import { Card, H3, P } from '@/components/ui';
import { ago } from '@/lib/format';
import { pretty } from './shell';

export type AuditRow = { id: number; admin_name: string; actor_sub_role: string | null; action_type: string; target_type: string; target_id: string; reason_code: string | null;
  note: string | null; previous_state: unknown; new_state: unknown; ip_address: string | null; created_at: string; row_hash: string };

const short = (v: unknown) => (v == null ? '–' : JSON.stringify(v).slice(0, 160));

export function AuditLine({ r, showTarget }: { r: AuditRow; showTarget?: boolean }) {
  return (
    <View style={{ gap: 2, paddingVertical: 6 }}>
      <P small><P small style={{ fontWeight: '700' }}>{pretty(r.action_type)}</P> · {r.admin_name}{r.actor_sub_role ? ` (${pretty(r.actor_sub_role)})` : ''} · {ago(r.created_at)}</P>
      {showTarget ? <P small muted>{r.target_type} {r.target_id}</P> : null}
      {r.reason_code || r.note ? <P small muted>{[r.reason_code && pretty(r.reason_code), r.note].filter(Boolean).join(' · ')}</P> : null}
      <P small muted>{short(r.previous_state)} → {short(r.new_state)}</P>
    </View>
  );
}

export function AuditHistory({ rows, title = 'Audit trail' }: { rows: AuditRow[]; title?: string }) {
  if (!rows?.length) return null;
  return (
    <Card>
      <H3>{title}</H3>
      {rows.map((r) => <AuditLine key={r.id} r={r} />)}
    </Card>
  );
}
