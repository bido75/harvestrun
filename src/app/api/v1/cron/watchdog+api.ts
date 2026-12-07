import { timingSafeEqual } from 'node:crypto';
import { env } from '@/server/env';
import { HttpError } from '@/server/errors';
import { route } from '@/server/http';
import { runWatchdog } from '@/server/services/watchdog';

function authorized(request: Request) {
  if (!env.cronSecret) {
    // No secret: allowed only outside production, so local `npm run cron` works out of the box.
    if (env.isProduction) throw new HttpError(503, 'Set CRON_SECRET to enable the watchdog endpoint', 'cron_unconfigured');
    return;
  }
  const got = Buffer.from((request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, ''));
  const want = Buffer.from(env.cronSecret);
  if (got.length !== want.length || !timingSafeEqual(got, want)) throw new HttpError(401, 'Bad cron secret', 'unauthorized');
}

/** POST /api/v1/cron/watchdog: run every 60 s by a scheduler with `Authorization: Bearer $CRON_SECRET`. */
export const POST = route({ public: true, limit: 'none' }, async ({ request }) => {
  authorized(request);
  return (await runWatchdog()) ?? { skipped: 'another run is in progress' };
});
