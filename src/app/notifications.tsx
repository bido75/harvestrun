import { useEffect } from 'react';
import { View } from 'react-native';
import type { Note } from '@/components/notifications';
import { Card, Empty, H1, Loading, P, Screen } from '@/components/ui';
import { api } from '@/lib/api';
import { ago } from '@/lib/format';
import { useSession } from '@/lib/session';
import { useApi } from '@/lib/use-api';

export default function Notifications() {
  const { data } = useApi<Note[]>('/api/notifications');
  const { reloadMe } = useSession();
  useEffect(() => { api.post('/api/notifications', {}).then(reloadMe).catch(() => {}); }, [reloadMe]);
  return (
    <Screen>
      <H1>Alerts</H1>
      {!data ? <Loading /> : data.length === 0 ? <Empty>No alerts yet.</Empty> : (
        <View style={{ gap: 8 }}>
          {data.map((n) => (
            <Card key={n.id}>
              <P style={{ fontWeight: '700' }}>{n.title}</P>
              <P>{n.body}</P>
              <P small muted>{ago(n.created_at)}</P>
            </Card>
          ))}
        </View>
      )}
    </Screen>
  );
}
