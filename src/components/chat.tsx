// Masked chat for an order or shift: first names and roles only, photos allowed, optional bridged call.
import { useState } from 'react';
import { Image, View } from 'react-native';
import { api } from '@/lib/api';
import { takePhoto } from '@/lib/device';
import { ago } from '@/lib/format';
import { useAction } from '@/lib/hooks';
import { useApi } from '@/lib/use-api';
import { Badge, Button, Card, Field, H3, Notice, P, Row } from './ui';

type Role = 'customer' | 'farm' | 'driver' | 'worker';
type Thread = {
  id: string; status: 'open' | 'closed'; label: string; my_role: Role | 'admin'; can_call: Role[];
  messages: { id: string; first_name: string; sender_role: Role | 'admin'; body: string | null; upload_id: string | null; created_at: string; mine: boolean }[];
};
const ROLE: Record<string, string> = { customer: 'Customer', farm: 'Farm', driver: 'Driver', worker: 'Worker', admin: 'Support' };

/** Collapsed by default; opening it creates the thread on the server if needed. */
export function ChatPanel({ orderId, shiftId, title = 'Message' }: { orderId?: string; shiftId?: string; title?: string }) {
  const [open, setOpen] = useState(false);
  if (!open) return <Button small variant="secondary" title={`💬 ${title}`} onPress={() => setOpen(true)} />;
  return <ChatBody query={orderId ? `order_id=${orderId}` : `shift_id=${shiftId}`} onClose={() => setOpen(false)} />;
}

function ChatBody({ query, onClose }: { query: string; onClose: () => void }) {
  const { data: t, error, refresh } = useApi<Thread>(`/api/v1/threads?${query}`, 8000);
  const { run, busy, error: actError } = useAction();
  const [text, setText] = useState('');
  const [info, setInfo] = useState<string | null>(null);
  if (!t) return <Card>{error ? <Notice>{error}</Notice> : <P small muted>Opening chat…</P>}<Button small variant="ghost" title="Close" onPress={onClose} /></Card>;
  const send = (body: { body?: string; upload_id?: string }) => run('send', async () => {
    await api.post(`/api/v1/threads/${t.id}/messages`, body);
    setText('');
    await refresh();
  });
  const photo = async () => {
    const uri = await takePhoto();
    if (!uri) return;
    const id = await run('photo', () => api.upload('chat_image', uri));
    if (id) await send({ upload_id: id });
  };
  return (
    <Card tone="alt">
      <Row style={{ justifyContent: 'space-between' }}>
        <H3>💬 {t.label}</H3>
        <Row gap={6}>{t.status === 'closed' ? <Badge tone="gray">Closed</Badge> : <Badge tone="cold">Numbers hidden</Badge>}<Button small variant="ghost" title="Close" onPress={onClose} /></Row>
      </Row>
      {t.messages.length === 0 ? <P small muted>No messages yet. Phone numbers stay private on both sides.</P> : null}
      <View style={{ gap: 6 }}>
        {t.messages.map((m) => (
          <View key={m.id} style={{ alignSelf: m.mine ? 'flex-end' : 'flex-start', maxWidth: '85%', backgroundColor: m.mine ? '#E3F1E6' : '#FFFFFF', borderRadius: 10, padding: 8 }}>
            <P small muted>{m.mine ? 'You' : `${m.first_name || ROLE[m.sender_role]} (${ROLE[m.sender_role]})`} · {ago(m.created_at)}</P>
            {m.body ? <P>{m.body}</P> : null}
            {m.upload_id ? <Image source={{ uri: api.fileUrl(m.upload_id) }} style={{ width: 180, height: 135, borderRadius: 8 }} /> : null}
          </View>
        ))}
      </View>
      {actError ? <Notice>{actError}</Notice> : null}
      {info ? <Notice tone="green">{info}</Notice> : null}
      {t.status === 'open' ? (
        <>
          <Field label="Message" value={text} onChangeText={setText} maxLength={2000} multiline />
          <Row wrap>
            <Button small title="Send" busy={busy === 'send'} disabled={!text.trim()} onPress={() => send({ body: text.trim() })} />
            <Button small variant="secondary" title="📷 Photo" busy={busy === 'photo'} onPress={photo} />
            {t.can_call.map((r) => (
              <Button key={r} small variant="ghost" title={`📞 Call ${ROLE[r].toLowerCase()}`} busy={busy === `call${r}`}
                onPress={() => run(`call${r}`, async () => { const res = await api.post<{ message: string }>(`/api/v1/threads/${t.id}/call`, { to: r }); setInfo(res.message); })} />
            ))}
          </Row>
        </>
      ) : <P small muted>This conversation closed 2 hours after the job finished.</P>}
    </Card>
  );
}
