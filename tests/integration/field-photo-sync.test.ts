// Offline photos: a photo is uploaded when there is signal, then a queued field_photo event links it to a
// shift or a pickup. Replays are idempotent, and the event is refused unless the photo is the worker's own
// and of the right kind, and the worker is allowed to handle food at that moment.
import { beforeAll, describe, expect, it } from 'vitest';
import * as authRoute from '@/app/api/auth/[action]+api';
import * as uploads from '@/app/api/uploads+api';
import * as syncRoute from '@/app/api/v1/sync+api';
import { eventHash } from '@/domain/ai/sha256';
import { call, JPEG, PASSWORD, sql } from './helpers';

let token = '';
const ev = (type: string, payload: Record<string, unknown>, prev: string | null, id = crypto.randomUUID()) => {
  const base = { client_event_id: id, type, payload, occurred_at: new Date().toISOString() };
  return { ...base, prev_hash: prev, hash: eventHash(prev, base) };
};
const upload = async (kind: string) => (await call(uploads.POST, 'POST', '/api/uploads', { token, query: { kind }, raw: JPEG, headers: { 'content-type': 'image/jpeg' } })).json.id as string;
const push = (events: unknown[], device = 'photo-device-1') => call(syncRoute.POST, 'POST', '/api/v1/sync', { token, body: { device_id: device, events } });

beforeAll(async () => {
  const r = await call(authRoute.POST, 'POST', '/api/auth/login', { params: { action: 'login' }, body: { email: 'sam@demo.harvestrun.app', password: PASSWORD } });
  token = r.json.access_token as string;
});

describe('offline field photos', () => {
  it('refuses a harvest photo when no shift is in progress', async () => {
    const id = await upload('other');
    const r = await push([ev('field_photo', { kind: 'harvest', photo_upload_id: id }, null)]);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.results[0]).toMatchObject({ status: 'conflict' });
    expect(r.json.results[0].message).toMatch(/No shift in progress/);
  });

  it('refuses a pickup photo for an order that is not the worker\'s', async () => {
    const id = await upload('cooler_pickup');
    const r = await push([ev('field_photo', { kind: 'pickup', photo_upload_id: id, order_id: crypto.randomUUID() }, null)]);
    expect(r.json.results[0]).toMatchObject({ status: 'conflict', message: 'That pickup is not yours' });
  });

  it('refuses a photo of the wrong kind', async () => {
    const id = await upload('other');
    const r = await push([ev('field_photo', { kind: 'pickup', photo_upload_id: id, order_id: crypto.randomUUID() }, null)]);
    expect(r.json.results[0].status).toBe('conflict');
    expect(r.json.results[0].message).toMatch(/cooler_pickup/);
  });

  it('replays the same event idempotently and stores nothing twice', async () => {
    const id = await upload('cooler_pickup');
    const orderId = crypto.randomUUID();
    const e = ev('field_photo', { kind: 'pickup', photo_upload_id: id, order_id: orderId }, null);
    await push([e]);
    const again = await push([e]);
    expect(again.json.results[0]).toMatchObject({ duplicate: true });
    const rows = await sql("select count(*)::int n from offline_sync_events where client_event_id = $1", [e.client_event_id]);
    expect(rows[0].n).toBe(1);
  });
});
