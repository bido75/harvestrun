// Server-Sent Events fed by Postgres LISTEN/NOTIFY. One listener connection per server process;
// each change is routed to the users named in the trigger payload (and to online workers for broadcasts).
import pg from 'pg';
import { env } from './env';
import { log } from './http';

type Sub = { userId: string; isWorker: boolean; send: (data: string) => void };
const KEY = '__harvestrun_realtime__';
type State = { subs: Set<Sub>; client: pg.Client | null; connecting: Promise<void> | null };
const g = globalThis as typeof globalThis & { [KEY]?: State };
const state: State = (g[KEY] ??= { subs: new Set(), client: null, connecting: null });

async function ensureListener() {
  if (state.client || state.connecting) return state.connecting ?? undefined;
  state.connecting = (async () => {
    const client = new pg.Client({ connectionString: env.databaseUrl, ssl: /sslmode=require|supabase\.(co|com)/.test(env.databaseUrl ?? '') ? { rejectUnauthorized: false } : undefined });
    client.on('notification', (msg) => {
      if (!msg.payload) return;
      let p: { t: string; id: string; users: string[]; broadcast: string | null };
      try { p = JSON.parse(msg.payload); } catch { return; }
      const line = `event: change\ndata: ${JSON.stringify({ t: p.t, id: p.id })}\n\n`;
      for (const s of state.subs) {
        if (p.users.includes(s.userId) || (p.broadcast === 'workers' && s.isWorker)) s.send(line);
      }
    });
    const reset = (e?: unknown) => {
      log('warn', { msg: 'realtime listener lost; clients fall back to polling until it reconnects', error: e ? String(e) : undefined });
      state.client = null;
      client.end().catch(() => {});
      if (state.subs.size) setTimeout(() => ensureListener().catch(() => {}), 2000);
    };
    client.on('error', reset);
    client.on('end', () => { if (state.client === client) reset(); });
    await client.connect();
    await client.query('listen harvestrun_events');
    state.client = client;
  })().finally(() => { state.connecting = null; });
  return state.connecting;
}

export function subscribe(userId: string, isWorker: boolean, signal: AbortSignal): Response {
  const enc = new TextEncoder();
  let sub: Sub | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (s: string) => { try { controller.enqueue(enc.encode(s)); } catch { cleanup(); } };
      const cleanup = () => {
        if (sub) state.subs.delete(sub);
        if (heartbeat) clearInterval(heartbeat);
        sub = null;
        try { controller.close(); } catch { /* already closed */ }
      };
      sub = { userId, isWorker, send };
      state.subs.add(sub);
      signal.addEventListener('abort', cleanup);
      send(`retry: 3000\nevent: ready\ndata: {}\n\n`);
      heartbeat = setInterval(() => send(`: ping\n\n`), 20_000);
      await ensureListener().catch((e) => log('error', { msg: 'realtime listen failed', error: String(e) }));
    },
    cancel() {
      if (sub) state.subs.delete(sub);
      if (heartbeat) clearInterval(heartbeat);
    },
  });
  return new Response(stream, {
    headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' },
  });
}
