// Checkr webhooks. Verified with X-Checkr-Signature, de-duplicated in webhook_events (provider
// 'checkr'), then applied through onboarding.applyBackgroundStatus, the single place that moves a
// worker's background status. Polling (background-check-refresh) lands in the same function.
import { asService, one } from '../db';
import { HttpError } from '../errors';
import { log } from '../http';
import * as checkr from '../providers/checkr';
import { applyBackgroundStatus } from './onboarding';

interface CheckrEvent {
  id: string;
  type: string;
  data: { object: { id: string; object?: string; status?: string; result?: string | null; adjudication?: string | null; candidate_id?: string; report_id?: string | null } };
}

export async function handleCheckr(raw: string, signature: string | null) {
  if (!checkr.verifySignature(raw, signature)) throw new HttpError(400, 'Invalid Checkr signature', 'bad_signature');
  let event: CheckrEvent;
  try { event = JSON.parse(raw) as CheckrEvent; } catch { throw new HttpError(400, 'Invalid JSON', 'bad_payload'); }
  if (!event?.id || !event.type || !event.data?.object) throw new HttpError(400, 'Not a Checkr event', 'bad_payload');

  const key = `checkr:${event.id}`;
  const fresh = await asService((c) => one(c,
    `insert into webhook_events (id, type, payload, provider) values ($1, $2, $3, 'checkr') on conflict do nothing returning id`, [key, event.type, raw]));
  if (!fresh) return { duplicate: true };
  try {
    const applied = await apply(event);
    await asService((c) => c.query('update webhook_events set processed_at = now(), attempts = attempts + 1 where id = $1', [key]));
    return { received: true, applied };
  } catch (e) {
    await asService(async (c) => {
      await c.query('update webhook_events set last_error = $2, attempts = attempts + 1 where id = $1', [key, String(e).slice(0, 1000)]);
      await c.query('delete from webhook_events where id = $1 and processed_at is null', [key]); // let Checkr retry
    });
    throw e;
  }
}

async function workerFor(candidateId: string | undefined) {
  if (!candidateId) return null;
  const w = await asService((c) => one<{ user_id: string }>(c, 'select user_id from worker_profiles where checkr_candidate_id = $1', [candidateId]));
  return w?.user_id ?? null;
}

async function apply(event: CheckrEvent): Promise<string> {
  const o = event.data.object;
  const userId = await workerFor(o.candidate_id);
  if (!userId) {
    log('warn', { msg: 'checkr webhook for unknown candidate', type: event.type, candidate_id: o.candidate_id });
    return 'ignored_unknown_candidate';
  }
  switch (event.type) {
    case 'invitation.completed':
      await applyBackgroundStatus(userId, { status: 'pending', reportId: o.report_id ?? null, source: `webhook:${event.type}` });
      return 'pending';
    case 'invitation.expired':
    case 'invitation.deleted':
      await asService((c) => c.query(
        "update worker_profiles set background_status = 'not_started', checkr_invitation_url = null, background_updated_at = now() where user_id = $1 and background_status = 'invitation_sent'", [userId]));
      return 'invitation_reset';
    case 'report.created':
      await applyBackgroundStatus(userId, { status: 'pending', reportId: o.id, source: `webhook:${event.type}` });
      return 'pending';
    case 'report.completed':
    case 'report.upgraded':
    case 'report.suspended':
    case 'report.resumed':
    case 'report.canceled':
    case 'report.disputed': {
      const status = checkr.statusForReport({ status: o.status ?? 'pending', result: o.result ?? null });
      await applyBackgroundStatus(userId, { status, reportId: o.id, result: o.result ?? null, adjudication: o.adjudication ?? null, source: `webhook:${event.type}` });
      return status;
    }
    case 'report.post_adverse_action':
    case 'report.post_adverse_action_created':
    case 'report.engaged': {
      // Final adjudication done inside Checkr (Checkr sends the FCRA notices itself).
      const engaged = event.type === 'report.engaged';
      await applyBackgroundStatus(userId, {
        status: engaged ? 'clear' : 'consider', reportId: o.id, result: o.result ?? null,
        adjudication: engaged ? 'engaged' : 'post_adverse_action', source: `webhook:${event.type}`,
      });
      return engaged ? 'clear' : 'consider';
    }
    default:
      return 'ignored_type';
  }
}
