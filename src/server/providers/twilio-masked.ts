// Masked communications through Twilio. Phone numbers never leave the server:
// - Chat: messages live in our database; when TWILIO_CONVERSATIONS_SERVICE_SID is set, each thread is
//   mirrored to a Twilio Conversation (for audit and future SMS participants).
// - Voice: a click-to-call bridge. Twilio rings the caller from TWILIO_FROM_NUMBER, then dials the other
//   party with the same caller ID, so neither side sees the other's real number.
import { env } from '../env';
import { log } from '../http';

const auth = () => `Basic ${Buffer.from(`${env.twilioSid}:${env.twilioToken}`).toString('base64')}`;
const form = { 'Content-Type': 'application/x-www-form-urlencoded' };

export const conversationsEnabled = () => !!(env.twilioSid && env.twilioToken && env.twilioConversationsService);
// Masked voice calls are off unless MASKED_CALLS_ENABLED=1 (in-app chat only for launch).
export const callsEnabled = () => !!(env.maskedCalls && env.twilioSid && env.twilioToken && env.twilioFrom);

/** Create the mirror conversation. Returns its SID, or null when not configured or on failure. */
export async function createConversation(friendlyName: string): Promise<string | null> {
  if (!conversationsEnabled()) return null;
  try {
    const r = await fetch(`https://conversations.twilio.com/v1/Services/${env.twilioConversationsService}/Conversations`, {
      method: 'POST', headers: { Authorization: auth(), ...form }, body: new URLSearchParams({ FriendlyName: friendlyName.slice(0, 64) }),
    });
    if (!r.ok) throw new Error(`twilio conversations ${r.status}: ${await r.text()}`);
    return ((await r.json()) as { sid: string }).sid;
  } catch (e) {
    log('error', { msg: 'twilio conversation create failed', error: String(e) });
    return null;
  }
}

export async function mirrorMessage(conversationSid: string, author: string, body: string) {
  if (!conversationsEnabled()) return 'skipped' as const;
  try {
    const r = await fetch(`https://conversations.twilio.com/v1/Services/${env.twilioConversationsService}/Conversations/${conversationSid}/Messages`, {
      method: 'POST', headers: { Authorization: auth(), ...form }, body: new URLSearchParams({ Author: author, Body: body.slice(0, 1600) }),
    });
    if (!r.ok) throw new Error(`twilio message ${r.status}: ${await r.text()}`);
    return 'sent' as const;
  } catch (e) {
    log('error', { msg: 'twilio conversation mirror failed', error: String(e) });
    return 'failed' as const;
  }
}

const xml = (s: string) => s.replace(/[<>&'"]/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[ch]!);

/** Ring `callerPhone`; when answered, connect to `calleePhone`. Both see only the platform number. */
export async function bridgeCall(callerPhone: string, calleePhone: string): Promise<{ sid: string }> {
  const twiml = `<Response><Say>Connecting your HarvestRun call.</Say><Dial callerId="${xml(env.twilioFrom!)}" timeLimit="900"><Number>${xml(calleePhone)}</Number></Dial></Response>`;
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.twilioSid}/Calls.json`, {
    method: 'POST', headers: { Authorization: auth(), ...form },
    body: new URLSearchParams({ To: callerPhone, From: env.twilioFrom!, Twiml: twiml }),
  });
  if (!r.ok) throw new Error(`twilio call ${r.status}: ${await r.text()}`);
  return { sid: ((await r.json()) as { sid: string }).sid };
}
