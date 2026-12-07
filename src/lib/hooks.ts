import * as WebBrowser from 'expo-web-browser';
import { useCallback, useEffect, useState } from 'react';
import { invalidateAll } from './use-api';

/** Busy/error wrapper for one-off actions; refreshes every query after success. */
export function useAction() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async <R,>(key: string, fn: () => Promise<R>): Promise<R | undefined> => {
    setBusy(key); setError(null);
    try { const r = await fn(); invalidateAll(); return r; }
    catch (e) { setError((e as Error).message); return undefined; }
    finally { setBusy(null); }
  }, []);
  return { run, busy, error, setError };
}

/** Opens a hosted page (Stripe Checkout / Connect onboarding) in an in-app browser. */
export async function openHosted(url: string | null) {
  if (url) await WebBrowser.openBrowserAsync(url);
}

/** Current time that re-renders every intervalMs, so components never call Date.now() while rendering. */
export function useNow(intervalMs = 60_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), intervalMs); return () => clearInterval(t); }, [intervalMs]);
  return now;
}
