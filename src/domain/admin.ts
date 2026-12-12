// Admin & Compliance console rules (Module 7). Pure: RBAC matrix, step-up policy, reason codes,
// compliance expiry thresholds and the capability each expiring document controls.

export const ADMIN_SUB_ROLES = ['super_admin', 'compliance_officer', 'dispatch_ops', 'support_agent'] as const;
export type AdminSubRole = (typeof ADMIN_SUB_ROLES)[number];

export const SUB_ROLE_LABEL: Record<AdminSubRole, string> = {
  super_admin: 'Super Admin',
  compliance_officer: 'Compliance Officer',
  dispatch_ops: 'Dispatch Ops',
  support_agent: 'Support Agent',
};

export type AdminPermission =
  | 'console.view'
  | 'farms.review' | 'farms.capabilities' | 'farms.suspend'
  | 'workers.screen' | 'workers.fcra' | 'workers.gear'
  | 'compliance.run_watchdog' | 'compliance.legal'
  | 'dispatch.view' | 'dispatch.override' | 'safety.respond'
  | 'disputes.view' | 'disputes.resolve' | 'refunds.issue' | 'payouts.hold' | 'strikes.manage'
  | 'finance.view' | 'finance.commission'
  | 'users.view' | 'users.suspend'
  | 'audit.view' | 'team.manage'
  | 'marketing.read' | 'marketing.manage' | 'marketing.export';

const ALL: AdminPermission[] = [
  'console.view', 'farms.review', 'farms.capabilities', 'farms.suspend', 'workers.screen', 'workers.fcra', 'workers.gear',
  'compliance.run_watchdog', 'compliance.legal', 'dispatch.view', 'dispatch.override', 'safety.respond', 'disputes.view', 'disputes.resolve',
  'refunds.issue', 'payouts.hold', 'strikes.manage', 'finance.view', 'finance.commission', 'users.view', 'users.suspend',
  'audit.view', 'team.manage', 'marketing.read', 'marketing.manage', 'marketing.export',
];

export const ROLE_PERMISSIONS: Record<AdminSubRole, ReadonlySet<AdminPermission>> = {
  super_admin: new Set(ALL),
  compliance_officer: new Set<AdminPermission>([
    'console.view', 'farms.review', 'farms.capabilities', 'farms.suspend', 'workers.screen', 'workers.fcra', 'workers.gear',
    'compliance.run_watchdog', 'compliance.legal', 'users.view', 'audit.view', 'safety.respond',
    'marketing.read', 'marketing.manage', 'marketing.export',
  ]),
  dispatch_ops: new Set<AdminPermission>([
    'console.view', 'dispatch.view', 'dispatch.override', 'safety.respond', 'strikes.manage', 'users.view', 'disputes.view',
  ]),
  support_agent: new Set<AdminPermission>([
    'console.view', 'disputes.view', 'disputes.resolve', 'refunds.issue', 'payouts.hold', 'strikes.manage', 'users.view',
    'dispatch.view', 'finance.view', 'safety.respond',
    // Support takes "stop emailing me" calls, so it can see consent history and opt people out (not export).
    'marketing.read', 'marketing.manage',
  ]),
};

/** Actions that need a fresh re-authentication on this session (money, legal notices, access, bulk changes). */
export const STEP_UP_PERMISSIONS: ReadonlySet<AdminPermission> = new Set<AdminPermission>([
  'workers.fcra', 'refunds.issue', 'payouts.hold', 'finance.commission', 'users.suspend', 'team.manage', 'farms.suspend', 'compliance.legal',
  'marketing.export',
]);
export const STEP_UP_TTL_MINUTES = 10;

export function permissionsFor(subRoles: Iterable<string>): Set<AdminPermission> {
  const out = new Set<AdminPermission>();
  for (const r of subRoles) for (const p of ROLE_PERMISSIONS[r as AdminSubRole] ?? []) out.add(p);
  return out;
}

export function can(subRoles: Iterable<string>, permission: AdminPermission) {
  return permissionsFor(subRoles).has(permission);
}

export function stepUpFresh(stepUpAt: Date | string | null | undefined, now = Date.now()) {
  if (!stepUpAt) return false;
  const t = typeof stepUpAt === 'string' ? Date.parse(stepUpAt) : stepUpAt.getTime();
  return now - t <= STEP_UP_TTL_MINUTES * 60_000 && t <= now + 60_000;
}

// ---------------------------------------------------------------------------
// Reason codes (mandatory on rejections, overrides and financial adjustments)
// ---------------------------------------------------------------------------
export const REASON_CODES = {
  farm_doc_reject: ['document_illegible', 'document_expired', 'name_mismatch', 'inspection_number_invalid', 'wrong_document_type', 'suspected_fraud'],
  farm_doc_resubmit: ['document_illegible', 'missing_pages', 'expiry_date_missing', 'name_mismatch', 'inspection_number_invalid'],
  farm_capability: ['initial_approval', 'compliance_lapse', 'food_safety_incident', 'farm_request', 'document_renewed', 'investigation'],
  farm_suspend: ['food_safety_incident', 'suspected_fraud', 'regulatory_order', 'repeated_disputes', 'reinstated'],
  fcra: ['individualized_assessment_clear', 'conviction_job_related', 'recent_serious_offense', 'driving_record', 'candidate_dispute', 'information_corrected'],
  gear_reject: ['cooler_not_insulated', 'no_ice_packs_visible', 'photo_unclear', 'license_expired', 'license_unreadable', 'insurance_expired', 'insurance_name_mismatch', 'vin_mismatch',
    'id_unreadable', 'id_expired', 'id_name_mismatch', 'equipment_experience_insufficient'],
  dispatch_override: ['rural_gps_drift', 'driver_unresponsive', 'driver_request', 'farm_request', 'customer_request', 'weather', 'vehicle_breakdown', 'safety'],
  refund: ['missing_item', 'damaged', 'warm_item', 'weight_discrepancy', 'late_delivery', 'goodwill'],
  payout_hold: ['dispute_open', 'fraud_review', 'chargeback', 'compliance_lapse', 'resolved'],
  strike: ['no_show', 'late_pickup', 'cold_chain_breach', 'customer_complaint', 'unsafe_driving', 'cleared_on_review'],
  commission: ['launch_promo', 'volume_tier', 'partnership', 'correction'],
  user_suspend: ['fraud', 'safety', 'policy_violation', 'reinstated'],
  legal_policy: ['counsel_approved', 'policy_change', 'regulatory_change', 'correction'],
  incident_severity: ['initial_triage', 'escalated', 'de_escalated', 'duplicate', 'correction'],
  litigation_hold: ['legal_request', 'insurance_claim', 'police_report', 'investigation', 'released_by_counsel', 'no_claim_expected'],
  review_flag: ['reviewed_ok', 'coaching_done', 'rating_dispute_upheld', 'manual_flag'],
  pricing_weather: ['severe_weather_alert', 'heavy_rain', 'snow_ice', 'extreme_heat', 'flooding_road_closures', 'conditions_cleared', 'correction'],
} as const;
export type ReasonGroup = keyof typeof REASON_CODES;
export const isReason = (group: ReasonGroup, code: string) => (REASON_CODES[group] as readonly string[]).includes(code);

/** Templated notes for "request resubmission" and photo retakes, so farmers and workers get clear instructions. */
export const RESUBMIT_TEMPLATES: Record<string, string> = {
  document_illegible: 'We could not read the document. Upload a clear, well-lit scan or PDF showing every corner.',
  missing_pages: 'Some pages are missing. Upload the complete document, including the signature page.',
  expiry_date_missing: 'We need the expiry date. Upload the page that shows the effective and expiry dates.',
  name_mismatch: 'The name on the document does not match your farm. Upload a document issued to the farm on file, or update the farm name.',
  inspection_number_invalid: 'The establishment / inspection number did not verify. Check the number on the certificate and resubmit.',
};
export const RETAKE_TEMPLATES: Record<string, string> = {
  cooler_not_insulated: 'We could not confirm an insulated cooler. Retake the photo with the lid open so the insulated walls are visible.',
  no_ice_packs_visible: 'Show the ice packs or gel packs inside the cooler in the photo.',
  photo_unclear: 'The photo was too dark or blurry. Retake it in good light, holding the phone steady.',
  license_expired: 'Your driver\'s licence on file has expired. Upload your renewed licence.',
  license_unreadable: 'We could not read your licence. Retake the photo flat, with no glare.',
  insurance_expired: 'Your auto insurance card has expired. Upload your current policy card.',
  insurance_name_mismatch: 'The insurance policy must list you as a driver. Upload a card or declarations page that shows your name.',
  vin_mismatch: 'The vehicle on the insurance does not match the VIN you verified. Upload the policy for the vehicle you drive.',
  id_unreadable: 'We could not read your ID. Retake the photo flat, with no glare, showing all four corners.',
  id_expired: 'That ID has expired. Upload a current government-issued photo ID.',
  id_name_mismatch: 'The name on the ID must match your legal name on HarvestRun. Upload an ID in your name or update your legal name.',
  equipment_experience_insufficient: 'Equipment gigs need documented operating experience. Add details (machines, years, any certification) and request again.',
};

// ---------------------------------------------------------------------------
// Compliance watchdog: reminders and capability-specific auto-revocation
// ---------------------------------------------------------------------------
export const REMINDER_THRESHOLDS = [30, 14, 3] as const;
export const COOLER_RECHECK_DAYS = 365;
/** Bulk cooler approvals only for on-device / server Gemma results at or above this confidence. */
export const BULK_APPROVE_CONFIDENCE = 0.9;

export function daysUntil(expiresOn: string | Date, today: Date = new Date()) {
  const e = typeof expiresOn === 'string' ? new Date(`${expiresOn.slice(0, 10)}T00:00:00Z`) : new Date(Date.UTC(expiresOn.getUTCFullYear(), expiresOn.getUTCMonth(), expiresOn.getUTCDate()));
  const t = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  return Math.round((e.getTime() - t) / 86_400_000);
}

/**
 * The reminder to send today: the smallest threshold already reached (so a missed cron run still sends
 * one, and a 10-days-left item gets the 14-day reminder, not 30 and 14 together). Null once expired.
 */
export function reminderThreshold(daysLeft: number): (typeof REMINDER_THRESHOLDS)[number] | null {
  if (daysLeft < 0) return null;
  let hit: (typeof REMINDER_THRESHOLDS)[number] | null = null;
  for (const t of REMINDER_THRESHOLDS) if (daysLeft <= t) hit = t;
  return hit;
}

/** A document is expired the day after its expiry date (it is valid through that date). */
export const isExpired = (expiresOn: string | Date | null | undefined, today: Date = new Date()) => expiresOn != null && daysUntil(expiresOn, today) < 0;

export type FarmCapability = 'can_sell_produce' | 'can_sell_meat' | 'can_post_labor_shifts';
export const FARM_CAPABILITIES: FarmCapability[] = ['can_sell_produce', 'can_sell_meat', 'can_post_labor_shifts'];

/** Which farm capability lapses when a document of this type expires. Liability insurance covers everything. */
export function capabilitiesForDoc(docType: string): FarmCapability[] {
  switch (docType) {
    case 'usda_grant_of_inspection':
    case 'state_meat_inspection':
      return ['can_sell_meat'];
    case 'fsma_attestation':
      return ['can_sell_produce'];
    case 'wps_attestation':
      return ['can_post_labor_shifts'];
    case 'liability_insurance':
      return ['can_sell_produce', 'can_sell_meat', 'can_post_labor_shifts'];
    default:
      return [];
  }
}

export const DOC_LABEL: Record<string, string> = {
  usda_grant_of_inspection: 'USDA FSIS Grant of Inspection',
  state_meat_inspection: 'State meat certificate',
  fsma_attestation: 'FDA FSMA produce attestation',
  wps_attestation: 'EPA Worker Protection Standard',
  liability_insurance: 'Liability insurance',
  cold_storage: 'Cold storage',
  other: 'Other',
};

// ---------------------------------------------------------------------------
// FCRA adverse action
// ---------------------------------------------------------------------------
/** Checkr's default waiting period between the pre-adverse and the final adverse action notice. */
export const FCRA_WAITING_DAYS = 7;

export type FcraStage = 'none' | 'assessment' | 'pre_adverse_sent' | 'adverse_sent' | 'cleared' | 'cancelled';

export interface Assessment {
  /** EEOC Green factors: nature/gravity of the offense, time elapsed, nature of the job. */
  nature_gravity: string;
  time_elapsed: string;
  job_relevance: string;
  mitigating_evidence?: string | null;
  notes?: string | null;
}

export function fcraNext(stage: FcraStage, action: 'assess' | 'pre_adverse' | 'final_adverse' | 'clear' | 'cancel', p: { preAdverseAt?: Date | string | null; now?: number } = {}): string | null {
  const now = p.now ?? Date.now();
  switch (action) {
    case 'assess':
      return ['none', 'assessment', 'pre_adverse_sent'].includes(stage) ? null : 'This case is already closed';
    case 'pre_adverse':
      return stage === 'assessment' ? null : 'Record the individualized assessment before sending a pre-adverse action notice';
    case 'final_adverse': {
      if (stage !== 'pre_adverse_sent') return 'Send the pre-adverse action notice first';
      const at = p.preAdverseAt ? new Date(p.preAdverseAt).getTime() : NaN;
      if (!Number.isFinite(at) || now - at < FCRA_WAITING_DAYS * 86_400_000) {
        return `The candidate has ${FCRA_WAITING_DAYS} days to respond to the pre-adverse notice before a final decision`;
      }
      return null;
    }
    case 'clear':
      return ['none', 'assessment', 'pre_adverse_sent'].includes(stage) ? null : 'This case is already closed';
    case 'cancel':
      return stage === 'pre_adverse_sent' ? null : 'Only a pending pre-adverse action can be cancelled';
  }
}

// ---------------------------------------------------------------------------
// Dispatch SLA warnings
// ---------------------------------------------------------------------------
export const SLA = {
  /** Driver on an active gig whose GPS has not updated for this long. */
  stalledGpsMinutes: 5,
  /** Open shift starting within this window counts as urgent. */
  urgentShiftHours: 2,
} as const;

export function slaWarnings(o: { status: string; prep_alerted_at?: string | null; driver_id?: string | null; location_updated_at?: string | null; is_online?: boolean | null }, now = Date.now()): string[] {
  const out: string[] = [];
  if (o.prep_alerted_at && ['pending', 'preparing'].includes(o.status)) out.push('late_prep');
  if (o.driver_id && ['ready_for_pickup', 'in_transit', 'preparing', 'pending'].includes(o.status)) {
    const t = o.location_updated_at ? Date.parse(o.location_updated_at) : NaN;
    if (!Number.isFinite(t) || now - t > SLA.stalledGpsMinutes * 60_000) out.push('stalled_gps');
  }
  return out;
}
