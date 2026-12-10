// Zero-touch pickup: the farmer's finalized manifest, Gemma's photo cross-check against it, the
// manual checklist used when no model answers, and the food-handling boundary for gig workers.
// Pure, no I/O: shared by the server, the app and the tests.
import { z } from 'zod';
import { MAX_COLD_CHAIN_TEMP_F } from './guardrails';
import type { CutSheet } from './livestock';

/** What the farmer sealed and logged. The courier sees this read-only after scanning the QR. */
export interface PickupManifest {
  order_id: string;
  order_number: number;
  /** Text the farm writes or prints on every package, e.g. "ORD-104". */
  order_label: string;
  farm_name: string;
  ear_tags: string[];
  lines: { name: string; emoji: string | null; quantity: number; unit: string; final_weight_lbs: number | null; ear_tag: string | null; cut_sheet: CutSheet | null }[];
  /** Sum of the weighed lines (dressed weight for butchered animals). Null when nothing is sold by weight. */
  final_weight_lbs: number | null;
  package_count: number;
  farmer_verified_temp_f: number | null;
  requires_cold_chain: boolean;
  max_temp_f: number;
  live_animal: boolean;
  customer_drop_off_notes: string | null;
  finalized_at: string;
}

export const orderLabel = (orderNumber: number) => `ORD-${orderNumber}`;

export const MAX_PACKAGES = 200;

/** Farmer-side checks before the QR is minted. Returns an error message or null. */
export function checkFinalization(p: { requires_cold_chain: boolean; live_animal: boolean; package_count: number | null | undefined; farmer_verified_temp_f: number | null | undefined }): string | null {
  if (p.package_count == null || !Number.isInteger(p.package_count) || p.package_count < 1 || p.package_count > MAX_PACKAGES) {
    return p.live_animal ? 'Enter how many animals are going on the trailer' : 'Enter how many sealed packages are going out';
  }
  if (p.requires_cold_chain) {
    if (p.farmer_verified_temp_f == null || Number.isNaN(p.farmer_verified_temp_f)) return 'Log the cold-storage holding temperature before generating the pickup QR';
    if (p.farmer_verified_temp_f > MAX_COLD_CHAIN_TEMP_F) {
      return `Holding temperature is ${p.farmer_verified_temp_f}°F. Chill the packages to ${MAX_COLD_CHAIN_TEMP_F}°F or below before handing them to a courier.`;
    }
  }
  return null;
}

/** Reads a number typed on a phone keypad: trims spaces and accepts a decimal comma ("36,5"). Blank or junk is NaN. */
export function parseKeypadNumber(s: string | null | undefined): number {
  const t = (s ?? '').trim().replace(',', '.');
  return t === '' ? NaN : Number(t);
}

/**
 * Keeps only what a number field can hold as the farmer types. Web browsers ignore the mobile
 * keypad hint, so letters, units or the order label could end up in the box and keep the button off.
 */
export function keypadInput(v: string, decimal = true): string {
  if (!decimal) return v.replace(/\D/g, '');
  const t = v.replace(/[^0-9.,]/g, '');
  const i = t.search(/[.,]/);
  return i < 0 ? t : t.slice(0, i + 1) + t.slice(i + 1).replace(/[.,]/g, '');
}

/**
 * What the farmer still has to fill in before "Mark Ready & Generate Pickup QR" can be pressed, in
 * the order the fields appear on the card. Empty when the order can be finalized. Shown under the
 * button so a greyed-out button always says why.
 */
export function finalizeBlockers(p: {
  live_animal: boolean;
  requires_cold_chain: boolean;
  /** Weighed lines: label for the message and what was typed. */
  weighed: { label: string; value: string | undefined }[];
  packages: string;
  hold_temp_f: string;
}): string[] {
  const out: string[] = [];
  for (const w of p.weighed) if (!(parseKeypadNumber(w.value) > 0)) out.push(`Enter the final weight for ${w.label}`);
  const n = parseKeypadNumber(p.packages);
  if (!(Number.isInteger(n) && n >= 1 && n <= MAX_PACKAGES)) {
    out.push(p.live_animal ? 'Enter how many animals are going out' : 'Enter how many sealed packages are going out');
  }
  if (p.requires_cold_chain) {
    const t = parseKeypadNumber(p.hold_temp_f);
    if (Number.isNaN(t)) out.push('Log the cold-storage holding temperature (°F)');
    else if (t > MAX_COLD_CHAIN_TEMP_F) out.push(`Chill to ${MAX_COLD_CHAIN_TEMP_F}°F or below before pickup`);
  }
  return out;
}

// --- Gemma cross-check -----------------------------------------------------------------------

/** What Gemma 4 E2B returns for the one pickup photo. The app recomputes the verdict from these fields. */
export const crossCheckSchema = z.object({
  manifest_match: z.boolean(),
  ocr_tag_matched: z.boolean(),
  detected_package_count: z.number().int().min(0).max(MAX_PACKAGES),
  cooler_and_ice_verified: z.boolean(),
  seal_intact: z.boolean(),
  confidence: z.number().min(0).max(1),
  discrepancies: z.array(z.string().max(200)).max(10).default([]),
  /** Label text the model read, if any. Lets the app catch "label reads ORD-105" itself. */
  label_text: z.string().max(200).nullish(),
});
export type CrossCheck = z.output<typeof crossCheckSchema>;

/** Confirm Match & Start Transit unlocks on a full match at this confidence or above. */
export const MATCH_CONFIDENCE = 0.9;
/** A mismatch blocks the pickup at this confidence or above; below it, the manual checklist decides. */
export const MISMATCH_CONFIDENCE = 0.75;

export type CheckKey = 'label' | 'count' | 'seal' | 'cooler';
export interface CheckRow { key: CheckKey; label: string; ok: boolean | null; detail: string | null }
export type CrossCheckVerdict = 'match' | 'mismatch' | 'unsure' | 'unavailable';

/** The checks that apply to this manifest, in display order. */
export function applicableChecks(m: Pick<PickupManifest, 'live_animal' | 'requires_cold_chain' | 'package_count' | 'ear_tags' | 'order_label'>): { key: CheckKey; label: string }[] {
  const tag = m.ear_tags.length ? `Tag ${m.ear_tags.map((t) => `#${t}`).join(', ')}` : m.order_label;
  const rows: { key: CheckKey; label: string }[] = [
    { key: 'label', label: m.live_animal ? `Ear tag matches (${tag})` : `Label/Tag matches (${tag})` },
    { key: 'count', label: m.live_animal ? `${m.package_count} animal${m.package_count === 1 ? '' : 's'} loaded` : `${m.package_count} sealed package${m.package_count === 1 ? '' : 's'}` },
  ];
  if (!m.live_animal) rows.push({ key: 'seal', label: 'Tamper-evident seals intact' });
  if (m.requires_cold_chain) rows.push({ key: 'cooler', label: 'Insulated cooler + ice packs' });
  return rows;
}

/** "ORD-104" → a pattern that also accepts "ord 104" / "ORD104" / "#ORD-104" but not "ORD-1040". */
function labelPattern(label: string) {
  const parts = label.toUpperCase().match(/[A-Z]+|[0-9]+/g) ?? [];
  if (!parts.length) return null;
  return new RegExp(`(?<![A-Z0-9])${parts.join('[\\s\\-#:._/]*')}(?![0-9])`, 'i');
}

/** True when the label text names this order or one of its ear tags. */
export function labelMatches(text: string, m: Pick<PickupManifest, 'order_label' | 'order_number' | 'ear_tags'>) {
  const t = text.toUpperCase();
  return [m.order_label, ...m.ear_tags].some((w) => !!labelPattern(w)?.test(t));
}

/**
 * Turn the model's raw answer into per-check rows and a verdict. The model's own `manifest_match`
 * is not trusted on its own: every field is compared with the manifest here.
 */
export function crossCheckVerdict(r: CrossCheck | null, m: PickupManifest): { verdict: CrossCheckVerdict; checks: CheckRow[]; discrepancies: string[] } {
  const rows = applicableChecks(m);
  if (!r) return { verdict: 'unavailable', checks: rows.map((x) => ({ ...x, ok: null, detail: null })), discrepancies: [] };
  const tagText = m.ear_tags.length ? m.ear_tags.map((t) => `#${t}`).join(' / ') : m.order_label;
  const textSays = r.label_text?.trim() ? labelMatches(r.label_text, m) : null;
  // Label text that names a different order beats the model's "matched"; text that names ours beats its "not matched".
  const labelOk = textSays ?? r.ocr_tag_matched;
  const checks: CheckRow[] = rows.map((x) => {
    switch (x.key) {
      case 'label':
        return { ...x, ok: labelOk, detail: labelOk ? null : r.label_text?.trim() ? `Label reads "${r.label_text.trim()}", expected ${tagText}` : `Could not match the label to ${tagText}` };
      case 'count': {
        const ok = r.detected_package_count === m.package_count;
        const what = m.live_animal ? 'animal' : 'sealed package';
        return { ...x, ok, detail: ok ? null : `QR says ${m.package_count} ${what}${m.package_count === 1 ? '' : 's'} but ${r.detected_package_count} ${r.detected_package_count === 1 ? 'is' : 'are'} in the photo` };
      }
      case 'seal':
        return { ...x, ok: r.seal_intact, detail: r.seal_intact ? null : 'A seal looks broken, open or leaking' };
      case 'cooler':
        return { ...x, ok: r.cooler_and_ice_verified, detail: r.cooler_and_ice_verified ? null : 'No insulated cooler with ice packs in the photo' };
    }
  });
  const failed = checks.filter((c) => c.ok === false);
  const discrepancies = [...failed.map((c) => c.detail!), ...r.discrepancies.filter((d) => d.trim())].slice(0, 10);
  let verdict: CrossCheckVerdict;
  if (!failed.length && r.manifest_match && r.confidence >= MATCH_CONFIDENCE) verdict = 'match';
  else if (failed.length && r.confidence >= MISMATCH_CONFIDENCE) verdict = 'mismatch';
  else verdict = 'unsure';
  return { verdict, checks, discrepancies };
}

/** Prompt for Gemma 4 E2B: the expected state from the QR goes straight into the context. */
export function crossCheckPrompt(m: PickupManifest) {
  const expectTag = m.ear_tags.length ? `ear tag ${m.ear_tags.map((t) => `#${t}`).join(', ')} or order label ${m.order_label}` : `order label ${m.order_label}`;
  const lines = [
    `You verify a courier's pickup photo against the farm's sealed manifest for order ${m.order_label} from ${m.farm_name}.`,
    'Expected (from the farm\'s signed pickup QR):',
    `- Label: ${expectTag}`,
    m.live_animal ? `- ${m.package_count} live animal(s) secured in a stock crate or trailer` : `- ${m.package_count} sealed package(s)`,
    m.final_weight_lbs != null ? `- Total weight ${m.final_weight_lbs} lb (weighed by the farm; do not estimate it)` : null,
    m.requires_cold_chain ? `- Cold chain: packages inside an open insulated cooler with ice packs or gel liners (farm logged ${m.farmer_verified_temp_f}°F, limit ${m.max_temp_f}°F)` : '- No cooler required',
    `- Contents: ${m.lines.map((l) => `${l.name} x${l.quantity}`).join(', ') || 'unknown'}`,
    'From the photo:',
    `1. Read the printed or written label (OCR). Put the exact text you read in label_text. ocr_tag_matched = it shows ${expectTag}.`,
    m.live_animal ? '2. Count the animals you can see. Put it in detected_package_count.' : '2. Count the sealed packages you can see. Put it in detected_package_count.',
    m.live_animal ? '3. Set seal_intact = true (live animals have no seal).' : '3. seal_intact = every visible tamper-evident seal is closed, with no tear, leak or open bag.',
    m.requires_cold_chain ? '4. cooler_and_ice_verified = insulated cooler walls AND ice packs/gel liners are visible.' : '4. Set cooler_and_ice_verified = true (no cooler needed).',
    'Reply with JSON only: {"manifest_match": boolean, "ocr_tag_matched": boolean, "detected_package_count": integer, "cooler_and_ice_verified": boolean, "seal_intact": boolean, "confidence": number 0-1, "discrepancies": string[], "label_text": string}.',
    'manifest_match is true only if every check passes. List each problem in discrepancies. If the photo is unclear, give a low confidence and say why.',
  ];
  return lines.filter((l): l is string => l !== null).join('\n');
}

// --- Manual cross-check (no model, or the model is unsure) ----------------------------------

export const manualChecksSchema = z.partialRecord(z.enum(['label', 'count', 'seal', 'cooler']), z.boolean());
export type ManualChecks = z.output<typeof manualChecksSchema>;

/** Returns the first unticked check, or null when the courier confirmed every applicable one. */
export function missingManualCheck(checks: ManualChecks | null | undefined, m: PickupManifest): string | null {
  for (const c of applicableChecks(m)) if (checks?.[c.key] !== true) return c.label;
  return null;
}

// --- Handling boundary ------------------------------------------------------------------------

/**
 * Delivery couriers never unseal, weigh or touch the food. A gig worker may handle unwrapped produce,
 * log crates or pack only while clocked into a farm shift (Farm Labor or Pick & Deliver) with Farm
 * Labor approval, under the farm's supervision.
 */
export function handlingBlockReason(p: { farm_labor_approved: boolean; clock_in_at: string | Date | null; clock_out_at: string | Date | null; shift_status: string | null }): string | null {
  if (!p.farm_labor_approved) return 'Only workers with Farm Labor approval may handle or pack food. Delivery couriers keep packages sealed.';
  if (!p.clock_in_at || p.shift_status !== 'in_progress') return 'Clock in to your farm shift before handling, picking or packing food.';
  if (p.clock_out_at) return 'You are clocked out of this shift. Food handling ended with the shift.';
  return null;
}
