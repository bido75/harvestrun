import { assertCron } from '@/server/cron-auth';
import { route } from '@/server/http';
import { runComplianceWatchdog } from '@/server/services/compliance-watchdog';

/**
 * POST /api/cron/compliance-watchdog: run once a day (`Authorization: Bearer $CRON_SECRET`).
 * Sends 30/14/3-day renewal reminders and revokes the specific capability of anything that expired.
 */
export const POST = route({ public: true, limit: 'none' }, async ({ request }) => {
  assertCron(request);
  return (await runComplianceWatchdog()) ?? { skipped: 'another run is in progress' };
});
