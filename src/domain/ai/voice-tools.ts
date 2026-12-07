// Field voice copilot: the strict tool schemas FunctionGemma (or any tool-calling model) must
// fill, plus a deterministic grammar that parses the same commands when no model is available
// (Expo Go, web, offline). Every tool call is validated with these schemas before it runs, and
// nothing executes without the user confirming it on screen.
import { z } from 'zod';

export const TOOL_NAMES = ['finalize_order_weight', 'log_harvest_crates', 'post_urgent_shift', 'verify_cold_chain_temp'] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export const voiceTools = {
  finalize_order_weight: z.object({
    order_number: z.number().int().min(1).describe('The order number the farmer says, e.g. 104'),
    weight_lbs: z.number().positive().max(1000).describe('Final packed weight in pounds'),
    item_hint: z.string().max(80).optional().describe('Item name when the order has several weighed items'),
    generate_pickup_code: z.boolean().default(true).describe('Mark ready for pickup, which creates the pickup QR code'),
    package_count: z.number().int().min(1).max(200).optional().describe('Number of sealed packages going out, e.g. 2'),
    holding_temp_f: z.number().min(-40).max(120).optional().describe('Cold-storage holding temperature the farmer read, in Fahrenheit'),
  }).describe('Farmer: record the final weight of a weighed order, charge it and mark it ready for pickup'),
  log_harvest_crates: z.object({
    crates: z.number().int().min(1).max(10000).describe('Number of crates picked since the last log'),
  }).describe('Gig worker: add crates picked to the current farm shift'),
  post_urgent_shift: z.object({
    task_type: z.enum(['harvest', 'packing', 'livestock_prep', 'hybrid_pick_deliver']),
    workers: z.number().int().min(1).max(5).default(1),
    hours: z.number().min(0.5).max(12).default(4),
    pay_type: z.enum(['hourly', 'per_crate']).default('hourly'),
    rate_dollars: z.number().positive().max(200).optional(),
    start_in_minutes: z.number().int().min(0).max(24 * 60).default(60),
    title: z.string().max(120).optional(),
  }).describe('Farmer: post an urgent farm shift that starts soon'),
  verify_cold_chain_temp: z.object({
    order_number: z.number().int().min(1).optional(),
    temperature_f: z.number().min(-40).max(120).describe('Cooler thermometer reading in Fahrenheit'),
  }).describe('Gig worker: log the cooler temperature for the current pickup'),
} satisfies Record<ToolName, z.ZodType>;

export type ToolArgs = { [K in ToolName]: z.output<(typeof voiceTools)[K]> };
export type ToolCall = { [K in ToolName]: { tool: K; args: ToolArgs[K] } }[ToolName];

export const TOOLS_BY_ROLE: Record<'farmer' | 'gig_worker', ToolName[]> = {
  farmer: ['finalize_order_weight', 'post_urgent_shift'],
  gig_worker: ['log_harvest_crates', 'verify_cold_chain_temp'],
};

/** Validate a model's tool call (name + JSON args) against the strict schema. */
export function validateToolCall(name: string, args: unknown, allowed: ToolName[] = [...TOOL_NAMES]): ToolCall | null {
  if (!(TOOL_NAMES as readonly string[]).includes(name) || !allowed.includes(name as ToolName)) return null;
  let raw = args;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return null; }
  }
  const r = voiceTools[name as ToolName].safeParse(raw);
  return r.success ? ({ tool: name, args: r.data } as ToolCall) : null;
}

/** OpenAI-style `tools` array for the model, generated from the same zod schemas. */
export function toolDefinitions(names: ToolName[]) {
  return names.map((name) => {
    const schema = voiceTools[name];
    const { $schema: _ignored, ...parameters } = z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
    return { type: 'function' as const, function: { name, description: schema.description ?? name, parameters } };
  });
}

// --- deterministic grammar --------------------------------------------------------------
const WORDS: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30 };
const NUM = `\\b(\\d+(?:\\.\\d+)?|${Object.keys(WORDS).join('|')})`;
const num = (s: string | undefined) => (s == null ? undefined : WORDS[s.toLowerCase()] ?? Number(s));

/** Parse a spoken/typed command without any model. Returns null when it is not understood. */
export function parseCommand(text: string, allowed: ToolName[] = [...TOOL_NAMES]): ToolCall | null {
  const t = ` ${text.toLowerCase().replace(/[,!?]/g, ' ').replace(/\s+/g, ' ')} `;
  const tries: [ToolName, () => unknown][] = [
    ['finalize_order_weight', () => {
      const order = t.match(/order\s*(?:number\s*|no\.?\s*|#\s*)?(\d+)/);
      const weight = t.match(new RegExp(`${NUM}\\s*(?:lbs?|pounds?)\\b`));
      if (!order || !weight) return null;
      const hint = t.match(/(?:the|for)\s+([a-z ]{3,40}?)\s+(?:at|is|weighs)\s/);
      const packs = t.match(new RegExp(`${NUM}\\s*(?:sealed\\s*)?(?:packages?|packs?|bags?|boxes)\\b`));
      const temp = t.match(/(-?\d+(?:\.\d+)?)\s*(?:°|degrees?|deg\b|fahrenheit)/);
      return { order_number: Number(order[1]), weight_lbs: num(weight[1]), item_hint: hint?.[1]?.trim(), generate_pickup_code: true,
        package_count: packs ? num(packs[1]) : undefined, holding_temp_f: temp ? Number(temp[1]) : undefined };
    }],
    ['verify_cold_chain_temp', () => {
      if (!/(temp|cooler|degrees|°|fahrenheit|thermometer)/.test(t)) return null;
      const temp = t.match(/(-?\d+(?:\.\d+)?)\s*(?:°|degrees?|deg\b|f\b|fahrenheit)/) ?? t.match(/(?:temp(?:erature)?|cooler|reads?|at)\s*(?:is\s*)?(-?\d+(?:\.\d+)?)/);
      if (!temp) return null;
      const order = t.match(/order\s*(?:number\s*|#\s*)?(\d+)/);
      return { temperature_f: Number(temp[1]), order_number: order ? Number(order[1]) : undefined };
    }],
    ['log_harvest_crates', () => {
      const m = t.match(new RegExp(`${NUM}\\s*(?:more\\s*)?(?:crates?|boxes|flats?)\\b`));
      if (!m || /\b(post|need|hire)\b/.test(t)) return null;
      return { crates: num(m[1]) };
    }],
    ['post_urgent_shift', () => {
      if (!/\b(post|need|urgent|hire|get me)\b/.test(t) || !/\b(shift|workers?|pickers?|hands|help|people|crew)\b/.test(t)) return null;
      const workers = t.match(new RegExp(`${NUM}\\s*(?:more\\s*)?(?:workers?|pickers?|people|hands|packers?)\\b`));
      const hours = t.match(new RegExp(`${NUM}\\s*(?:hours?|hrs?)\\b`));
      const rate = t.match(/\$\s*(\d+(?:\.\d+)?)/) ?? t.match(new RegExp(`${NUM}\\s*dollars?`));
      const startIn = t.match(new RegExp(`in\\s*${NUM}\\s*(minutes?|mins?|hours?|hrs?)`));
      const perCrate = /per\s*(crate|box)/.test(t);
      const task = /butcher|livestock|animals|goats?|cattle|lamb|sheep|hogs?|pigs?/.test(t) ? 'livestock_prep'
        : /pack/.test(t) ? 'packing' : /deliver/.test(t) ? 'hybrid_pick_deliver' : 'harvest';
      const start = startIn ? (num(startIn[1]) ?? 1) * (/^h/.test(startIn[2]) ? 60 : 1) : /\b(now|asap|right away|immediately)\b/.test(t) ? 15 : 60;
      return {
        task_type: task, workers: workers ? num(workers[1]) : 1, hours: hours ? num(hours[1]) : 4,
        pay_type: perCrate ? 'per_crate' : 'hourly', rate_dollars: rate ? num(rate[1]) : undefined, start_in_minutes: Math.round(start),
      };
    }],
  ];
  for (const [name, attempt] of tries) {
    if (!allowed.includes(name)) continue;
    const args = attempt();
    if (!args) continue;
    const call = validateToolCall(name, JSON.parse(JSON.stringify(args)), allowed);
    if (call) return call;
  }
  return null;
}

/** One-line confirmation text shown before anything runs. */
export function describeToolCall(c: ToolCall): string {
  switch (c.tool) {
    case 'finalize_order_weight':
      return `Weigh order #${c.args.order_number}${c.args.item_hint ? ` (${c.args.item_hint})` : ''} at ${c.args.weight_lbs} lb${c.args.package_count ? `, ${c.args.package_count} sealed package${c.args.package_count === 1 ? '' : 's'}` : ''}${c.args.holding_temp_f != null ? ` held at ${c.args.holding_temp_f}°F` : ''}, charge the final amount${c.args.generate_pickup_code ? ' and create the pickup code' : ''}`;
    case 'log_harvest_crates':
      return `Add ${c.args.crates} crate${c.args.crates === 1 ? '' : 's'} to your current shift`;
    case 'post_urgent_shift':
      return `Post ${c.args.workers} ${c.args.task_type.replace(/_/g, ' ')} shift${c.args.workers === 1 ? '' : 's'}, ${c.args.hours} h, starting in ${c.args.start_in_minutes} min${c.args.rate_dollars ? ` at $${c.args.rate_dollars}/${c.args.pay_type === 'hourly' ? 'hr' : 'crate'}` : ''}`;
    case 'verify_cold_chain_temp':
      return `Log cooler at ${c.args.temperature_f}°F${c.args.order_number ? ` for order #${c.args.order_number}` : ''}`;
  }
}
