import { describe, expect, it } from 'vitest';
import {
  can, capabilitiesForDoc, daysUntil, fcraNext, isExpired, isReason, permissionsFor, reminderThreshold, slaWarnings, STEP_UP_PERMISSIONS, stepUpFresh,
} from '@/domain/admin';

describe('admin RBAC (Module 7)', () => {
  it('maps sub-roles to permissions', () => {
    expect(can(['super_admin'], 'team.manage')).toBe(true);
    expect(can(['compliance_officer'], 'workers.fcra')).toBe(true);
    expect(can(['compliance_officer'], 'refunds.issue')).toBe(false);
    expect(can(['dispatch_ops'], 'dispatch.override')).toBe(true);
    expect(can(['dispatch_ops'], 'finance.view')).toBe(false);
    expect(can(['support_agent'], 'refunds.issue')).toBe(true);
    expect(can(['support_agent'], 'finance.commission')).toBe(false);
    expect(can([], 'console.view')).toBe(false);
    expect(can(['nonsense'], 'console.view')).toBe(false);
    expect(permissionsFor(['dispatch_ops', 'support_agent']).has('refunds.issue')).toBe(true);
  });
  it('requires step-up for money, legal notices and access changes', () => {
    for (const p of ['refunds.issue', 'payouts.hold', 'workers.fcra', 'finance.commission', 'team.manage'] as const) expect(STEP_UP_PERMISSIONS.has(p)).toBe(true);
    expect(STEP_UP_PERMISSIONS.has('dispatch.view')).toBe(false);
    const now = Date.parse('2026-12-07T12:00:00Z');
    expect(stepUpFresh(null, now)).toBe(false);
    expect(stepUpFresh(new Date(now - 9 * 60_000), now)).toBe(true);
    expect(stepUpFresh(new Date(now - 11 * 60_000), now)).toBe(false);
  });
  it('validates reason codes per group', () => {
    expect(isReason('dispatch_override', 'rural_gps_drift')).toBe(true);
    expect(isReason('dispatch_override', 'because')).toBe(false);
  });
});

describe('compliance watchdog rules', () => {
  const today = new Date('2026-12-07T15:00:00Z');
  it('counts whole days to an expiry date', () => {
    expect(daysUntil('2026-12-07', today)).toBe(0);
    expect(daysUntil('2027-01-06', today)).toBe(30);
    expect(daysUntil('2026-12-06', today)).toBe(-1);
    expect(isExpired('2026-12-07', today)).toBe(false); // valid through its expiry date
    expect(isExpired('2026-12-06', today)).toBe(true);
    expect(isExpired(null, today)).toBe(false);
  });
  it('picks the smallest reached reminder threshold', () => {
    expect(reminderThreshold(45)).toBeNull();
    expect(reminderThreshold(30)).toBe(30);
    expect(reminderThreshold(20)).toBe(30);
    expect(reminderThreshold(14)).toBe(14);
    expect(reminderThreshold(10)).toBe(14);
    expect(reminderThreshold(3)).toBe(3);
    expect(reminderThreshold(0)).toBe(3);
    expect(reminderThreshold(-1)).toBeNull();
  });
  it('revokes only the capability a document covers', () => {
    expect(capabilitiesForDoc('usda_grant_of_inspection')).toEqual(['can_sell_meat']);
    expect(capabilitiesForDoc('state_meat_inspection')).toEqual(['can_sell_meat']);
    expect(capabilitiesForDoc('fsma_attestation')).toEqual(['can_sell_produce']);
    expect(capabilitiesForDoc('wps_attestation')).toEqual(['can_post_labor_shifts']);
    expect(capabilitiesForDoc('liability_insurance')).toEqual(['can_sell_produce', 'can_sell_meat', 'can_post_labor_shifts']);
    expect(capabilitiesForDoc('cold_storage')).toEqual([]);
  });
});

describe('FCRA workflow', () => {
  const now = Date.parse('2026-12-07T12:00:00Z');
  it('needs an assessment before the pre-adverse notice', () => {
    expect(fcraNext('none', 'pre_adverse')).toMatch(/assessment/);
    expect(fcraNext('assessment', 'pre_adverse')).toBeNull();
  });
  it('enforces the waiting period before a final adverse action', () => {
    expect(fcraNext('assessment', 'final_adverse', { now })).toMatch(/pre-adverse/);
    expect(fcraNext('pre_adverse_sent', 'final_adverse', { preAdverseAt: new Date(now - 6 * 86_400_000), now })).toMatch(/7 days/);
    expect(fcraNext('pre_adverse_sent', 'final_adverse', { preAdverseAt: new Date(now - 7 * 86_400_000), now })).toBeNull();
  });
  it('closes cases once decided', () => {
    expect(fcraNext('adverse_sent', 'clear')).toMatch(/closed/);
    expect(fcraNext('cleared', 'assess')).toMatch(/closed/);
    expect(fcraNext('pre_adverse_sent', 'cancel')).toBeNull();
  });
});

describe('dispatch SLA warnings', () => {
  const now = Date.parse('2026-12-07T12:00:00Z');
  it('flags late prep and stalled driver GPS', () => {
    expect(slaWarnings({ status: 'preparing', prep_alerted_at: '2026-12-07T11:50:00Z' }, now)).toEqual(['late_prep']);
    expect(slaWarnings({ status: 'in_transit', driver_id: 'd', location_updated_at: '2026-12-07T11:50:00Z' }, now)).toEqual(['stalled_gps']);
    expect(slaWarnings({ status: 'in_transit', driver_id: 'd', location_updated_at: '2026-12-07T11:58:00Z' }, now)).toEqual([]);
    expect(slaWarnings({ status: 'delivered', driver_id: 'd', location_updated_at: null }, now)).toEqual([]);
  });
});
