// Tiny pub/sub so mutations and live events can ask mounted queries to refetch.
const listeners = new Set<() => void>();
export const onInvalidate = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
export function invalidateAll() { listeners.forEach((fn) => fn()); }

let live = false;
export const setLive = (v: boolean) => { live = v; };
export const isLive = () => live;
