// Live updates: Server-Sent Events from /api/events. Web uses EventSource; native streams with expo/fetch.
// Any change event triggers a debounced refetch of mounted queries. Falls back to polling when disconnected.
import { useEffect, useSyncExternalStore } from 'react';
import { Platform } from 'react-native';
import { API_BASE, auth } from './api';
import { invalidateAll, setLive } from './query-bus';

let connected = false;
const subs = new Set<() => void>();
const setConnected = (v: boolean) => { if (connected !== v) { connected = v; setLive(v); subs.forEach((f) => f()); } };
export const useRealtimeConnected = () => useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => connected, () => false);
export const isRealtimeConnected = () => connected;

let timer: ReturnType<typeof setTimeout> | null = null;
const bump = () => { if (timer) return; timer = setTimeout(() => { timer = null; invalidateAll(); }, 250); };

function parse(chunk: string) {
  for (const block of chunk.split('\n\n')) {
    if (/^event: (change|ready)/m.test(block)) {
      setConnected(true);
      if (/^event: change/m.test(block)) bump();
    }
  }
}

async function nativeStream(signal: AbortSignal) {
  const { fetch: streamFetch } = await import('expo/fetch');
  const res = await streamFetch(`${API_BASE}/api/events?access_token=${encodeURIComponent(auth.accessToken() ?? '')}`, { signal, headers: { accept: 'text/event-stream' } });
  if (!res.ok || !res.body) throw new Error(`events ${res.status}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const cut = buf.lastIndexOf('\n\n');
    if (cut >= 0) { parse(buf.slice(0, cut)); buf = buf.slice(cut + 2); }
  }
}

/** Mount once inside the signed-in app. */
export function useRealtime(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return;
    let stop = false;
    let es: EventSource | null = null;
    let ctrl: AbortController | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    const again = (ms = 3000) => { setConnected(false); if (!stop) retry = setTimeout(open, ms); };
    async function open() {
      if (stop) return;
      if (!auth.accessToken()) await auth.refresh();
      if (Platform.OS === 'web' && typeof EventSource !== 'undefined') {
        es = new EventSource(`${API_BASE}/api/events?access_token=${encodeURIComponent(auth.accessToken() ?? '')}`);
        es.addEventListener('ready', () => setConnected(true));
        es.addEventListener('change', () => { setConnected(true); bump(); });
        es.onerror = () => { es?.close(); es = null; void auth.refresh().finally(() => again()); };
      } else {
        ctrl = new AbortController();
        nativeStream(ctrl.signal).then(() => again(), () => auth.refresh().finally(() => again(5000)));
      }
    }
    // If opening throws (no EventSource, a fetch that fails before streaming), retry like any other drop.
    open().catch(() => again(5000));
    return () => { stop = true; es?.close(); ctrl?.abort(); if (retry) clearTimeout(retry); setConnected(false); };
  }, [enabled]);
}
