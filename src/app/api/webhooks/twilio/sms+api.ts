import { route } from '@/server/http';
import { handleInboundSms } from '@/server/services/marketing';

/**
 * POST /api/webhooks/twilio/sms: inbound texts to our toll-free number ("A message comes in" in Twilio).
 * X-Twilio-Signature is checked against PUBLIC_APP_URL + this path before anything is stored; duplicates
 * (same MessageSid) are ignored. STOP / START / HELP / JOIN update consent; anything else is stored only.
 */
export const POST = route({ public: true, raw: true, limit: 'none' }, async ({ request }) =>
  handleInboundSms(await request.text(), request.headers.get('x-twilio-signature'), request.url));
