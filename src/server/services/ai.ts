// AI-assisted features. Each one computes a deterministic answer first, asks Gemma for a
// structured recommendation with a hard timeout, validates it, and logs the decision. If the
// model is off, slow or wrong, the deterministic answer is returned and the log says why.
import { z } from 'zod';
import { clampAdjustments, baselineInsights, type InsightInput } from '@/domain/ai/farm-insights';
import { planBatches, validateProposal, type PlanOrder, type PlanShift } from '@/domain/ai/dispatch-plan';
import { equipmentPrompt, inspectionSchema, verdictFor, type Inspection } from '@/domain/ai/inspection';
import { crossCheckPrompt, crossCheckSchema, crossCheckVerdict, missingManualCheck, type CrossCheck, type ManualChecks, type PickupManifest } from '@/domain/pickup';
import { TOOLS_BY_ROLE, parseCommand, toolDefinitions, validateToolCall, type ToolCall } from '@/domain/ai/voice-tools';
import { MAX_COLD_CHAIN_TEMP_F } from '@/domain/guardrails';
import { asService, asUser, geoJson, many, one } from '../db';
import { forbidden, invalid, notFound } from '../errors';
import { audit } from '../http';
import { getObject } from '../providers/storage';
import { buildManifest } from './orders';
import { aiConfig, chatJson, chatToolCall, logDecision, primaryModel, probe } from '../ai/gemma-engine';

/** Onboarding pre-screens and admin reviews: nobody is waiting at a pickup, so hosted Gemma gets a longer budget. */
const REVIEW_TIMEOUT_MS = 45_000;

const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);

/** Load an upload for the model. Photos always; PDFs only for documents (hosted Gemma reads them). HEIC can't go as-is. */
async function loadImage(uploadId: string | null | undefined, opts: { allowPdf?: boolean } = {}) {
  if (!uploadId) return null;
  const u = await asService((c) => one<{ storage: 's3' | 'local'; object_key: string; mime_type: string }>(c, 'select storage, object_key, mime_type from uploads where id = $1', [uploadId]));
  if (!u) return null;
  const pdfOk = opts.allowPdf && u.mime_type === 'application/pdf' && aiConfig().providers.includes('gemini');
  if (!IMAGE_MIMES.has(u.mime_type) && !pdfOk) return null;
  return { mime: u.mime_type, data: await getObject(u.object_key, u.storage) };
}

export async function status() {
  return { ...(await probe()), timeout_ms: aiConfig().timeoutMs };
}

// --- 1. Pickup cross-check: one photo vs. the farm's sealed manifest -------------------------
// Gemma 4 E2B reads the label, counts the sealed packages and looks for the cooler and ice packs,
// with the manifest's expected values in its prompt. The verdict is recomputed here from the raw
// fields (domain/pickup.ts), so a model saying "match" while counting 1 of 2 packages is a mismatch.

async function pickupContext(userId: string, orderId: string, uploadId: string) {
  const o = await asService((c) => one<{ driver_id: string | null; pickup_manifest: PickupManifest | null; package_count: number | null; farmer_verified_temp_f: number | null; status: string }>(c,
    'select driver_id, pickup_manifest, package_count, farmer_verified_temp_f, status from orders where id = $1', [orderId]));
  if (!o) throw notFound('Order');
  if (o.driver_id !== userId) throw forbidden('This gig is not assigned to you');
  const owner = await asService((c) => one<{ owner_id: string; kind: string }>(c, 'select owner_id, kind from uploads where id = $1', [uploadId]));
  if (!owner || owner.owner_id !== userId || owner.kind !== 'cooler_pickup') throw invalid('Upload the pickup photo first');
  const manifest = o.pickup_manifest ?? await asService(async (c) => {
    const n = await one<{ n: number }>(c, 'select coalesce(sum(quantity), 0)::int as n from order_items where order_id = $1', [orderId]);
    return buildManifest(c, orderId, { package_count: o.package_count ?? Math.max(1, n?.n ?? 1), farmer_verified_temp_f: o.farmer_verified_temp_f == null ? null : Number(o.farmer_verified_temp_f) });
  });
  return manifest;
}

function crossCheckOutput(result: CrossCheck | null, manifest: PickupManifest) {
  const v = crossCheckVerdict(result, manifest);
  return { result, verdict: v.verdict, checks: v.checks, discrepancies: v.discrepancies };
}

export type CrossCheckOutcome = ReturnType<typeof crossCheckOutput> & { decision_id: string | null; source: 'device' | 'server' | 'fallback'; fallback_reason?: string | null };

/** Server path: hosted or local Gemma looks at the photo. No model = 'unavailable' and the manual checklist applies. */
export async function inspectPickup(userId: string, orderId: string, uploadId: string): Promise<CrossCheckOutcome> {
  const manifest = await pickupContext(userId, orderId, uploadId);
  const img = await loadImage(uploadId);
  const r = img
    ? await chatJson({ role: 'vision', schema: crossCheckSchema, system: 'You are a food-safety pickup inspector. Answer with JSON only.', user: crossCheckPrompt(manifest), images: [img] })
    : null;
  const out = crossCheckOutput(r?.ok ? r.data : null, manifest);
  const decision_id = await logDecision({
    feature: 'pickup_inspection', model: r?.model ?? primaryModel('vision'), source: out.result ? 'server' : 'fallback',
    status: r ? (r.ok ? 'ok' : r.status) : 'fallback', actor_id: userId, subject_type: 'order', subject_id: orderId,
    input_summary: { upload_id: uploadId, order_label: manifest.order_label, ear_tags: manifest.ear_tags, package_count: manifest.package_count, requires_cold_chain: manifest.requires_cold_chain },
    output: out, latency_ms: r?.latency_ms, error: r && !r.ok ? r.error : img ? null : 'Photo format not supported by the model',
  });
  return { ...out, decision_id, source: out.result ? 'server' : 'fallback', fallback_reason: r && !r.ok ? r.status : img ? null : 'unsupported_image' };
}

/** On-device (LiteRT) result: validated and re-judged against the stored manifest, then logged like a server result. */
export async function recordDeviceInspection(userId: string, orderId: string, uploadId: string, raw: unknown, model: string, latencyMs: number): Promise<CrossCheckOutcome> {
  const manifest = await pickupContext(userId, orderId, uploadId);
  const parsed = crossCheckSchema.safeParse(raw);
  const out = crossCheckOutput(parsed.success ? parsed.data : null, manifest);
  const decision_id = await logDecision({
    feature: 'pickup_inspection', model, source: 'device', status: out.result ? 'ok' : 'invalid_output', actor_id: userId,
    subject_type: 'order', subject_id: orderId, input_summary: { upload_id: uploadId, order_label: manifest.order_label, package_count: manifest.package_count },
    output: out, latency_ms: latencyMs, error: parsed.success ? null : parsed.error.issues[0]?.message,
  });
  return { ...out, decision_id, source: 'device' };
}

/**
 * Onboarding cooler pre-screen. With a device result (Gemma 4 E2B on the phone) it is validated and
 * logged; otherwise the server vision model runs. Advisory: the admin review queue makes the call.
 */
export async function inspectEquipment(userId: string, uploadId: string, device?: { raw: unknown; model: string; latency_ms: number }) {
  const u = await asService((c) => one<{ owner_id: string; kind: string }>(c, 'select owner_id, kind from uploads where id = $1', [uploadId]));
  if (!u || u.owner_id !== userId || u.kind !== 'cooler_verification') throw invalid('Upload the cooler photo first');
  let result: Inspection | null = null;
  let entry: Parameters<typeof logDecision>[0];
  if (device) {
    const parsed = inspectionSchema.safeParse(device.raw);
    result = parsed.success ? parsed.data : null;
    entry = { feature: 'equipment_inspection', model: device.model, source: 'device', status: result ? 'ok' : 'invalid_output', actor_id: userId,
      subject_type: 'worker', subject_id: userId, input_summary: { upload_id: uploadId }, output: null, latency_ms: device.latency_ms,
      error: parsed.success ? null : parsed.error.issues[0]?.message };
  } else {
    const img = await loadImage(uploadId);
    const r = img ? await chatJson({ role: 'vision', schema: inspectionSchema, system: 'You are a food-safety inspector. Answer with JSON only.', user: equipmentPrompt(), images: [img], timeoutMs: REVIEW_TIMEOUT_MS }) : null;
    result = r?.ok ? r.data : null;
    entry = { feature: 'equipment_inspection', model: r?.model ?? primaryModel('vision'), source: result ? 'server' : 'fallback',
      status: r ? (r.ok ? 'ok' : r.status) : 'fallback', actor_id: userId, subject_type: 'worker', subject_id: userId,
      input_summary: { upload_id: uploadId }, output: null, latency_ms: r?.latency_ms, error: r && !r.ok ? r.error : img ? null : 'Photo format not supported by the model' };
  }
  const verdict = verdictFor(result);
  const decision_id = await logDecision({ ...entry, output: { result, verdict } });
  return { decision_id, verdict, result, source: entry.source };
}

/**
 * Called from the pickup transaction. Gemma's match on this exact photo lets the courier go with no
 * typing. A confident mismatch blocks until the farm and courier fix it and retake the photo, or the
 * courier overrides it with a reason and ticks the checklist. No model, or an unsure one: the courier
 * ticks the manual cross-check checklist.
 */
export async function pickupCrossCheckGate(c: import('../db').Db, orderId: string, uploadId: string, manifest: PickupManifest, manual: ManualChecks | undefined):
  Promise<{ ok: true; mode: 'ai' | 'manual'; decision_id: string | null } | { ok: false; message: string; discrepancies: string[] }> {
  const d = await one<{ id: string; verdict: string | null; human_override: string | null; discrepancies: string[] | null }>(c,
    `select id, output->>'verdict' as verdict, human_override, array(select jsonb_array_elements_text(coalesce(output->'discrepancies', output->'result'->'warnings', '[]'::jsonb))) as discrepancies
       from ai_decision_logs where feature = 'pickup_inspection' and subject_id = $1 and input_summary->>'upload_id' = $2
      order by created_at desc limit 1`, [orderId, uploadId]);
  if (d?.verdict === 'match' && d.human_override !== 'rejected') return { ok: true, mode: 'ai', decision_id: d.id };
  const discrepancies = d?.discrepancies ?? [];
  if ((d?.verdict === 'mismatch' || d?.verdict === 'blocked') && d.human_override !== 'overridden') {
    return { ok: false, message: `Manifest mismatch: ${discrepancies.slice(0, 3).join('; ') || 'the photo does not match the sealed order'}. Resolve it with the farm and retake the photo, or override with a reason.`, discrepancies };
  }
  const missing = missingManualCheck(manual, manifest);
  if (missing) return { ok: false, message: `Confirm "${missing}" on the cross-check list before leaving the farm`, discrepancies };
  return { ok: true, mode: 'manual', decision_id: d?.id ?? null };
}

export async function overrideDecision(userId: string, isAdmin: boolean, decisionId: string, action: 'accepted' | 'overridden' | 'rejected', reason: string | null) {
  return asService(async (c) => {
    const d = await one<{ actor_id: string | null; feature: string; subject_id: string | null }>(c, 'select actor_id, feature, subject_id from ai_decision_logs where id = $1 for update', [decisionId]);
    if (!d) throw notFound('AI decision');
    if (!isAdmin && d.actor_id !== userId) throw forbidden();
    if (action === 'overridden' && (!reason || reason.trim().length < 3)) throw invalid('Give a reason for overriding the AI check');
    await c.query('update ai_decision_logs set human_override = $2, override_by = $3, override_reason = $4, override_at = now() where id = $1', [decisionId, action, userId, reason]);
    await audit(c, userId, `ai.${action}`, 'ai_decision', decisionId, { feature: d.feature, subject_id: d.subject_id, reason });
    return { ok: true };
  }, userId);
}

// --- 2. Voice copilot (server path) ---------------------------------------------------------
export async function voiceCommand(userId: string, role: 'farmer' | 'gig_worker', transcript: string) {
  const allowed = TOOLS_BY_ROLE[role];
  const r = await chatToolCall({
    role: 'tools', tools: toolDefinitions(allowed), validate: (name, args) => !!validateToolCall(name, args, allowed),
    system: 'You turn a farm worker\'s spoken command into exactly one tool call. Use only the numbers that were said.',
    user: transcript,
  });
  let call: ToolCall | null = r.ok ? validateToolCall(r.data.name, r.data.arguments, allowed) : null;
  const usedModel = !!call;
  if (!call) call = parseCommand(transcript, allowed);
  const decision_id = await logDecision({
    feature: 'voice_command', model: usedModel ? r.model : 'deterministic-grammar', source: usedModel ? 'server' : 'fallback',
    status: usedModel ? 'ok' : r.ok ? 'invalid_output' : r.status, actor_id: userId, input_summary: { transcript: transcript.slice(0, 300), role },
    output: call, latency_ms: r.latency_ms, error: r.ok ? (usedModel ? null : 'Tool call failed schema validation') : r.error,
  });
  return { decision_id, call, source: usedModel ? 'server' : 'fallback' };
}

// --- 3. Dispatch batching ------------------------------------------------------------------
const proposalSchema = z.object({
  batches: z.array(z.object({ orders: z.array(z.number().int().min(0)).min(1).max(6), hybrid_shift: z.number().int().min(0).nullish(), rationale: z.string().max(300).optional() })).max(50),
});

export async function optimizeDispatch(actorId: string) {
  const { orders, shifts } = await asService(async (c) => ({
    orders: await many<PlanOrder>(c,
      `select o.id, o.order_number, o.farm_id, f.name as farm_name, ${geoJson('f.location')} as farm, ${geoJson('o.delivery_location')} as delivery,
              o.total_estimated_weight_lbs::float8 as weight_lbs, o.requires_cold_chain, o.mode, o.status
         from orders o join farms f on f.id = o.farm_id
        where o.driver_id is null and (o.status = 'ready_for_pickup' or (o.mode = 'scheduled_batch' and o.status in ('pending', 'preparing')))
        order by o.ready_at nulls last, o.created_at limit 200`),
    shifts: await many<PlanShift>(c,
      `select id, farm_id, task_type, start_time, estimated_hours::float8 as estimated_hours from farm_shifts
        where status = 'open' and start_time between now() - interval '1 hour' and now() + interval '24 hours'`),
  }));
  const baseline = planBatches(orders, shifts);
  if (orders.length < 2) {
    const decision_id = await logDecision({ feature: 'optimize_dispatch', model: 'deterministic', source: 'fallback', status: 'fallback', actor_id: actorId,
      input_summary: { orders: orders.length, shifts: shifts.length }, output: { batches: baseline.length }, error: 'Fewer than 2 orders; nothing to batch' });
    return { decision_id, source: 'deterministic', batches: baseline, rejected: [], orders: orders.length };
  }
  const listing = orders.map((o, i) => `${i}: farm=${o.farm_name} farm_at=${o.farm.lat.toFixed(4)},${o.farm.lng.toFixed(4)} drop_at=${o.delivery.lat.toFixed(4)},${o.delivery.lng.toFixed(4)} lbs=${o.weight_lbs} cold=${o.requires_cold_chain} mode=${o.mode}`).join('\n');
  const shiftList = shifts.map((s, i) => `${i}: farm=${orders.find((o) => o.farm_id === s.farm_id)?.farm_name ?? s.farm_id} task=${s.task_type} start=${s.start_time}`).join('\n') || '(none)';
  const r = await chatJson({
    role: 'fast', schema: proposalSchema,
    system: 'You plan multi-stop gig delivery loops for farms. Answer with JSON only.',
    user: `Group these unassigned orders into delivery loops (max 4 orders each). Keep cold-chain orders under 90 minutes from pickup to drop-off, keep loops geographically tight, and pair hybrid_pick_deliver orders with an open harvest shift at the same farm when one exists.\nOrders:\n${listing}\nOpen shifts:\n${shiftList}\nReply: {"batches":[{"orders":[order indexes in drop-off order],"hybrid_shift":shift index or null,"rationale":"short reason"}]}`,
  });
  if (!r.ok) {
    const decision_id = await logDecision({ feature: 'optimize_dispatch', model: r.model, source: 'fallback', status: r.status, actor_id: actorId,
      input_summary: { orders: orders.length, shifts: shifts.length }, output: { batches: baseline.length }, latency_ms: r.latency_ms, error: r.error });
    return { decision_id, source: 'deterministic', fallback_reason: r.status, batches: baseline, rejected: [], orders: orders.length };
  }
  const proposals = r.data.batches.map((b) => ({
    order_ids: b.orders.filter((i) => i < orders.length).map((i) => orders[i].id),
    hybrid_shift_id: b.hybrid_shift != null && b.hybrid_shift < shifts.length ? shifts[b.hybrid_shift].id : null,
    rationale: b.rationale,
  }));
  const { batches, rejected } = validateProposal(proposals, orders, shifts);
  const decision_id = await logDecision({ feature: 'optimize_dispatch', model: r.model, source: 'server', status: 'ok', actor_id: actorId,
    input_summary: { orders: orders.length, shifts: shifts.length }, output: { proposals, accepted: batches.length, rejected }, latency_ms: r.latency_ms });
  return { decision_id, source: 'model', model: r.model, batches, rejected, orders: orders.length, baseline_batches: baseline.length };
}

// --- 4. Farm insights ------------------------------------------------------------------------
const adjustmentsSchema = z.object({
  headcount: z.number().optional(), rate_cents: z.number().optional(), prep_lead_minutes: z.number().optional(),
  tips: z.array(z.string()).max(8).optional(),
});

export async function farmInsights(userId: string, farmId: string) {
  // asUser: RLS + explicit owner check (admins may look at any farm).
  const input = await asUser(userId, async (c) => {
    const f = await one<{ owner_id: string }>(c, 'select owner_id from farms where id = $1', [farmId]);
    if (!f) throw notFound('Farm');
    const admin = await one(c, "select 1 from user_roles where user_id = $1 and role = 'admin'", [userId]);
    if (f.owner_id !== userId && !admin) throw forbidden('Only the farm owner can see its insights');
    const days = await many<{ n: number }>(c,
      `select count(o.id)::int as n from generate_series(current_date - 27, current_date, interval '1 day') d
         left join orders o on o.farm_id = $1 and o.created_at::date = d::date and o.status <> 'cancelled'
        group by d order by d`, [farmId]);
    const weighed = await many<{ item: string; estimated_lbs: number; final_lbs: number }>(c,
      `select i.name as item, oi.estimated_weight_lbs::float8 as estimated_lbs, oi.final_weight_lbs::float8 as final_lbs
         from order_items oi join orders o on o.id = oi.order_id join inventory_items i on i.id = oi.item_id
        where o.farm_id = $1 and oi.is_variable_weight and oi.final_weight_lbs is not null and o.created_at > now() - interval '90 days'`, [farmId]);
    const prep = await many<{ m: number }>(c,
      `select extract(epoch from (ready_at - created_at)) / 60 as m from orders where farm_id = $1 and ready_at is not null and created_at > now() - interval '60 days'`, [farmId]);
    const shifts = await many<{ pay_type: 'hourly' | 'per_crate'; rate_cents: number; hours: number | null; crates: number | null }>(c,
      `select s.pay_type, s.rate_cents, coalesce(t.approved_hours, extract(epoch from (t.clock_out_at - t.clock_in_at)) / 3600)::float8 as hours,
              coalesce(t.approved_crates, t.crates_logged) as crates
         from farm_shifts s left join shift_timecards t on t.shift_id = s.id
        where s.farm_id = $1 and s.status <> 'cancelled' and s.created_at > now() - interval '120 days'`, [farmId]);
    const open = await one<{ n: number }>(c, "select count(*)::int as n from farm_shifts where farm_id = $1 and status = 'open' and start_time > now()", [farmId]);
    return { daily_orders: days.map((d) => d.n), weighed, prep_minutes: prep.map((p) => Number(p.m)), past_shifts: shifts, upcoming_open_shifts: open?.n ?? 0 } satisfies InsightInput;
  });
  const baseline = baselineInsights(input);
  const r = await chatJson({
    role: 'deep', schema: adjustmentsSchema,
    system: 'You advise small farms on staffing and prep. Answer with JSON only. Never invent numbers you were not given.',
    user: `Farm history summary (deterministic): ${JSON.stringify(baseline)}\nDaily orders, last 28 days (oldest first): ${input.daily_orders.join(',')}\nSuggest small adjustments and up to 5 practical tips.\nReply: {"headcount": number, "rate_cents": number, "prep_lead_minutes": number, "tips": [string]}`,
  });
  const adjusted = r.ok ? clampAdjustments(baseline, r.data) : null;
  const decision_id = await logDecision({ feature: 'farm_insights', model: r.model, source: r.ok ? 'server' : 'fallback', status: r.ok ? 'ok' : r.status,
    actor_id: userId, subject_type: 'farm', subject_id: farmId, input_summary: { days: input.daily_orders.length, weighed: input.weighed.length, shifts: input.past_shifts.length },
    output: { baseline, model_raw: r.ok ? r.data : null, adjusted }, latency_ms: r.latency_ms, error: r.ok ? null : r.error });
  return {
    decision_id, source: r.ok ? 'model' : 'deterministic', fallback_reason: r.ok ? null : r.status, baseline,
    recommendation: {
      headcount: adjusted?.headcount ?? baseline.shift.headcount, pay_type: baseline.shift.pay_type, rate_cents: adjusted?.rate_cents ?? baseline.shift.rate_cents,
      prep_lead_minutes: adjusted?.prep_lead_minutes ?? baseline.prep_lead_minutes, tips: [...baseline.notes, ...(adjusted?.tips ?? [])].slice(0, 8),
    },
  };
}

// --- 5. Compliance & dispute evidence review (admin) ---------------------------------------
const evidenceSchema = z.object({
  suggested_action: z.enum(['approve', 'reject', 'refund', 'partial_refund', 'no_action', 'needs_more_info']),
  confidence: z.number().min(0).max(1),
  findings: z.array(z.string().max(300)).max(10),
  extracted: z.object({ inspection_number: z.string().max(60).nullish(), establishment_name: z.string().max(200).nullish(), expires_on: z.string().max(40).nullish() }).optional(),
});

export async function reviewEvidence(adminId: string, input: { dispute_id?: string; compliance_doc_id?: string }) {
  if (input.compliance_doc_id) {
    const d = await asService((c) => one<{ id: string; doc_type: string; inspection_number: string | null; upload_id: string | null; farm_name: string; farm_usda: string | null }>(c,
      `select d.id, d.doc_type, d.inspection_number, d.upload_id, f.name as farm_name, f.usda_inspection_number as farm_usda
         from farm_compliance_docs d join farms f on f.id = d.farm_id where d.id = $1`, [input.compliance_doc_id]));
    if (!d) throw notFound('Compliance document');
    const img = await loadImage(d.upload_id, { allowPdf: true });
    const r = img
      ? await chatJson({ role: 'deep', schema: evidenceSchema, images: [img], timeoutMs: REVIEW_TIMEOUT_MS, system: 'You help an admin review farm food-safety paperwork. Answer with JSON only.',
          user: `Document type: ${d.doc_type}. Farm: ${d.farm_name}. Number entered by the farm: ${d.inspection_number ?? 'none'}.\nRead the document. Extract the inspection/establishment number, establishment name and expiry, and say whether it supports approving this farm for ${d.doc_type.replace(/_/g, ' ')}.\nReply: {"suggested_action":"approve|reject|needs_more_info","confidence":0-1,"findings":[...],"extracted":{"inspection_number":...,"establishment_name":...,"expires_on":...}}` })
      : null;
    // Deterministic cross-check: does the number read off the document match what the farm typed?
    const norm = (s: string | null | undefined) => (s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const extracted = r?.ok ? r.data.extracted?.inspection_number : null;
    const facts = {
      entered_number: d.inspection_number, document_number: extracted ?? null,
      number_matches: extracted ? norm(extracted).includes(norm(d.inspection_number)) && norm(d.inspection_number).length > 0 : null,
      readable_by_model: !!img,
    };
    const decision_id = await logDecision({ feature: 'review_evidence', model: r?.model ?? primaryModel('deep'), source: r?.ok ? 'server' : 'fallback',
      status: r ? (r.ok ? 'ok' : r.status) : 'fallback', actor_id: adminId, subject_type: 'compliance_doc', subject_id: d.id,
      input_summary: { doc_type: d.doc_type }, output: { facts, model: r?.ok ? r.data : null }, latency_ms: r?.latency_ms,
      error: r && !r.ok ? r.error : img ? null : 'Document is HEIC, missing, or a PDF without the Gemini provider; review manually' });
    return { decision_id, kind: 'compliance_doc', facts, recommendation: r?.ok ? r.data : null, source: r?.ok ? 'model' : 'deterministic',
      fallback_reason: r?.ok ? null : r ? `${r.status}: ${r.error.slice(0, 200)}` : 'unreadable_file', note: 'Advisory only. An admin still approves or rejects the document.' };
  }

  const dispute = await asService((c) => one<{ id: string; category: string; description: string; order_id: string | null; requested_refund_cents: number | null;
    cooler_photo_upload_id: string | null; delivery_photo_upload_id: string | null; pickup_temperature_f: number | null; picked_up_at: Date | null; delivered_at: Date | null;
    requires_cold_chain: boolean | null; captured_amount_cents: number | null }>(c,
    `select d.id, d.category, d.description, d.order_id, d.requested_refund_cents, o.cooler_photo_upload_id, o.delivery_photo_upload_id, o.pickup_temperature_f,
            o.picked_up_at, o.delivered_at, o.requires_cold_chain, o.captured_amount_cents
       from disputes d left join orders o on o.id = d.order_id where d.id = $1`, [input.dispute_id]));
  if (!dispute) throw notFound('Dispute');
  const transit = dispute.picked_up_at && dispute.delivered_at ? Math.round((new Date(dispute.delivered_at).getTime() - new Date(dispute.picked_up_at).getTime()) / 60000) : null;
  const facts = {
    category: dispute.category, requires_cold_chain: dispute.requires_cold_chain, pickup_temperature_f: dispute.pickup_temperature_f,
    pickup_temp_ok: dispute.pickup_temperature_f == null ? null : dispute.pickup_temperature_f <= MAX_COLD_CHAIN_TEMP_F,
    transit_minutes: transit, transit_over_90: transit == null ? null : transit > 90,
    requested_refund_cents: dispute.requested_refund_cents, captured_amount_cents: dispute.captured_amount_cents,
  };
  const images = (await Promise.all([loadImage(dispute.cooler_photo_upload_id), loadImage(dispute.delivery_photo_upload_id)])).filter((x): x is NonNullable<typeof x> => !!x);
  const r = images.length
    ? await chatJson({ role: 'deep', schema: evidenceSchema, images, timeoutMs: REVIEW_TIMEOUT_MS, system: 'You help an admin triage a delivery quality dispute. Answer with JSON only. You never decide refunds; you summarize evidence.',
        user: `Customer complaint (${dispute.category}): ${dispute.description.slice(0, 1000)}\nVerified facts: ${JSON.stringify(facts)}\nImage 1 is the pickup cooler photo${images.length > 1 ? ', image 2 is the drop-off photo' : ''}. Compare them for packaging damage, leaks, missing items or signs of warming.\nReply: {"suggested_action":"refund|partial_refund|no_action|needs_more_info","confidence":0-1,"findings":[...]}` })
    : null;
  const decision_id = await logDecision({ feature: 'review_evidence', model: r?.model ?? primaryModel('deep'), source: r?.ok ? 'server' : 'fallback',
    status: r ? (r.ok ? 'ok' : r.status) : 'fallback', actor_id: adminId, subject_type: 'dispute', subject_id: dispute.id,
    input_summary: { category: dispute.category, photos: images.length }, output: { facts, model: r?.ok ? r.data : null }, latency_ms: r?.latency_ms,
    error: r && !r.ok ? r.error : images.length ? null : 'No readable photos on this order' });
  return { decision_id, kind: 'dispute', facts, recommendation: r?.ok ? r.data : null, source: r?.ok ? 'model' : 'deterministic', note: 'Advisory only. Refund amounts are set by an admin and paid through the existing refund flow.' };
}

export async function recentDecisions(limit = 50) {
  return asService((c) => many(c,
    `select id, feature, model, source, status, subject_type, subject_id, latency_ms, human_override, error, created_at from ai_decision_logs order by created_at desc limit $1`, [limit]));
}
