// Masked chat and calls per order or shift. Participants see first names and roles, never phone
// numbers or emails. Threads close 2 hours after delivery/approval (watchdog), after which they are
// read-only. Participants are recomputed on every open, so a released driver loses access.
import { asService, many, one, type Db } from '../db';
import { conflict, forbidden, HttpError, invalid, notFound } from '../errors';
import { audit, log } from '../http';
import { bridgeCall, callsEnabled, createConversation, mirrorMessage } from '../providers/twilio-masked';
import { notify } from './notify';
import { assertOwnUpload } from './uploads';

type Subject = { order_id: string } | { shift_id: string };
type Party = { user_id: string; role: 'customer' | 'farm' | 'driver' | 'worker' };

async function partiesFor(c: Db, s: Subject): Promise<{ parties: Party[]; label: string } | null> {
  if ('order_id' in s) {
    const o = await one<{ customer_id: string; driver_id: string | null; owner_id: string; order_number: number }>(c,
      'select o.customer_id, o.driver_id, f.owner_id, o.order_number from orders o join farms f on f.id = o.farm_id where o.id = $1', [s.order_id]);
    if (!o) return null;
    const parties: Party[] = [{ user_id: o.customer_id, role: 'customer' }, { user_id: o.owner_id, role: 'farm' }];
    if (o.driver_id) parties.push({ user_id: o.driver_id, role: 'driver' });
    return { parties, label: `Order #${o.order_number}` };
  }
  const sh = await one<{ worker_id: string | null; owner_id: string; title: string }>(c,
    'select s.worker_id, f.owner_id, s.title from farm_shifts s join farms f on f.id = s.farm_id where s.id = $1', [s.shift_id]);
  if (!sh) return null;
  const parties: Party[] = [{ user_id: sh.owner_id, role: 'farm' }];
  if (sh.worker_id) parties.push({ user_id: sh.worker_id, role: 'worker' });
  return { parties, label: `Shift: ${sh.title}` };
}

async function loadThread(c: Db, userId: string, threadId: string) {
  const t = await one<{ id: string; order_id: string | null; shift_id: string | null; participants: string[]; status: string; proxy_session_sid: string | null }>(c,
    'select id, order_id, shift_id, participants, status, proxy_session_sid from masked_threads where id = $1', [threadId]);
  if (!t) throw notFound('Conversation');
  const isAdmin = !!(await one(c, "select 1 from user_roles where user_id = $1 and role = 'admin'", [userId]));
  if (!t.participants.includes(userId) && !isAdmin) throw forbidden('You are not part of this conversation');
  const subject: Subject = t.order_id ? { order_id: t.order_id } : { shift_id: t.shift_id! };
  return { t, subject, isAdmin };
}

async function view(c: Db, userId: string, threadId: string) {
  const { t, subject } = await loadThread(c, userId, threadId);
  const p = await partiesFor(c, subject);
  const roleOf = new Map((p?.parties ?? []).map((x) => [x.user_id, x.role]));
  const messages = await many<{ id: string; sender_id: string; first_name: string; body: string | null; upload_id: string | null; created_at: string }>(c,
    `select m.id, m.sender_id, split_part(coalesce(u.full_name, ''), ' ', 1) as first_name, m.body, m.upload_id, m.created_at
       from masked_messages m join users u on u.id = m.sender_id where m.thread_id = $1 order by m.created_at limit 500`, [threadId]);
  return {
    id: t.id, order_id: t.order_id, shift_id: t.shift_id, status: t.status, label: p?.label ?? '',
    my_role: roleOf.get(userId) ?? 'admin',
    // Who the caller can ring through the masked bridge (roles only; numbers stay on the server).
    can_call: callsEnabled() && t.status === 'open' ? (p?.parties ?? []).filter((x) => x.user_id !== userId).map((x) => x.role) : [],
    messages: messages.map((m) => ({ ...m, mine: m.sender_id === userId, sender_role: roleOf.get(m.sender_id) ?? 'admin', sender_id: undefined })),
  };
}

/** Get (or open) the conversation for an order or shift the caller is part of. */
export async function openThread(userId: string, s: Subject) {
  const id = await asService(async (c) => {
    const p = await partiesFor(c, s);
    if (!p) throw notFound('order_id' in s ? 'Order' : 'Shift');
    const isAdmin = !!(await one(c, "select 1 from user_roles where user_id = $1 and role = 'admin'", [userId]));
    if (!p.parties.some((x) => x.user_id === userId) && !isAdmin) throw forbidden('You are not part of this order or shift');
    const ids = p.parties.map((x) => x.user_id);
    const col = 'order_id' in s ? 'order_id' : 'shift_id';
    const subjectId = 'order_id' in s ? s.order_id : s.shift_id;
    const existing = await one<{ id: string; status: string }>(c, `select id, status from masked_threads where ${col} = $1 for update`, [subjectId]);
    if (existing) {
      if (existing.status === 'open') await c.query('update masked_threads set participants = $2 where id = $1', [existing.id, ids]);
      return existing.id;
    }
    const row = await one<{ id: string }>(c, `insert into masked_threads (${col}, participants) values ($1, $2) returning id`, [subjectId, ids]);
    return row!.id;
  }, userId);
  // Mirror to Twilio Conversations outside the transaction (optional, best effort).
  const t = await asService((c) => one<{ proxy_session_sid: string | null }>(c, 'select proxy_session_sid from masked_threads where id = $1', [id]));
  if (!t?.proxy_session_sid) {
    const sid = await createConversation(`harvestrun-${id}`);
    if (sid) await asService((c) => c.query('update masked_threads set proxy_session_sid = $2 where id = $1 and proxy_session_sid is null', [id, sid]));
  }
  return asService((c) => view(c, userId, id), userId);
}

export async function getThread(userId: string, threadId: string) {
  return asService((c) => view(c, userId, threadId), userId);
}

export async function sendMessage(userId: string, threadId: string, m: { body?: string | null; upload_id?: string | null }) {
  const body = m.body?.trim() || null;
  if (!body && !m.upload_id) throw invalid('Write a message or attach a photo');
  const sent = await asService(async (c) => {
    const { t, subject } = await loadThread(c, userId, threadId);
    if (!t.participants.includes(userId)) throw forbidden('Only participants can write here');
    if (t.status !== 'open') throw conflict('This conversation is closed');
    if (m.upload_id) await assertOwnUpload(c, userId, m.upload_id, ['chat_image']);
    const row = await one<{ id: string }>(c, 'insert into masked_messages (thread_id, sender_id, body, upload_id) values ($1, $2, $3, $4) returning id',
      [threadId, userId, body, m.upload_id ?? null]);
    const p = await partiesFor(c, subject);
    const me = p?.parties.find((x) => x.user_id === userId);
    for (const other of t.participants.filter((x) => x !== userId)) {
      await notify(c, other, 'chat_message', `New message from the ${me?.role ?? 'team'}`, body ? body.slice(0, 120) : 'Sent a photo', { thread_id: threadId, ...subject });
    }
    return { id: row!.id, sid: t.proxy_session_sid, role: me?.role ?? 'participant' };
  }, userId);
  if (sent.sid) mirrorMessage(sent.sid, sent.role, body ?? '[photo]').catch(() => {});
  return getThread(userId, threadId);
}

/** Masked voice: Twilio rings the caller, then bridges to the chosen party. Needs Twilio voice (paid). */
export async function call(userId: string, threadId: string, to: Party['role'], ip: string) {
  if (!callsEnabled()) throw new HttpError(503, 'Masked calling needs Twilio (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER)', 'calls_unavailable');
  const phones = await asService(async (c) => {
    const { t, subject } = await loadThread(c, userId, threadId);
    if (t.status !== 'open') throw conflict('This conversation is closed');
    const p = await partiesFor(c, subject);
    const target = p?.parties.find((x) => x.role === to && x.user_id !== userId);
    if (!t.participants.includes(userId) || !target) throw invalid('Pick someone on this order or shift to call');
    const rows = await many<{ id: string; phone: string | null }>(c, 'select id, phone from users where id = any($1::uuid[])', [[userId, target.user_id]]);
    await audit(c, userId, 'masked_call.started', 'masked_thread', threadId, { to }, ip);
    return { from: rows.find((r) => r.id === userId)?.phone, to: rows.find((r) => r.id === target.user_id)?.phone };
  }, userId);
  if (!phones.from) throw invalid('Add a phone number to your account to place calls');
  if (!phones.to) throw conflict('That person has no phone number on file; send a message instead');
  try {
    await bridgeCall(phones.from, phones.to);
  } catch (e) {
    log('error', { msg: 'masked call failed', error: String(e) });
    throw new HttpError(502, 'The call could not be placed. Try again or send a message.', 'call_failed');
  }
  return { ok: true, message: 'We are calling your phone now and will connect you.' };
}
