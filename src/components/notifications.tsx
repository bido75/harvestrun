import { View } from 'react-native';
import { ago } from '@/lib/format';
import { useApi } from '@/lib/use-api';
import { Card, H3, P } from './ui';

export interface Note { id: string; kind: string; title: string; body: string; read_at: string | null; created_at: string }

/** Latest alerts for the signed-in user (also sent by SMS/push for urgent kinds when configured). */
export function NotificationsCard({ title = 'Alerts', limit = 5 }: { title?: string; limit?: number }) {
  const { data } = useApi<Note[]>('/api/notifications');
  return (
    <Card>
      <H3>{title}</H3>
      {(data ?? []).slice(0, limit).map((n) => (
        <View key={n.id} style={{ paddingVertical: 4 }}>
          <P small style={{ fontWeight: n.read_at ? '400' : '700' }}>{n.title}: {n.body}</P>
          <P small muted>{ago(n.created_at)}</P>
        </View>
      ))}
      {data && data.length === 0 ? <P muted small>Nothing yet.</P> : null}
    </Card>
  );
}
