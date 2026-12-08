// Reputation monitoring and P1-P4 incident response: pure rules, shared by the API, the watchdog and the tests.

// --- Performance watchdog ------------------------------------------------------------------------------

export const PERFORMANCE = {
  windowDays: 90,
  /** Spec: flag for review when the average rating drops below 4.0... */
  minRating: 4.0,
  /** ...counted only once there are enough ratings for one bad night not to flag a new worker. */
  minRatingsForFlag: 5,
  /** Spec: flag when no-shows in 90 days exceed 2. */
  maxNoShows90d: 2,
} as const;

export interface ReliabilityCounts {
  completed: number;
  no_shows: number;
  cancellations: number;
  late: number;
  customer_rating_sum: number;
  customer_rating_count: number;
  farmer_rating_sum: number;
  farmer_rating_count: number;
}

export interface WorkerMetrics {
  completion_rate: number | null;
  on_time_arrival_rate: number | null;
  cancellation_rate: number | null;
  customer_rating_avg: number | null;
  farmer_rating_avg: number | null;
  /** Both sides together, used for the review flag. */
  rating_avg: number | null;
  rating_count: number;
  no_show_count_90d: number;
}

const ratio = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 1000) / 1000 : null);
const avg = (sum: number, n: number) => (n > 0 ? Math.round((sum / n) * 100) / 100 : null);

/** 90-day rates from raw counts. Rates are null (not 0 or 1) when there is nothing to measure yet. */
export function workerMetrics(c: ReliabilityCounts): WorkerMetrics {
  const accepted = c.completed + c.no_shows + c.cancellations;
  const ratingCount = c.customer_rating_count + c.farmer_rating_count;
  return {
    completion_rate: ratio(c.completed, accepted),
    on_time_arrival_rate: ratio(Math.max(0, c.completed - c.late), c.completed),
    cancellation_rate: ratio(c.cancellations, accepted),
    customer_rating_avg: avg(c.customer_rating_sum, c.customer_rating_count),
    farmer_rating_avg: avg(c.farmer_rating_sum, c.farmer_rating_count),
    rating_avg: avg(c.customer_rating_sum + c.farmer_rating_sum, ratingCount),
    rating_count: ratingCount,
    no_show_count_90d: c.no_shows,
  };
}

/** Why the worker's profile needs a review, or null. A flag costs Trusted Worker status, never Tier 2. */
export function performanceFlagReason(m: WorkerMetrics): string | null {
  if (m.no_show_count_90d > PERFORMANCE.maxNoShows90d) return `${m.no_show_count_90d} no-shows in the last ${PERFORMANCE.windowDays} days`;
  if (m.rating_avg != null && m.rating_count >= PERFORMANCE.minRatingsForFlag && m.rating_avg < PERFORMANCE.minRating) {
    return `Average rating ${m.rating_avg.toFixed(2)} is below ${PERFORMANCE.minRating.toFixed(1)}`;
  }
  return null;
}

// --- Incidents -----------------------------------------------------------------------------------------

export const INCIDENT_KINDS = [
  'sos', 'injury', 'harassment', 'vehicle', 'animal', 'weather', 'other',
  'identity_fraud', 'fraud', 'theft', 'threat_violence', 'delivery_tampering', 'safety_violation', 'equipment_violation', 'property_damage',
] as const;
export type IncidentKind = (typeof INCIDENT_KINDS)[number];

/** Kinds a person can report about someone else (the subject) from an order or shift. */
export const REPORTABLE_KINDS = ['harassment', 'identity_fraud', 'fraud', 'theft', 'threat_violence', 'delivery_tampering', 'safety_violation',
  'equipment_violation', 'property_damage', 'other'] as const satisfies readonly IncidentKind[];

export const SEVERITIES = ['P1', 'P2', 'P3', 'P4'] as const;
export type Severity = (typeof SEVERITIES)[number];

/** Spec: P1 immediate, P2 < 1 hour, P3 < 4 hours, P4 < 24 hours. */
export const RESPONSE_MINUTES: Record<Severity, number> = { P1: 0, P2: 60, P3: 240, P4: 1440 };

export const DEFAULT_SEVERITY: Record<IncidentKind, Severity> = {
  sos: 'P1', injury: 'P1', threat_violence: 'P1',
  harassment: 'P2', identity_fraud: 'P2', fraud: 'P2', theft: 'P2', delivery_tampering: 'P2', safety_violation: 'P2', equipment_violation: 'P2',
  vehicle: 'P3', animal: 'P3', property_damage: 'P3',
  weather: 'P4', other: 'P4',
};

export function responseDueAt(createdAt: Date, severity: Severity): Date {
  return new Date(createdAt.getTime() + RESPONSE_MINUTES[severity] * 60_000);
}

/** Spec: identity fraud, theft, threats/violence and tampering suspend at once; safety/equipment only when severe (P1/P2). */
const ALWAYS_SUSPEND: readonly IncidentKind[] = ['identity_fraud', 'theft', 'threat_violence', 'delivery_tampering'];
const SUSPEND_WHEN_SEVERE: readonly IncidentKind[] = ['safety_violation', 'equipment_violation'];

export function suspendsSubject(kind: IncidentKind, severity: Severity): boolean {
  return ALWAYS_SUSPEND.includes(kind) || (SUSPEND_WHEN_SEVERE.includes(kind) && (severity === 'P1' || severity === 'P2'));
}

/** Spec: fraud, safety and property-damage reports flag the subject's profile for review. */
const FLAG_KINDS: readonly IncidentKind[] = ['identity_fraud', 'fraud', 'theft', 'threat_violence', 'delivery_tampering', 'safety_violation', 'equipment_violation', 'property_damage'];
export function flagsSubject(kind: IncidentKind): boolean {
  return FLAG_KINDS.includes(kind);
}

/** What a snapshot captures, in order. Each part is stored with its own SHA-256 so tampering is detectable. */
export const EVIDENCE_PARTS = ['order', 'shift', 'gps', 'messages', 'photos', 'verification'] as const;
export type EvidencePart = (typeof EVIDENCE_PARTS)[number];
