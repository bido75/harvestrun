import { route } from '@/server/http';
import { handleCheckr } from '@/server/services/checkr-webhooks';

/** POST /api/webhooks/checkr: verified with X-Checkr-Signature, de-duplicated by event id. */
export const POST = route({ public: true, raw: true, limit: 'none' }, async ({ request }) =>
  handleCheckr(await request.text(), request.headers.get('x-checkr-signature')));
