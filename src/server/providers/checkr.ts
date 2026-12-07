// Checkr background checks (Checkr-Hosted Apply). Checkr collects the SSN, the state/city FCRA
// disclosures and e-signatures, and sends Pre-Adverse / Adverse Action notices; HarvestRun only
// stores ids, the status and the result. There is no fallback: without CHECKR_API_KEY the step is
// unavailable, and nobody can mark a background check clear by hand.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../env';
import { HttpError } from '../errors';
import { log } from '../http';

export const configured = () => !!env.checkr.apiKey;

function requireKey() {
  if (!env.checkr.apiKey) {
    throw new HttpError(503, 'Background checks are not set up yet (CHECKR_API_KEY is missing). Contact HarvestRun support.', 'checkr_unconfigured');
  }
  return env.checkr.apiKey;
}

async function checkr<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: Record<string, unknown>): Promise<T> {
  const key = requireKey();
  const res = await fetch(`${env.checkr.baseUrl}${path}`, {
    method,
    headers: { Authorization: `Basic ${Buffer.from(`${key}:`).toString('base64')}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const msg = (data as { error?: string | string[] })?.error;
    log('warn', { msg: 'checkr request failed', path, status: res.status, error: msg });
    throw new HttpError(res.status >= 500 ? 502 : 422, `Checkr: ${Array.isArray(msg) ? msg.join('; ') : msg ?? `request failed (${res.status})`}`, 'checkr_error');
  }
  return data as T;
}

export interface Candidate { id: string; email: string }
export interface Invitation { id: string; status: string; invitation_url?: string; report_id?: string | null; candidate_id: string }
export interface Report { id: string; status: string; result: string | null; adjudication: string | null; candidate_id: string }

const workLocation = () => [{ country: 'US', state: env.checkr.workState, ...(env.checkr.workCity ? { city: env.checkr.workCity } : {}) }];

export function createCandidate(p: { email: string; firstName: string; lastName: string; phone?: string | null; userId: string }) {
  return checkr<Candidate>('POST', '/candidates', {
    email: p.email, first_name: p.firstName, last_name: p.lastName, phone: p.phone ?? undefined,
    custom_id: p.userId, work_locations: workLocation(),
  });
}

/** Hosted Apply invitation. Staging returns invitation_url directly so the flow can be tested end to end. */
export function createInvitation(candidateId: string) {
  return checkr<Invitation>('POST', '/invitations', { candidate_id: candidateId, package: env.checkr.packageSlug, work_locations: workLocation() });
}

export const getInvitation = (id: string) => checkr<Invitation>('GET', `/invitations/${encodeURIComponent(id)}`);
export const getReport = (id: string) => checkr<Report>('GET', `/reports/${encodeURIComponent(id)}`);

// FCRA adverse action (Checkr sends the pre-adverse notice, waits, then sends the post-adverse notice).
export interface AdverseItem { id: string; text: string }
export interface AdverseAction { id: string; status: string; report_id: string; post_notice_scheduled_at: string | null; post_notice_ready_at?: string | null; adverse_items?: AdverseItem[] }

export async function listAdverseItems(reportId: string): Promise<AdverseItem[]> {
  const r = await checkr<{ data?: AdverseItem[] } | AdverseItem[]>('GET', `/reports/${encodeURIComponent(reportId)}/adverse_items`);
  return Array.isArray(r) ? r : r?.data ?? [];
}

/** Pre-adverse action. The report must be "consider" with no open adverse action. */
export function createAdverseAction(reportId: string, adverseItemIds: string[], postNoticeAt: Date) {
  return checkr<AdverseAction>('POST', `/reports/${encodeURIComponent(reportId)}/adverse_actions`, {
    adverse_item_ids: adverseItemIds,
    post_notice_scheduled_at: postNoticeAt.toISOString(),
  });
}

export const getAdverseAction = (id: string) => checkr<AdverseAction>('GET', `/adverse_actions/${encodeURIComponent(id)}`);
/** Cancel a pending adverse action (the candidate is being engaged after all). */
export const cancelAdverseAction = (id: string) => checkr<AdverseAction>('DELETE', `/adverse_actions/${encodeURIComponent(id)}`);

/** X-Checkr-Signature: hex HMAC-SHA256 of the raw body keyed with the secret API key (a "sha256=" prefix is tolerated). */
export function verifySignature(rawBody: string, header: string | null): boolean {
  const secret = env.checkr.webhookSecret;
  if (!secret) throw new HttpError(503, 'Checkr webhooks are not configured (CHECKR_API_KEY)', 'checkr_unconfigured');
  if (!header) return false;
  const given = header.trim().replace(/^sha256=/i, '').toLowerCase();
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  return given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

/** Map a Checkr report onto our worker status. 'consider' goes to an admin for individualized assessment. */
export function statusForReport(r: { status: string; result: string | null }): 'pending' | 'clear' | 'consider' | 'suspended' {
  if (r.status === 'suspended') return 'suspended';
  if (r.status === 'complete' && r.result === 'clear') return 'clear';
  if (r.status === 'complete' && r.result === 'consider') return 'consider';
  if (r.status === 'canceled' || r.status === 'dispute') return 'consider';
  return 'pending';
}
