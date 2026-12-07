import { timingSafeEqual } from 'node:crypto';
import { env } from './env';
import { HttpError } from './errors';

/** Scheduled jobs call with `Authorization: Bearer $CRON_SECRET`. Without a secret, allowed only outside production. */
export function assertCron(request: Request) {
  if (!env.cronSecret) {
    if (env.isProduction) throw new HttpError(503, 'Set CRON_SECRET to enable scheduled jobs', 'cron_unconfigured');
    return;
  }
  const got = Buffer.from((request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, ''));
  const want = Buffer.from(env.cronSecret);
  if (got.length !== want.length || !timingSafeEqual(got, want)) throw new HttpError(401, 'Bad cron secret', 'unauthorized');
}
