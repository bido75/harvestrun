// Offline action queue for field use in rural dead zones. Each action is stored in encrypted
// device storage (iOS Keychain / Android Keystore via SecureStore; localStorage on web) with a
// SHA-256 hash chain over (previous hash, id, type, time, payload), then replayed idempotently to
// /api/v1/sync once the phone has signal. Queues are kept per signed-in user.
import { uuid } from 'expo';
import * as SecureStore from 'expo-secure-store';
import { useCallback, useEffect, useState } from 'react';
import { Platform } from 'react-native';
import { eventHash } from '@/domain/ai/sha256';
import { api, ApiError } from './api';
import { deviceId } from './token-store';
import { invalidateAll } from './use-api';

export type QueueType = 'finalize_order_weight' | 'log_harvest_crates' | 'post_urgent_shift' | 'verify_cold_chain_temp' | 'clock_in' | 'clock_out' | 'deliver' | 'field_photo';
export interface QueuedEvent { client_event_id: string; type: QueueType; payload: Record<string, unknown>; occurred_at: string; prev_hash: string | null; hash: string }
export interface SyncResult { client_event_id: string; status: 'applied' | 'rejected' | 'conflict'; message: string; duplicate?: boolean; data?: unknown }

const MAX_PENDING = 50; // keeps the SecureStore index value small
const web = () => (typeof localStorage === 'undefined' ? null : localStorage);
const store = {
  async get(k: string) { return Platform.OS === 'web' ? web()?.getItem(k) ?? null : SecureStore.getItemAsync(k); },
  async set(k: string, v: string) { if (Platform.OS === 'web') web()?.setItem(k, v); else await SecureStore.setItemAsync(k, v); },
  async del(k: string) { if (Platform.OS === 'web') web()?.removeItem(k); else await SecureStore.deleteItemAsync(k); },
};
const keys = (user: string) => ({ index: `hr.q.${user}.index`, head: `hr.q.${user}.head`, event: (id: string) => `hr.q.${user}.e.${id}` });


async function readIndex(user: string): Promise<string[]> {
  try { return JSON.parse((await store.get(keys(user).index)) ?? '[]'); } catch { return []; }
}

export async function pendingEvents(user: string): Promise<QueuedEvent[]> {
  const k = keys(user);
  const out: QueuedEvent[] = [];
  for (const id of await readIndex(user)) {
    const raw = await store.get(k.event(id));
    if (raw) out.push(JSON.parse(raw));
  }
  return out;
}

const listeners = new Set<() => void>();
const changed = () => listeners.forEach((f) => f());

let lock: Promise<unknown> = Promise.resolve();
const serial = <T,>(fn: () => Promise<T>) => { const p = lock.then(fn, fn); lock = p.catch(() => {}); return p; };

export function enqueue(user: string, type: QueueType, payload: Record<string, unknown>): Promise<QueuedEvent> {
  return serial(async () => {
    const k = keys(user);
    const index = await readIndex(user);
    if (index.length >= MAX_PENDING) throw new Error('Too many unsynced actions. Get signal to sync before recording more.');
    const prev = await store.get(k.head);
    const base = { client_event_id: uuid.v4(), type, payload, occurred_at: new Date().toISOString() };
    const e: QueuedEvent = { ...base, prev_hash: prev, hash: eventHash(prev, base) };
    await store.set(k.event(e.client_event_id), JSON.stringify(e));
    await store.set(k.index, JSON.stringify([...index, e.client_event_id]));
    await store.set(k.head, e.hash);
    changed();
    return e;
  });
}

/** Send everything pending. Returns server results, or null when still offline. */
export function flush(user: string): Promise<SyncResult[] | null> {
  return serial(async () => {
    const events = await pendingEvents(user);
    if (!events.length) return [];
    let res: { results: SyncResult[] };
    try {
      res = await api.post<{ results: SyncResult[] }>('/api/v1/sync', { device_id: await deviceId(), events });
    } catch (e) {
      if (e instanceof ApiError && (e.status === 0 || e.status >= 500 || e.status === 429)) return null; // offline / server busy: keep for later
      throw e;
    }
    const k = keys(user);
    const done = new Set(res.results.map((r) => r.client_event_id));
    for (const id of done) await store.del(k.event(id));
    await store.set(k.index, JSON.stringify((await readIndex(user)).filter((id) => !done.has(id))));
    if (res.results.some((r) => r.status === 'applied')) invalidateAll();
    changed();
    return res.results;
  });
}

/** Queue state + helpers for screens. Retries every 30 s while anything is pending. */
export function useOfflineQueue(user: string | undefined) {
  const [pending, setPending] = useState<QueuedEvent[]>([]);
  const [last, setLast] = useState<SyncResult[]>([]);
  useEffect(() => {
    let live = true;
    const load = () => { if (user) pendingEvents(user).then((p) => { if (live) setPending(p); }, () => {}); };
    load();
    listeners.add(load);
    return () => { live = false; listeners.delete(load); };
  }, [user]);
  const sync = useCallback(async () => {
    if (!user) return null;
    const r = await flush(user).catch(() => null);
    if (r?.length) setLast(r);
    return r;
  }, [user]);
  useEffect(() => {
    if (!pending.length) return;
    const t = setInterval(sync, 30_000);
    return () => clearInterval(t);
  }, [pending.length, sync]);
  useEffect(() => {
    // Try once on mount / sign-in; results land asynchronously.
    let live = true;
    if (user) flush(user).then((r) => { if (live && r?.length) setLast(r); }, () => {});
    return () => { live = false; };
  }, [user]);

  /** Record an action and try to sync it right away; offline it simply stays queued. */
  const submit = useCallback(async (type: QueueType, payload: Record<string, unknown>): Promise<SyncResult | { status: 'queued'; message: string }> => {
    if (!user) throw new Error('Sign in first');
    const e = await enqueue(user, type, payload);
    const results = await flush(user).catch(() => null);
    const mine = results?.find((r) => r.client_event_id === e.client_event_id);
    if (results?.length) setLast(results);
    return mine ?? { status: 'queued', message: 'No signal. Saved on this phone and will sync automatically.' };
  }, [user]);

  return { pending, last, sync, submit };
}
