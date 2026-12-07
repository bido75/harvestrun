// Server-side Gemma reasoning engine. Two providers, tried in order:
//   1. "local": any OpenAI-compatible /chat/completions endpoint (Ollama, vLLM, LM Studio) at AI_BASE_URL.
//   2. "gemini": Google's hosted Gemma 4 models on the Gemini API (GEMINI_API_KEY). No GPU needed.
// If the first provider is missing, fails, times out or returns output that fails validation, the
// next one is tried. Every answer is parsed and validated with zod, and callers get a typed result
// they must handle: on any failure they fall back to deterministic code.
import type { ZodType } from 'zod';
import { asService, one } from '../db';
import { log } from '../http';

const read = (k: string) => { const v = process.env[k]; return v && v.trim() ? v.trim() : undefined; };

export type ModelRole = 'fast' | 'deep' | 'vision' | 'tools';
export type ProviderName = 'local' | 'gemini';

/** Read at call time so tests and .env edits apply without a restart of this module. */
export function aiConfig() {
  const baseUrl = read('AI_BASE_URL')?.replace(/\/$/, '');
  const geminiKey = read('GEMINI_API_KEY') ?? read('GOOGLE_API_KEY');
  const off = read('AI_ENABLED') === '0';
  const providers: ProviderName[] = off ? [] : [...(baseUrl ? ['local' as const] : []), ...(geminiKey ? ['gemini' as const] : [])];
  return {
    enabled: providers.length > 0,
    providers,
    baseUrl,
    apiKey: read('AI_API_KEY'),
    timeoutMs: Number(read('AI_TIMEOUT_MS') ?? 5000),
    models: {
      fast: read('AI_MODEL_FAST') ?? 'gemma4:26b',       // Gemma 4 26B MoE: routing / batching
      deep: read('AI_MODEL_DEEP') ?? 'gemma4:31b',       // Gemma 4 31B: insights, evidence review
      vision: read('AI_MODEL_VISION') ?? 'gemma4:e2b',   // Gemma 4 E2B: pickup photo inspection
      tools: read('AI_MODEL_TOOLS') ?? 'functiongemma',  // FunctionGemma 270M: voice tool calls
    } satisfies Record<ModelRole, string>,
    gemini: {
      apiKey: geminiKey,
      baseUrl: (read('GEMINI_BASE_URL') ?? 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, ''),
      timeoutMs: Number(read('GEMINI_TIMEOUT_MS') ?? 25000),
      retryDelayMs: Number(read('GEMINI_RETRY_DELAY_MS') ?? 1500),
      // Tried when the role's model is busy (HTTP 429/503) or too slow.
      fallbackModel: read('GEMINI_MODEL_FALLBACK') ?? 'gemma-4-26b-a4b-it',
      // The Gemini API hosts the two large Gemma 4 models. Both read images and call tools.
      models: {
        fast: read('GEMINI_MODEL_FAST') ?? 'gemma-4-26b-a4b-it',
        deep: read('GEMINI_MODEL_DEEP') ?? 'gemma-4-26b-a4b-it', // 31B is often too slow or busy on the hosted free tier
        vision: read('GEMINI_MODEL_VISION') ?? 'gemma-4-26b-a4b-it',
        tools: read('GEMINI_MODEL_TOOLS') ?? 'gemma-4-26b-a4b-it',
      } satisfies Record<ModelRole, string>,
    },
  };
}

/** The model name a feature would use first (for logs when no call was made). */
export function primaryModel(role: ModelRole) {
  const cfg = aiConfig();
  return cfg.providers[0] === 'gemini' ? cfg.gemini.models[role] : cfg.models[role];
}

export type AiStatus = 'ok' | 'invalid_output' | 'timeout' | 'error' | 'disabled';
export type AiResult<T> =
  | { ok: true; status: 'ok'; data: T; model: string; latency_ms: number; provider?: ProviderName }
  | { ok: false; status: Exclude<AiStatus, 'ok'>; error: string; model: string; latency_ms: number; provider?: ProviderName };

type Attachment = { mime: string; data: Buffer };
interface ChatOptions { role: ModelRole; system: string; user: string; images?: Attachment[]; timeoutMs?: number; tools?: OpenAiTool[]; json?: boolean }
type OpenAiTool = { type: 'function'; function: { name: string; description?: string; parameters: unknown } };
type ToolCallOut = { name: string; arguments: string | object };
type Reply = { ok: true; content: string; tool_calls: ToolCallOut[]; model: string; latency_ms: number; provider: ProviderName };
type Failure = Extract<AiResult<never>, { ok: false }>;

const IMAGE_MIME = /^image\/(jpeg|png|webp)$/;

async function timed<T>(ms: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try { return await fn(ctrl.signal); } finally { clearTimeout(timer); }
}

function failure(e: unknown, ms: number, model: string, started: number, provider: ProviderName): Failure {
  const aborted = (e as Error)?.name === 'AbortError';
  return { ok: false, status: aborted ? 'timeout' : 'error', error: aborted ? `No answer within ${ms} ms` : String((e as Error)?.message ?? e), model, latency_ms: Date.now() - started, provider };
}

/** Local / OpenAI-compatible provider. */
async function chatLocal(o: ChatOptions): Promise<Reply | Failure> {
  const cfg = aiConfig();
  const model = cfg.models[o.role];
  const started = Date.now();
  if (o.images?.some((i) => !IMAGE_MIME.test(i.mime))) {
    return { ok: false, status: 'error', error: 'PDF documents need the Gemini provider', model, latency_ms: 0, provider: 'local' };
  }
  const userContent = o.images?.length
    ? [{ type: 'text', text: o.user }, ...o.images.map((i) => ({ type: 'image_url' as const, image_url: { url: `data:${i.mime};base64,${i.data.toString('base64')}` } }))]
    : o.user;
  const ms = o.timeoutMs ?? cfg.timeoutMs;
  try {
    return await timed(ms, async (signal) => {
      const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
        method: 'POST', signal,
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
        return { ok: false, status: 'error', error: `HTTP ${res.status} ${text}`, model, latency_ms: Date.now() - started, provider: 'local' } as Failure;
      }
      const body = (await res.json()) as { model?: string; choices?: { message?: { content?: string | null; tool_calls?: { function: ToolCallOut }[] } }[] };
      const message = body.choices?.[0]?.message;
      if (!message) return { ok: false, status: 'invalid_output', error: 'No choices in response', model, latency_ms: Date.now() - started, provider: 'local' } as Failure;
      return { ok: true, content: message.content ?? '', tool_calls: (message.tool_calls ?? []).map((t) => t.function), model: body.model ?? model, latency_ms: Date.now() - started, provider: 'local' } as Reply;
    });
  } catch (e) {
    return failure(e, ms, model, started, 'local');
  }
}

/** The Gemini API takes an OpenAPI subset for tool parameters: keep only the keys it understands. */
export function toGeminiSchema(s: unknown): unknown {
  if (Array.isArray(s)) return s.map(toGeminiSchema);
  if (!s || typeof s !== 'object') return s;
  const src = s as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of ['type', 'description', 'enum', 'format', 'minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'nullable']) if (k in src) out[k] = src[k];
  if (typeof src.exclusiveMinimum === 'number' && !('minimum' in src)) out.minimum = src.exclusiveMinimum;
  if (typeof src.exclusiveMaximum === 'number' && !('maximum' in src)) out.maximum = src.exclusiveMaximum;
  if (src.properties && typeof src.properties === 'object') out.properties = Object.fromEntries(Object.entries(src.properties).map(([k, v]) => [k, toGeminiSchema(v)]));
  if (src.items) out.items = toGeminiSchema(src.items);
  if (Array.isArray(src.required) && src.required.length) out.required = src.required;
  return out;
}

/** One generateContent call to one hosted model. `busy` marks Google's 429/503 "high demand" answers. */
async function geminiOnce(o: ChatOptions, model: string, ms: number): Promise<(Reply | Failure) & { busy?: boolean }> {
  const g = aiConfig().gemini;
  const started = Date.now();
  const parts = [{ text: o.user }, ...(o.images ?? []).map((i) => ({ inlineData: { mimeType: i.mime, data: i.data.toString('base64') } }))];
  try {
    return await timed(ms, async (signal) => {
      const res = await fetch(`${g.baseUrl}/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST', signal,
        headers: { 'content-type': 'application/json', 'x-goog-api-key': g.apiKey ?? '' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: o.system }] },
          contents: [{ role: 'user', parts }],
          generationConfig: { temperature: 0.1 },
          ...(o.tools ? {
            tools: [{ functionDeclarations: o.tools.map((t) => ({ name: t.function.name, description: t.function.description, parameters: toGeminiSchema(t.function.parameters) })) }],
            toolConfig: { functionCallingConfig: { mode: 'ANY' } },
          } : {}),
        }),
      });
      if (!res.ok) {
        const text = (await res.text().catch(() => '')).slice(0, 200);
        return { ok: false, status: 'error', error: `Gemini HTTP ${res.status} ${text}`, model, latency_ms: Date.now() - started, provider: 'gemini', busy: res.status === 429 || res.status === 503 } as Failure & { busy: boolean };
      }
      const body = (await res.json()) as { modelVersion?: string; candidates?: { content?: { parts?: { text?: string; thought?: boolean; functionCall?: { name: string; args?: object } }[] } }[] };
      const out = body.candidates?.[0]?.content?.parts;
      if (!out?.length) return { ok: false, status: 'invalid_output', error: 'No candidates in Gemini response', model, latency_ms: Date.now() - started, provider: 'gemini' } as Failure;
      return {
        ok: true, provider: 'gemini', model: body.modelVersion ?? model, latency_ms: Date.now() - started,
        content: out.filter((p) => p.text && !p.thought).map((p) => p.text).join(''),
        tool_calls: out.filter((p) => p.functionCall).map((p) => ({ name: p.functionCall!.name, arguments: p.functionCall!.args ?? {} })),
      } as Reply;
    });
  } catch (e) {
    return failure(e, ms, model, started, 'gemini');
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Hosted Gemma on the Gemini API. The free tier often answers 503 "high demand", so within one
 * time budget: retry the role's model once after a short pause when Google says it is busy, then
 * try the backup model (26B MoE by default) if the first one is busy or too slow.
 */
async function chatGemini(o: ChatOptions): Promise<Reply | Failure> {
  const g = aiConfig().gemini;
  const budget = o.timeoutMs ?? g.timeoutMs;
  const started = Date.now();
  const models = [...new Set([g.models[o.role], g.fallbackModel])];
  const errors: string[] = [];
  let last: Failure | null = null;
  for (const [i, model] of models.entries()) {
    // Every model but the last shares 60% of the budget (attempts and retry pause together),
    // so the backup model always keeps at least 40%.
    const deadline = started + (i === models.length - 1 ? budget : Math.round(budget * 0.6));
    for (let attempt = 0; attempt < 2; attempt++) {
      const left = deadline - Date.now();
      if (left < 50) break;
      const r = await geminiOnce(o, model, left);
      if (r.ok) return { ...r, latency_ms: Date.now() - started };
      last = r;
      errors.push(`${model}: ${r.error}`);
      if (!r.busy || attempt === 1) break;
      await sleep(Math.min(g.retryDelayMs, Math.max(0, deadline - Date.now() - 50)));
    }
  }
  const fallbackFailure: Failure = { ok: false, status: 'timeout', error: `No answer within ${budget} ms`, model: models[0], latency_ms: 0, provider: 'gemini' };
  return { ...(last ?? fallbackFailure), error: errors.join(' ; ').slice(0, 600) || fallbackFailure.error, latency_ms: Date.now() - started };
}

/**
 * Try each configured provider in order. `accept` turns a reply into a validated result; a failed
 * call or a reply that fails validation moves on to the next provider.
 */
async function withProviders<T>(o: ChatOptions, accept: (r: Reply) => AiResult<T>): Promise<AiResult<T>> {
  const cfg = aiConfig();
  if (!cfg.enabled) return { ok: false, status: 'disabled', error: 'No AI provider: set GEMINI_API_KEY (or AI_BASE_URL for a local Ollama)', model: cfg.models[o.role], latency_ms: 0 };
  let last: AiResult<T> | null = null;
  let spent = 0;
  const errors: string[] = [];
  for (const p of cfg.providers) {
    const r = p === 'gemini' ? await chatGemini(o) : await chatLocal(o);
    const result: AiResult<T> = r.ok ? { ...accept(r), provider: p } : r;
    spent += result.latency_ms;
    if (result.ok) return { ...result, latency_ms: spent };
    errors.push(`${p}: ${result.error}`);
    last = result;
  }
  return { ...(last as Extract<AiResult<T>, { ok: false }>), latency_ms: spent, error: errors.join(' | ').slice(0, 900) };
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
  return withProviders({ ...o, json: true }, (r) => {
    try {
      const parsed = o.schema.safeParse(extractJson(r.content));
      if (!parsed.success) return { ok: false, status: 'invalid_output', error: parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`).join('; '), model: r.model, latency_ms: r.latency_ms };
      return { ok: true, status: 'ok', data: parsed.data, model: r.model, latency_ms: r.latency_ms };
    } catch (e) {
      return { ok: false, status: 'invalid_output', error: String((e as Error).message), model: r.model, latency_ms: r.latency_ms };
    }
  });
}

/** Ask a tool-calling model to pick one tool; returns the raw name + arguments for validation. */
export async function chatToolCall(o: Omit<ChatOptions, 'json'> & { tools: OpenAiTool[]; validate?: (name: string, args: unknown) => boolean }): Promise<AiResult<{ name: string; arguments: unknown }>> {
  return withProviders(o, (r) => {
    const call = r.tool_calls[0];
    if (!call) return { ok: false, status: 'invalid_output', error: 'Model did not call a tool', model: r.model, latency_ms: r.latency_ms };
    if (o.validate && !o.validate(call.name, call.arguments)) return { ok: false, status: 'invalid_output', error: `Tool call ${call.name} failed schema validation`, model: r.model, latency_ms: r.latency_ms };
    return { ok: true, status: 'ok', data: { name: call.name, arguments: call.arguments }, model: r.model, latency_ms: r.latency_ms };
  });
}

async function probeLocal(timeoutMs: number) {
  const cfg = aiConfig();
  try {
    return await timed(timeoutMs, async (signal) => {
      const r = await fetch(`${cfg.baseUrl}/models`, { signal, headers: cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {} });
      const body = r.ok ? ((await r.json()) as { data?: { id: string }[] }) : { data: [] };
      const ids = (body.data ?? []).map((m) => m.id);
      const has = (m: string) => ids.includes(m) || ids.includes(`${m}:latest`);
      const wanted = [...new Set(Object.values(cfg.models))];
      return { provider: 'local' as const, url: cfg.baseUrl, reachable: r.ok, models: cfg.models, available: wanted.filter(has), missing: wanted.filter((m) => !has(m)) };
    });
  } catch (e) {
    return { provider: 'local' as const, url: cfg.baseUrl, reachable: false, models: cfg.models, available: [] as string[], missing: [] as string[], error: String((e as Error).message) };
  }
}

async function probeGemini(timeoutMs: number) {
  const g = aiConfig().gemini;
  const wanted = [...new Set(Object.values(g.models))];
  try {
    return await timed(timeoutMs, async (signal) => {
      const r = await fetch(`${g.baseUrl}/models?pageSize=1000`, { signal, headers: { 'x-goog-api-key': g.apiKey ?? '' } });
      const body = r.ok ? ((await r.json()) as { models?: { name: string }[] }) : { models: [] };
      const ids = (body.models ?? []).map((m) => m.name.replace(/^models\//, ''));
      const error = r.ok ? undefined : r.status === 400 || r.status === 403 ? 'GEMINI_API_KEY was rejected' : `HTTP ${r.status}`;
      return { provider: 'gemini' as const, url: g.baseUrl, reachable: r.ok, models: g.models, available: wanted.filter((m) => ids.includes(m)), missing: wanted.filter((m) => !ids.includes(m)), error };
    });
  } catch (e) {
    return { provider: 'gemini' as const, url: g.baseUrl, reachable: false, models: g.models, available: [] as string[], missing: wanted, error: String((e as Error).message) };
  }
}

/** Which providers are configured, reachable, and have the models we ask for? */
export async function probe(timeoutMs = 3000) {
  const cfg = aiConfig();
  const providers = await Promise.all(cfg.providers.map((p) => (p === 'gemini' ? probeGemini(timeoutMs) : probeLocal(timeoutMs))));
  // Summarize the provider that will actually answer: reachable and with every model it needs.
  const first = providers.find((p) => p.reachable && p.missing.length === 0) ?? providers.find((p) => p.reachable) ?? providers[0];
  return {
    enabled: cfg.enabled, reachable: providers.some((p) => p.reachable), providers, active: first?.provider ?? null,
    // Flat fields kept for the existing admin screen.
    models: first?.models ?? cfg.models, available: first?.available ?? [], missing: first?.missing ?? [],
    ...(cfg.enabled ? {} : { hint: 'Set GEMINI_API_KEY in .env to use hosted Gemma, or AI_BASE_URL for a local Ollama.' }),
  };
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
