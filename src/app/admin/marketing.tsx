import { useState } from 'react';
import { Linking, Text, View } from 'react-native';
import { Feedback, pretty, useAdminAction, useAdminMe } from '@/components/admin/shell';
import { Badge, Button, Card, Chip, Field, Grid, H3, Loading, Notice, P, Row, Sheet } from '@/components/ui';
import { colors } from '@/constants/theme';
import { api } from '@/lib/api';
import { useApi } from '@/lib/use-api';

type Status = 'opted_in' | 'opted_out' | 'never';
type Overview = {
  missing_config: string[];
  counts: { contacts: number; sms_marketing: number; email_marketing: number; sms_transactional: number; waitlist: number; customers: number };
  last_30_days: { channel: string; action: string; n: number }[];
  by_source: { source: string; n: number }[];
  sends_30_days: { channel: string; status: string; n: number }[];
  sms_number: string | null; advanced_opt_out: boolean;
  webhooks: { twilio_sms: string; resend: string };
  keyword_replies: { stop: string; start: string; help: string; join: string };
};
type Contact = {
  id: string; first_name: string | null; last_name: string | null; email: string | null; phone_e164: string | null; zip: string | null; in_service_area: boolean | null;
  interested_as: string[]; interests: string[]; source: string; lead_score: number; lead_status: string; sms_transactional: Status; sms_marketing: Status; email_marketing: Status; created_at: string;
};
type History = { contact: Contact; chain_ok: boolean; events: { id: number; channel: string; action: string; method: string; consent_version: string; consent_text: string; page_url: string | null; ip: string | null; user_agent: string | null; created_at: string; reason: string | null }[] };

const STATUS_TONE: Record<Status, 'green' | 'red' | 'gray'> = { opted_in: 'green', opted_out: 'red', never: 'gray' };
const CHANNEL_LABEL = { sms_transactional: 'Order texts', sms_marketing: 'Offer texts', email_marketing: 'Offer emails' } as const;

/** /admin/marketing: consent counts, qualified leads, per-person consent proof, CSV export of who can be messaged. */
export default function AdminMarketing() {
  const { perms } = useAdminMe();
  const { data: ov } = useApi<Overview>('/api/admin/marketing', 60_000);
  const [channel, setChannel] = useState<'sms_marketing' | 'email_marketing' | ''>('');
  const [area, setArea] = useState<'' | 'yes' | 'no' | 'unknown'>('');
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const query = new URLSearchParams({ ...(channel ? { channel, status: 'opted_in' } : {}), ...(area ? { in_service_area: area } : {}), ...(q.trim() ? { q: q.trim() } : {}) }).toString();
  const { data: list } = useApi<{ total: number; rows: Contact[] }>(`/api/admin/marketing-contacts${query ? `?${query}` : ''}`, 60_000);
  const { run, busy, error, notice } = useAdminAction();
  const exportCsv = (ch: 'sms_marketing' | 'email_marketing') => run(`export-${ch}`, async () => {
    await api.post('/api/admin/marketing-export-check', {}); // asks for step-up first if needed
    await Linking.openURL(api.authedUrl(`/api/admin/marketing-export?channel=${ch}${area ? `&in_service_area=${area}` : ''}`));
  });
  return (
    <View style={{ gap: 12 }}>
      {ov?.missing_config.length ? (
        <Notice tone="amber">{`Fill these in before submitting toll-free verification: ${ov.missing_config.join(', ')}. They show as [not set] on the public SMS pages until then.`}</Notice>
      ) : null}
      {!ov ? <Loading /> : (
        <Grid min={170}>
          {([['People', ov.counts.contacts], ['Offer texts', ov.counts.sms_marketing], ['Offer emails', ov.counts.email_marketing], ['Order texts', ov.counts.sms_transactional],
            ['Waitlist (outside area)', ov.counts.waitlist], ['Became customers', ov.counts.customers]] as [string, number][]).map(([l, n]) => (
            <Card key={l}><P small muted>{l}</P><Text style={{ fontSize: 26, fontWeight: '800', color: colors.primaryDark }}>{n}</Text></Card>
          ))}
        </Grid>
      )}
      {ov ? (
        <Card>
          <H3>Last 30 days</H3>
          <Row wrap>{ov.last_30_days.length ? ov.last_30_days.map((r) => <Badge key={`${r.channel}${r.action}`} tone={r.action === 'opt_in' ? 'green' : 'red'}>{`${CHANNEL_LABEL[r.channel as keyof typeof CHANNEL_LABEL] ?? r.channel} ${pretty(r.action)}: ${r.n}`}</Badge>) : <P small muted>No changes yet.</P>}</Row>
          <Row wrap>{ov.by_source.map((s) => <Badge key={s.source} tone="gray">{`${pretty(s.source)}: ${s.n}`}</Badge>)}</Row>
          <Row wrap>{ov.sends_30_days.map((s) => <Badge key={`${s.channel}${s.status}`} tone={s.status === 'sent' ? 'green' : s.status === 'failed' ? 'red' : 'gray'}>{`${s.channel} ${s.status}: ${s.n}`}</Badge>)}</Row>
          <P small muted>{`Twilio number ${ov.sms_number ?? 'not set'} · inbound webhook ${ov.webhooks.twilio_sms} · Resend webhook ${ov.webhooks.resend}`}</P>
          <P small muted>{ov.advanced_opt_out ? 'Twilio Advanced Opt-Out sends the STOP/START/HELP replies. Paste these texts into Twilio Console › Messaging Service › Opt-Out Management:' : 'The app sends these STOP/START/HELP replies itself:'}</P>
          {(['stop', 'start', 'help'] as const).map((k) => <P key={k} small>{`${k.toUpperCase()}: ${ov.keyword_replies[k]}`}</P>)}
        </Card>
      ) : null}
      <Card>
        <Row wrap style={{ justifyContent: 'space-between' }}>
          <H3>{`Leads${list ? ` (${list.total})` : ''}`}</H3>
          {perms.has('marketing.export') ? (
            <Row wrap>
              <Button small variant="secondary" title="⬇ Offer-text list (CSV)" busy={busy === 'export-sms_marketing'} onPress={() => exportCsv('sms_marketing')} />
              <Button small variant="secondary" title="⬇ Offer-email list (CSV)" busy={busy === 'export-email_marketing'} onPress={() => exportCsv('email_marketing')} />
            </Row>
          ) : null}
        </Row>
        <P small muted>Exports include only people opted in on that channel right now and not on the do-not-contact list. Every export is written to the audit log.</P>
        <Row wrap>
          <Chip label="Everyone" on={!channel} onPress={() => setChannel('')} />
          <Chip label="Offer texts on" on={channel === 'sms_marketing'} onPress={() => setChannel('sms_marketing')} />
          <Chip label="Offer emails on" on={channel === 'email_marketing'} onPress={() => setChannel('email_marketing')} />
          <Chip label="In delivery area" on={area === 'yes'} onPress={() => setArea(area === 'yes' ? '' : 'yes')} />
          <Chip label="Waitlist" on={area === 'no'} onPress={() => setArea(area === 'no' ? '' : 'no')} />
        </Row>
        <Field label="Search name, email or phone" value={q} onChangeText={setQ} autoCapitalize="none" />
        <Feedback error={error} notice={notice} />
        {!list ? <Loading /> : list.rows.length === 0 ? <P muted>No leads yet.</P> : list.rows.map((c) => (
          <View key={c.id} style={{ borderTopWidth: 1, borderColor: colors.border, paddingVertical: 8, gap: 4 }}>
            <Row wrap style={{ justifyContent: 'space-between' }}>
              <P style={{ fontWeight: '700' }}>{`${c.first_name ?? '—'} ${c.last_name ?? ''}`.trim()}</P>
              <Row wrap><Badge tone="cold">{`score ${c.lead_score}`}</Badge><Badge tone="gray">{pretty(c.lead_status)}</Badge><Button small variant="ghost" title="Consent history" onPress={() => setOpen(c.id)} /></Row>
            </Row>
            <P small muted>{[c.email, c.phone_e164, c.zip ? `ZIP ${c.zip}${c.in_service_area === false ? ' (outside area)' : c.in_service_area ? ' (in area)' : ''}` : null, pretty(c.source), new Date(c.created_at).toLocaleDateString()].filter(Boolean).join(' · ')}</P>
            <Row wrap>
              {(Object.keys(CHANNEL_LABEL) as (keyof typeof CHANNEL_LABEL)[]).map((ch) => <Badge key={ch} tone={STATUS_TONE[c[ch]]}>{`${CHANNEL_LABEL[ch]}: ${pretty(c[ch])}`}</Badge>)}
              {[...c.interested_as, ...c.interests].map((t) => <Badge key={t} tone="amber">{pretty(t)}</Badge>)}
            </Row>
          </View>
        ))}
      </Card>
      {open ? <ContactSheet id={open} onClose={() => setOpen(null)} canManage={perms.has('marketing.manage')} /> : null}
    </View>
  );
}

function ContactSheet({ id, onClose, canManage }: { id: string; onClose: () => void; canManage: boolean }) {
  const { data, refresh } = useApi<History>(`/api/admin/marketing-contact?id=${id}`, 0);
  const [reason, setReason] = useState('');
  const { run, busy, error, notice } = useAdminAction();
  return (
    <Sheet open onClose={onClose} title="Consent history">
      {!data ? <Loading /> : (
        <>
          {data.chain_ok ? <Notice tone="green">Consent log hash chain intact. Entries cannot be edited or deleted.</Notice> : <Notice>Consent log hash chain broken. Escalate to a super admin.</Notice>}
          <P small>{[data.contact.email, data.contact.phone_e164].filter(Boolean).join(' · ') || 'Contact details removed (account closed)'}</P>
          {data.events.map((e) => (
            <Card key={e.id}>
              <Row wrap><Badge tone={e.action === 'opt_in' ? 'green' : e.action === 'opt_out' ? 'red' : 'gray'}>{pretty(e.action)}</Badge><Badge tone="gray">{CHANNEL_LABEL[e.channel as keyof typeof CHANNEL_LABEL] ?? e.channel}</Badge><Badge tone="gray">{pretty(e.method)}</Badge></Row>
              <P small>{new Date(e.created_at).toLocaleString()}</P>
              <P small muted>{`“${e.consent_text}”`}</P>
              <P small muted>{[`version ${e.consent_version}`, e.page_url, e.ip ? `IP ${e.ip}` : null, e.user_agent, e.reason].filter(Boolean).join(' · ')}</P>
            </Card>
          ))}
          {canManage ? (
            <Card tone="warn">
              <H3>Opt this person out</H3>
              <Field label="Reason (e.g. asked on a support call)" value={reason} onChangeText={setReason} />
              <Row wrap>
                <Button small variant="danger" title="Stop offer texts & emails" busy={busy === 'mk'} disabled={reason.trim().length < 3}
                  onPress={() => run('mk', () => api.post('/api/admin/marketing-opt-out', { contact_id: id, channels: ['sms_marketing', 'email_marketing'], reason }).then(refresh), 'Opted out')} />
                <Button small variant="danger" title="Stop all texts and emails" busy={busy === 'all'} disabled={reason.trim().length < 3}
                  onPress={() => run('all', () => api.post('/api/admin/marketing-opt-out', { contact_id: id, channels: ['sms_transactional', 'sms_marketing', 'email_marketing'], reason }).then(refresh), 'Opted out of everything')} />
              </Row>
              <Feedback error={error} notice={notice} />
            </Card>
          ) : null}
        </>
      )}
    </Sheet>
  );
}
