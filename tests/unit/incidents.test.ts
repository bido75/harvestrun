import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SEVERITY, flagsSubject, performanceFlagReason, responseDueAt, suspendsSubject, workerMetrics, type ReliabilityCounts,
} from '@/domain/incidents';

const none: ReliabilityCounts = { completed: 0, no_shows: 0, cancellations: 0, late: 0, customer_rating_sum: 0, customer_rating_count: 0, farmer_rating_sum: 0, farmer_rating_count: 0 };

describe('worker metrics', () => {
  it('derives 90-day rates and keeps them null when there is nothing to measure', () => {
    const m = workerMetrics(none);
    expect(m).toMatchObject({ completion_rate: null, on_time_arrival_rate: null, cancellation_rate: null, rating_avg: null, no_show_count_90d: 0 });
    const n = workerMetrics({ ...none, completed: 8, no_shows: 1, cancellations: 1, late: 2, customer_rating_sum: 18, customer_rating_count: 4, farmer_rating_sum: 5, farmer_rating_count: 1 });
    expect(n.completion_rate).toBe(0.8);
    expect(n.cancellation_rate).toBe(0.1);
    expect(n.on_time_arrival_rate).toBe(0.75);
    expect(n.customer_rating_avg).toBe(4.5);
    expect(n.farmer_rating_avg).toBe(5);
    expect(n.rating_avg).toBe(4.6);
    expect(n.rating_count).toBe(5);
  });
});

describe('performance review flag', () => {
  it('flags more than 2 no-shows in 90 days', () => {
    expect(performanceFlagReason(workerMetrics({ ...none, no_shows: 2 }))).toBeNull();
    expect(performanceFlagReason(workerMetrics({ ...none, no_shows: 3 }))).toBe('3 no-shows in the last 90 days');
  });
  it('flags an average below 4.0 once there are 5 ratings', () => {
    expect(performanceFlagReason(workerMetrics({ ...none, customer_rating_sum: 6, customer_rating_count: 2 }))).toBeNull();
    expect(performanceFlagReason(workerMetrics({ ...none, customer_rating_sum: 19, customer_rating_count: 5 }))).toBe('Average rating 3.80 is below 4.0');
    expect(performanceFlagReason(workerMetrics({ ...none, customer_rating_sum: 20, customer_rating_count: 5 }))).toBeNull();
  });
});

describe('incident severity and response times', () => {
  it('maps kinds to P1-P4 with the spec response windows', () => {
    expect(DEFAULT_SEVERITY.sos).toBe('P1');
    expect(DEFAULT_SEVERITY.theft).toBe('P2');
    expect(DEFAULT_SEVERITY.property_damage).toBe('P3');
    expect(DEFAULT_SEVERITY.other).toBe('P4');
    const t = new Date('2026-12-08T12:00:00Z');
    expect(responseDueAt(t, 'P1').toISOString()).toBe('2026-12-08T12:00:00.000Z');
    expect(responseDueAt(t, 'P2').toISOString()).toBe('2026-12-08T13:00:00.000Z');
    expect(responseDueAt(t, 'P3').toISOString()).toBe('2026-12-08T16:00:00.000Z');
    expect(responseDueAt(t, 'P4').toISOString()).toBe('2026-12-09T12:00:00.000Z');
  });
  it('suspends at once for fraud, theft, threats and tampering, and for safety/equipment only when severe', () => {
    for (const k of ['identity_fraud', 'theft', 'threat_violence', 'delivery_tampering'] as const) expect(suspendsSubject(k, 'P4')).toBe(true);
    expect(suspendsSubject('safety_violation', 'P2')).toBe(true);
    expect(suspendsSubject('safety_violation', 'P3')).toBe(false);
    expect(suspendsSubject('equipment_violation', 'P1')).toBe(true);
    expect(suspendsSubject('property_damage', 'P1')).toBe(false);
    expect(suspendsSubject('harassment', 'P2')).toBe(false);
  });
  it('flags fraud, safety and property-damage reports for review', () => {
    expect(flagsSubject('property_damage')).toBe(true);
    expect(flagsSubject('fraud')).toBe(true);
    expect(flagsSubject('weather')).toBe(false);
  });
});
