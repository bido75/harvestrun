// Onboarding cooler pre-screen verdicts. (The pickup photo is cross-checked against the sealed
// manifest in domain/pickup.ts.) The model only reports what it sees; this module turns that into
// a verdict and never overrides the hard rules in guardrails.ts.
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
