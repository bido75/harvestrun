// Cold-chain & label inspection of the pickup photo. The model only reports what it sees; this
// module turns that into a verdict. It never overrides the hard rules (≤ 40°F reading, photo
// required) which stay in guardrails.ts and the pickup service.
import { z } from 'zod';

export const inspectionSchema = z.object({
  approved: z.boolean(),
  confidence: z.number().min(0).max(1),
  detected_items: z.array(z.string().max(80)).max(20).default([]),
  warnings: z.array(z.string().max(200)).max(10).default([]),
});
export type Inspection = z.output<typeof inspectionSchema>;

/** Block only on a confident rejection; low confidence asks for a human look instead. */
export const BLOCK_CONFIDENCE = 0.75;
export const APPROVE_CONFIDENCE = 0.6;
export type Verdict = 'approved' | 'needs_review' | 'blocked' | 'unavailable';

export function verdictFor(r: Inspection | null): Verdict {
  if (!r) return 'unavailable';
  if (!r.approved && r.confidence >= BLOCK_CONFIDENCE) return 'blocked';
  if (r.approved && r.confidence >= APPROVE_CONFIDENCE && !r.warnings.length) return 'approved';
  return 'needs_review';
}

export function inspectionPrompt(o: { requires_cold_chain: boolean; has_meat: boolean; items: string[] }) {
  const checks = [
    o.requires_cold_chain ? '1. Is the food inside an insulated cooler or thermal bag (ice packs visible is a plus)?' : '1. Is the food in a clean bag, box or crate?',
    '2. Is the packaging sealed, with no visible leaks, tears or crushing?',
    o.has_meat ? '3. Is a processor / USDA inspection label visible and readable on the meat packages?' : '3. (No meat in this order; skip label checks.)',
  ];
  return [
    `You inspect a gig driver's pickup photo for a farm delivery. Ordered items: ${o.items.join(', ') || 'unknown'}.`,
    'Check:', ...checks,
    'Reply with JSON only: {"approved": boolean, "confidence": number 0-1, "detected_items": string[], "warnings": string[]}.',
    'Set approved=false if any applicable check clearly fails. If the photo is unclear, set approved=false with low confidence and say why in warnings.',
  ].join('\n');
}

/** Onboarding gear check: the insulated cooler / ice packs that unlock cold-chain gigs. An admin still approves. */
export function equipmentPrompt() {
  return [
    "You check a gig driver's onboarding photo of their cold-chain gear for a farm delivery app.",
    'Check:',
    '1. Is an insulated cooler, insulated delivery bag or refrigerated compartment clearly visible?',
    '2. Are ice packs, gel packs or a cooling unit visible (a plus, not required)?',
    '3. Does it look clean and undamaged (no cracks, mold or missing lid)?',
    'Reply with JSON only: {"approved": boolean, "confidence": number 0-1, "detected_items": string[], "warnings": string[]}.',
    'Set approved=false if there is no insulated container. If the photo is unclear, set approved=false with low confidence and say why in warnings.',
  ].join('\n');
}
