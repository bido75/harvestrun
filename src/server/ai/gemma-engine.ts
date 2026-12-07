// Server-side Gemma reasoning engine. Talks to any OpenAI-compatible /chat/completions endpoint
// (Ollama, vLLM, LM Studio, Vertex AI's OpenAI endpoint, a hosted gateway) configured in .env.
// Every call has a hard timeout, every answer is parsed and validated with zod, and callers get a
// typed result they must handle — on any failure they fall back to deterministic code.
import type { ZodType } from 'zod';
import { asService, one } from '../db';
import { log } from '../http';

const read = (k: string) => { const v = process.env[k]; return v && v.trim() ? v.trim() : undefined; };

export type ModelRole = 'fast' | 'deep' | 'vision' | 'tools';

/** Read at call time so tests and .env edits apply without a restart of this module. */
export function aiConfig() {
  const baseUrl = read('AI_BASE_URL')?.replace(/\/$/, '');
  return {
    enabled: !!baseUrl && read('AI_ENABLED') !== '0',
    baseUrl,
    apiKey: read('AI_API_KEY'),
    timeoutMs: Number(read('AI_TIMEOUT_MS') ?? 5000),
    models: {
      fast: read('AI_MODEL_FAST') ?? 'gemma4:26b',       // Gemma 4 26B MoE: routing / batching
      deep: read('AI_MODEL_DEEP') ?? 'gemma4:31b',       // Gemma 4 31B: insights, evidence review
      vision: read('AI_MODEL_VISION') ?? 'gemma4:e2b',   // Gemma 4 E2B: pickup photo inspection
      tools: read('AI_MODEL_TOOLS') ?? 'functiongemma',  // FunctionGemma 270M: voice tool calls
    } satisfies Record<ModelRole, string>,
  };
}

export type AiStatus = 'ok' | 'invalid_output' | 'timeout' | 'error' | 'disabled';
export type AiResult<T> =
  | { ok: true; status: 'ok'; data: T; model: string; latency_ms: number }
  | { ok: false; status: Exclude<AiStatus, 'ok'>; error: string; model: string; latency_ms: number };

type Content = string | ({ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } })[];
interface ChatOptions { role: ModelRole; system: string; user: string; images?: { mime: string; data: Buffer }[]; timeoutMs?: number; tools?: unknown[]; json?: boolean }

async function chat(o: ChatOptions): Promise<{ ok: true; message: { content?: string | null; tool_calls?: { function: { name: string; arguments: string | object } }[] }; model: string; latency_ms: number } | Extract<AiResult<never>, { ok: false }>> {
  const cfg = aiConfig();
  const model = cfg.models[o.role];
  const started = Date.now();
  if (!cfg.enabled) return { ok: false, status: 'disabled', error: 'AI_BASE_URL is not set', model, latency_ms: 0 };
  const userContent: Content = o.images?.length
    ? [{ type: 'text', text: o.user }, ...o.images.map((i) => ({ type: 'image_url' as const, image_url: { url: `data:${i.mime};base64,${i.data.toString('base64')}` } }))]
    : o.user;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), o.timeoutMs ?? cfg.timeoutMs);
  try {
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json', ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}) },
      body: JSON.stringify({
        model, temperature: 0.1, stream: false,
        messages: [{ role: 'system', content: o.system }, { role: 'user', content: userContent }],
        ...(o.json ? { response_format: { type: 'json_object' } } : {}),
        ...(o.tools ? { tools: o.tools, tool_choice: 'auto' } : {}),
      }),
    });
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).slice(0, 300);
      return { ok: false, status: 'error', error: `HTTP ${res.status} ${text}`, model, latency_ms: Date.now() - started };
    }
    const body = (await res.json()) as { model?: string; choices?: { message?: { content?: string | null; tool_calls?: { function: { name: string; arguments: string | object } }[] } }[] };
    const message = body.choices?.[0]?.message;
    if (!message) return { ok: false, status: 'invalid_output', error: 'No choices in response', model, latency_ms: Date.now() - started };
    return { ok: true, message, model: body.model ?? model, latency_ms: Date.now() - started };
  } catch (e) {
    const aborted = (e as Error)?.name === 'AbortError';
    return { ok: false, status: aborted ? 'timeout' : 'error', error: aborted ? `No answer within ${o.timeoutMs ?? cfg.timeoutMs} ms` : String((e as Error)?.message ?? e), model, latency_ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

/** Pull the first JSON object out of a model reply (handles ```json fences and chatter). */
export function extractJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const s = fenced ? fenced[1] : text;
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('No JSON object in reply');
  return JSON.parse(s.slice(start, end + 1));
}

/** Ask for structured JSON and validate it. */
export async function chatJson<T>(o: Omit<ChatOptions, 'tools' | 'json'> & { schema: ZodType<T> }): Promise<AiResult<T>> {
  const r = await chat({ ...o, json: true });
  if (!r.ok) return r;
  try {
    const parsed = o.schema.safeParse(extractJson(r.message.content ?? ''));
    if (!parsed.success) return { ok: false, status: 'invalid_output', error: parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`).join('; '), model: r.model, latency_ms: r.latency_ms };
    return { ok: true, status: 'ok', data: parsed.data, model: r.model, latency_ms: r.latency_ms };
  } catch (e) {
    return { ok: false, status: 'invalid_output', error: String((e as Error).message), model: r.model, latency_ms: r.latency_ms };
  }
}

/** Ask a tool-calling model to pick one tool; returns the raw name + arguments for validation. */
export async function chatToolCall(o: Omit<ChatOptions, 'json'> & { tools: unknown[] }): Promise<AiResult<{ name: string; arguments: unknown }>> {
  const r = await chat(o);
  if (!r.ok) return r;
  const call = r.message.tool_calls?.[0]?.function;
  if (!call) return { ok: false, status: 'invalid_output', error: 'Model did not call a tool', model: r.model, latency_ms: r.latency_ms };
  return { ok: true, status: 'ok', data: { name: call.name, arguments: call.arguments }, model: r.model, latency_ms: r.latency_ms };
}

/** Is the endpoint reachable, and which configured models does it actually have? */
export async function probe(timeoutMs = 2000) {
  const cfg = aiConfig();
  if (!cfg.enabled) return { enabled: false, reachable: false, models: cfg.models, available: [] as string[] };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(`${cfg.baseUrl}/models`, { signal: ctrl.signal, headers: cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {} });
    const body = r.ok ? ((await r.json()) as { data?: { id: string }[] }) : { data: [] };
    const ids = (body.data ?? []).map((m) => m.id);
    const has = (m: string) => ids.includes(m) || ids.includes(`${m}:latest`);
    return { enabled: true, reachable: r.ok, models: cfg.models, available: Object.values(cfg.models).filter(has), missing: Object.values(cfg.models).filter((m) => !has(m)) };
  } catch (e) {
    return { enabled: true, reachable: false, models: cfg.models, available: [] as string[], error: String((e as Error).message) };
  } finally {
    clearTimeout(timer);
  }
}

// --- audit log ---------------------------------------------------------------------------
export type Feature = 'pickup_inspection' | 'voice_command' | 'optimize_dispatch' | 'farm_insights' | 'review_evidence' | 'equipment_inspection';

export interface DecisionEntry {
  feature: Feature;
  model: string;
  source: 'server' | 'device' | 'fallback';
  status: 'ok' | 'fallback' | 'invalid_output' | 'timeout' | 'error' | 'disabled';
  actor_id: string | null;
  subject_type?: string;
  subject_id?: string | null;
  input_summary?: object;
  output?: unknown;
  latency_ms?: number;
  error?: string | null;
}

/** Persist one AI-assisted decision. Logging failures never break the user's request. */
export async function logDecision(e: DecisionEntry): Promise<string | null> {
  try {
    const row = await asService((c) => one<{ id: string }>(c,
      `insert into ai_decision_logs (feature, model, source, status, actor_id, subject_type, subject_id, input_summary, output, latency_ms, error)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning id`,
      [e.feature, e.model, e.source, e.status, e.actor_id, e.subject_type ?? null, e.subject_id ?? null, JSON.stringify(e.input_summary ?? {}),
        e.output === undefined ? null : JSON.stringify(e.output), e.latency_ms ?? null, e.error?.slice(0, 1000) ?? null]));
    if (e.status !== 'ok') log('warn', { msg: 'ai fallback', feature: e.feature, model: e.model, status: e.status, error: e.error });
    return row?.id ?? null;
  } catch (err) {
    log('error', { msg: 'ai decision log failed', feature: e.feature, error: String(err) });
    return null;
  }
}
