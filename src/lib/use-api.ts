import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api';
import { invalidateAll, isLive, onInvalidate } from './query-bus';

export { invalidateAll };


/**
 * Fetch JSON from an API route and keep it fresh. Live updates arrive over SSE (see realtime.ts) and
 * trigger invalidateAll(); the interval is only a safety net (fast while the stream is down).
 */
export function useApi<T>(path: string | null, pollMs = 20000) {
  const [data, setData] = useState<T | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  // Loading is derived: true until the current path has answered once (no setState inside the effect).
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const pathRef = useRef(path);

  const refresh = useCallback(async () => {
    const p = pathRef.current;
    if (!p) return;
    try {
      const next = await api.get<T>(p);
      if (pathRef.current === p) {
        setData(next);
        setError(null);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoadedFor(p);
    }
  }, []);

  useEffect(() => {
    pathRef.current = path;
    if (!path) return;
    void refresh(); // handles its own errors
    const off = onInvalidate(refresh);
    let ticks = 0;
    // Poll every 4 s while the live stream is down, otherwise every pollMs as a safety net.
    const t = pollMs > 0 ? setInterval(() => { ticks += 4000; if (!isLive() || ticks >= pollMs) { ticks = 0; void refresh(); } }, 4000) : undefined;
    return () => {
      off();
      if (t) clearInterval(t);
    };
  }, [path, pollMs, refresh]);

  return { data, error, loading: !!path && loadedFor !== path, refresh };
}

/** Wraps a mutation with busy/error state and refreshes every query on success. */
export function useMutation() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async <R,>(fn: () => Promise<R>): Promise<R | undefined> => {
    setBusy(true);
    setError(null);
    try {
      const r = await fn();
      invalidateAll();
      return r;
    } catch (e) {
      setError((e as Error).message);
      return undefined;
    } finally {
      setBusy(false);
    }
  }, []);
  return { run, busy, error, setError };
}
