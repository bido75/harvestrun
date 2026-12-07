import { assertCron } from '@/server/cron-auth';
import { route } from '@/server/http';
import { runWatchdog } from '@/server/services/watchdog';

/** POST /api/v1/cron/watchdog: run every 60 s by a scheduler with `Authorization: Bearer $CRON_SECRET`. */
export const POST = route({ public: true, limit: 'none' }, async ({ request }) => {
  assertCron(request);
  return (await runWatchdog()) ?? { skipped: 'another run is in progress' };
});
