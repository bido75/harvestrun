// Outbound email (Resend), SMS (Twilio) and push (Expo Push API).
import { env } from '../env';
import { log } from '../http';

export async function sendEmail(to: string, subject: string, text: string): Promise<'sent' | 'skipped' | 'failed'> {
  if (!env.resendKey) return 'skipped';
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.emailFrom, to, subject, text }),
    });
    if (!r.ok) throw new Error(`resend ${r.status}: ${await r.text()}`);
    return 'sent';
  } catch (e) {
    log('error', { msg: 'email send failed', error: String(e) });
    return 'failed';
  }
}

export async function sendSms(to: string | null | undefined, body: string): Promise<'sent' | 'skipped' | 'failed'> {
  if (!to || !env.twilioSid || !env.twilioToken || !env.twilioFrom) return 'skipped';
  try {
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.twilioSid}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${env.twilioSid}:${env.twilioToken}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ To: to, From: env.twilioFrom, Body: body.slice(0, 600) }),
    });
    if (!r.ok) throw new Error(`twilio ${r.status}: ${await r.text()}`);
    return 'sent';
  } catch (e) {
    log('error', { msg: 'sms send failed', error: String(e) });
    return 'failed';
  }
}

export async function sendPush(tokens: string[], title: string, body: string, data: object): Promise<'sent' | 'skipped' | 'failed'> {
  const expoTokens = tokens.filter((t) => t.startsWith('ExponentPushToken[') || t.startsWith('ExpoPushToken['));
  if (!expoTokens.length) return 'skipped';
  try {
    const r = await fetch('https://exp.host/--/api/v2/push/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(expoTokens.map((to) => ({ to, title, body, data, sound: 'default' }))),
    });
    if (!r.ok) throw new Error(`expo push ${r.status}`);
    return 'sent';
  } catch (e) {
    log('error', { msg: 'push send failed', error: String(e) });
    return 'failed';
  }
}

/** Marketing email: own From address, plain text + optional HTML, extra headers (List-Unsubscribe). Returns the Resend id. */
export async function sendMarketingEmail(p: { from: string; to: string; subject: string; text: string; html?: string; headers?: Record<string, string> }): Promise<{ status: 'sent' | 'skipped' | 'failed'; id?: string }> {
  if (!env.resendKey) return { status: 'skipped' };
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.resendKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: p.from, to: p.to, subject: p.subject, text: p.text, html: p.html, headers: p.headers }),
    });
    if (!r.ok) throw new Error(`resend ${r.status}: ${await r.text()}`);
    const j = (await r.json().catch(() => ({}))) as { id?: string };
    return { status: 'sent', id: j.id };
  } catch (e) {
    log('error', { msg: 'marketing email send failed', error: String(e) });
    return { status: 'failed' };
  }
}
