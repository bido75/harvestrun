import { assertCron } from '@/server/cron-auth';
import { route } from '@/server/http';
import { runRetentionReview } from '@/server/services/retention-review';

/** POST /api/cron/retention-review: once a day (`Authorization: Bearer $CRON_SECRET`). Reports only; deletes nothing. */
export const POST = route({ public: true, limit: 'none' }, async ({ request }) => {
  assertCron(request);
  return (await runRetentionReview()) ?? { skipped: 'another run is in progress' };
});
