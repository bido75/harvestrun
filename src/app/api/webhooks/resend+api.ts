import { route } from '@/server/http';
import { handleResendEvent } from '@/server/services/marketing';

/** POST /api/webhooks/resend: Svix-signed (RESEND_WEBHOOK_SECRET). Complaints and hard bounces stop marketing email. */
export const POST = route({ public: true, raw: true, limit: 'none' }, async ({ request }) =>
  handleResendEvent(await request.text(), {
    id: request.headers.get('svix-id'), timestamp: request.headers.get('svix-timestamp'), signature: request.headers.get('svix-signature'),
  }));
