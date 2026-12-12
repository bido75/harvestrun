// Notifications: always persisted (and streamed in-app); also sent by SMS and push for urgent kinds.
import { asService, many, one, type Db } from '../db';
import { outboundChannels, type NotifyPrefs } from '@/domain/preferences';
import { sendPush, sendSms } from '../providers/messaging';
import { transactionalSmsAllowed } from './marketing';

const URGENT = new Set(['order_ready', 'shift_posted', 'cold_chain_alert', 'clock_event', 'driver_eta', 'order_claimed', 'new_order', 'substitution', 'safety_sos', 'redispatch', 'prep_delay', 'shift_urgent', 'selfie_required', 'compliance_expiring', 'compliance_revoked']);

export async function notify(c: Db, userId: string, kind: string, title: string, body: string, data: object = {}) {
  const n = await one<{ id: string }>(
    c, 'insert into notifications (user_id, kind, title, body, data) values ($1, $2, $3, $4, $5) returning id',
    [userId, kind, title, body, JSON.stringify(data)],
  );
  if (URGENT.has(kind)) queueOutbound(n!.id, userId, kind, `${title}: ${body}`, title, body, data);
}

/** Fan out to many users in one statement (dispatch alerts). */
export async function notifyMany(c: Db, userIds: string[], kind: string, title: string, body: string, data: object = {}) {
  for (const id of new Set(userIds)) await notify(c, id, kind, title, body, data);
}

// SMS/push happen after the transaction, never blocking the request.
// The person's channel switches and quiet hours (profile > preferences) decide which of SMS and push go out.
function queueOutbound(notificationId: string, userId: string, kind: string, sms: string, title: string, body: string, data: object) {
  setTimeout(async () => {
    try {
      const info = await asService(async (c) => ({
        user: await one<{ phone: string | null; timezone: string | null }>(c, 'select phone, timezone from users where id = $1', [userId]),
        tokens: await many<{ token: string }>(c, 'select token from push_tokens where user_id = $1', [userId]),
        prefs: await one<NotifyPrefs>(c, `select push_order_updates, sms_order_updates, push_shift_alerts, sms_shift_alerts, push_compliance, sms_compliance, push_payouts, sms_payouts,
          to_char(quiet_hours_start, 'HH24:MI') as quiet_hours_start, to_char(quiet_hours_end, 'HH24:MI') as quiet_hours_end from user_preferences where user_id = $1`, [userId]),
      }));
      const ch = outboundChannels(kind, info.prefs ?? null, new Date(), info.user?.timezone ?? 'America/New_York');
      // Someone who texted STOP or switched off order texts gets no SMS at all (safety SOS included: carriers block it anyway).
      if (ch.sms && !(await asService((c) => transactionalSmsAllowed(c, userId, info.user?.phone)))) ch.sms = false;
      const [smsStatus, pushStatus] = await Promise.all([
        ch.sms ? sendSms(info.user?.phone, `HarvestRun · ${sms}`) : Promise.resolve('skipped' as const),
        ch.push ? sendPush(info.tokens.map((t) => t.token), title, body, data) : Promise.resolve('skipped' as const),
      ]);
      await asService((c) => c.query('update notifications set sms_status = $2, push_status = $3 where id = $1', [notificationId, smsStatus, pushStatus]));
    } catch {
      /* logged by providers */
    }
  }, 0);
}
