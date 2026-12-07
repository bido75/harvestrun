import { route } from '@/server/http';
import { handleStripe } from '@/server/services/webhooks';

/** POST /api/webhooks/stripe: signature-verified with STRIPE_WEBHOOK_SECRET, de-duplicated by event id. */
export const POST = route({ public: true, raw: true, limit: 'none' }, async ({ request }) =>
  handleStripe(await request.text(), request.headers.get('stripe-signature')));
