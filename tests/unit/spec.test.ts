// Pure rules added for MASTER_SPEC: VIN checks, 1099 thresholds.
import { describe, expect, it } from 'vitest';
import { cancellationFee } from '@/domain/cancellation';
import { evaluateLoop, MAX_COLD_CHAIN_TRANSIT_MIN, perishabilityRank, sequence } from '@/domain/ai/dispatch-plan';
import { orderSplit, quoteOrder } from '@/domain/pricing';
import { priceSubstitution } from '@/domain/substitution';
import { taxSummary } from '@/domain/tax';
import { zipFrom } from '@/server/providers/tax';
import { allowedTypesForBodyClass, matchVehicle, vinProblem } from '@/domain/vehicle';

describe('VIN validation', () => {
  it('accepts a valid VIN and rejects typos and banned letters', () => {
    expect(vinProblem('1HGCM82633A004352')).toBeNull();
    expect(vinProblem('1hgcm8-2633a004352')).toBeNull();
    expect(vinProblem('1HGCM82633A004353')).toMatch(/check-digit/);
    expect(vinProblem('1HGCM82633A00435')).toMatch(/17/);
    expect(vinProblem('1HGCM82633AO04352')).toMatch(/no I, O or Q/);
  });

  it('maps NHTSA body classes to vehicle types', () => {
    expect(allowedTypesForBodyClass('Pickup')).toEqual(['pickup_truck']);
    expect(allowedTypesForBodyClass('Sport Utility Vehicle (SUV)/Multi-Purpose Vehicle (MPV)')).toEqual(['suv']);
    expect(allowedTypesForBodyClass('Cargo Van')).toContain('refrigerated_van');
    expect(matchVehicle('suv', 'Sedan/Saloon').verified).toBe(false);
    expect(matchVehicle('sedan', 'Sedan/Saloon').verified).toBe(true);
    expect(matchVehicle('suv', null).verified).toBe(false);
  });
});

describe('1099 thresholds', () => {
  it('uses $2,000 for 1099-NEC from 2026 and $600 before', () => {
    expect(taxSummary({ year: 2026, role: 'gig_worker', grossCents: 199_999, transactions: 50, w9OnFile: true }).form_required).toBe(false);
    expect(taxSummary({ year: 2026, role: 'gig_worker', grossCents: 200_000, transactions: 50, w9OnFile: true }).form_required).toBe(true);
    expect(taxSummary({ year: 2025, role: 'gig_worker', grossCents: 60_000, transactions: 5, w9OnFile: true }).form_required).toBe(true);
  });

  it('needs both $20,000 and 200 transactions for 1099-K', () => {
    expect(taxSummary({ year: 2026, role: 'farmer', grossCents: 5_000_000, transactions: 150, w9OnFile: true }).form_required).toBe(false);
    expect(taxSummary({ year: 2026, role: 'farmer', grossCents: 5_000_000, transactions: 201, w9OnFile: true })).toMatchObject({ form: '1099-K', form_required: true });
    expect(taxSummary({ year: 2026, role: 'farmer', grossCents: 0, transactions: 0, w9OnFile: false }).note).toMatch(/W-9/);
  });
});

describe('sales tax in pricing', () => {
  it('adds tax to the total and the variable-weight buffer, and keeps it out of revenue', () => {
    const lines = [{ unit_price_cents: 1700, quantity: 1, is_variable_weight: true, estimated_weight_lbs: 5 }];
    const q = quoteOrder({ lines, mode: 'express_delivery', miles: 10, tip_cents: 500, tax_cents: 510 });
    expect(q.total_cents).toBe(8500 + q.delivery_fee_cents + q.service_fee_cents + 500 + 510);
    const bufferBase = Math.round(8500 * 0.15);
    expect(q.hold_buffer_cents).toBe(bufferBase + Math.round(bufferBase * 0.06) + Math.round((bufferBase * 510) / 8500));
    const s = orderSplit({ subtotal_cents: 8500, delivery_fee_cents: 1829, service_fee_cents: 510, tip_cents: 700, tax_cents: 425, commission_rate: 0.1 });
    expect(s.sales_tax_cents).toBe(425);
    expect(s.farmer_payout_cents + s.worker_payout_cents + s.platform_revenue_cents + s.sales_tax_cents).toBe(s.customer_total_cents);
  });

  it('reads the ZIP from a delivery address', () => {
    expect(zipFrom('12 Oak St, Elkton, MD 21921')).toBe('21921');
    expect(zipFrom('Route 40, Box 12345, North East, MD 21901-1234')).toBe('21901');
    expect(zipFrom('Somewhere without a zip')).toBeNull();
  });
});

describe('cancellation fees by stage', () => {
  const base = { subtotal_cents: 8500, delivery_fee_cents: 1500, driver_assigned: false };
  it('is free before prep and for farm/admin cancellations', () => {
    expect(cancellationFee({ ...base, status: 'pending', by: 'customer' }).fee_cents).toBe(0);
    expect(cancellationFee({ ...base, status: 'substitution_pending', by: 'customer' }).fee_cents).toBe(0);
    expect(cancellationFee({ ...base, status: 'ready_for_pickup', by: 'farm' }).fee_cents).toBe(0);
  });
  it('charges 20% (min $3) while preparing and 50% once packed, plus half the delivery fee when a driver is assigned', () => {
    expect(cancellationFee({ ...base, status: 'preparing', by: 'customer' })).toMatchObject({ fee_cents: 1700, farmer_cents: 1700 });
    expect(cancellationFee({ ...base, subtotal_cents: 650, status: 'preparing', by: 'customer' }).fee_cents).toBe(300);
    expect(cancellationFee({ ...base, status: 'ready_for_pickup', by: 'customer', driver_assigned: true })).toMatchObject({ fee_cents: 4250 + 750, farmer_cents: 4250, worker_cents: 750 });
    expect(cancellationFee({ ...base, status: 'in_transit', by: 'customer' }).allowed).toBe(false);
  });
});

describe('perishability-first batch sequencing', () => {
  const farm = { lat: 39.6068, lng: -76.0022 };
  const base = { farm_id: 'f1', farm, weight_lbs: 5, mode: 'scheduled_batch' as const, status: 'preparing' };
  it('drops meat, then chilled goods, then hardy produce, whatever the distance', () => {
    const apples = { ...base, id: 'a', delivery: { lat: 39.607, lng: -75.99 }, requires_cold_chain: false, perishability: perishabilityRank(['produce'], false) };
    const milk = { ...base, id: 'm', delivery: { lat: 39.62, lng: -75.9 }, requires_cold_chain: true, perishability: perishabilityRank(['dairy'], true) };
    const goat = { ...base, id: 'g', delivery: { lat: 39.65, lng: -75.85 }, requires_cold_chain: true, perishability: perishabilityRank(['meat'], true) };
    expect(sequence([apples, milk, goat]).map((o) => o.id)).toEqual(['g', 'm', 'a']);
    const { batch, problems } = evaluateLoop(sequence([apples, milk, goat]));
    expect(problems).toEqual([]);
    expect(batch.stops.filter((s) => s.kind === 'dropoff').map((s) => s.order_id)).toEqual(['g', 'm', 'a']);
    expect(batch.max_cold_chain_transit_min).toBeLessThanOrEqual(MAX_COLD_CHAIN_TRANSIT_MIN);
  });
  it('rejects a loop whose cold-chain transit would pass 90 minutes', () => {
    const far = { ...base, id: 'x', delivery: { lat: 40.6, lng: -75.0 }, requires_cold_chain: true };
    expect(evaluateLoop([far]).problems.join()).toMatch(/90 min/);
  });
});

describe('substitution pricing', () => {
  it('prices swaps, adjustments and removals deterministically', () => {
    expect(priceSubstitution({ kind: 'swap', unit_price_cents: 1200, is_variable_weight: false, quantity: 2 }).line_total_cents).toBe(2400);
    expect(priceSubstitution({ kind: 'adjust', unit_price_cents: 1700, is_variable_weight: true, weight_lbs: 4.2 }).line_total_cents).toBe(7140);
    expect(priceSubstitution({ kind: 'remove', unit_price_cents: 1700, is_variable_weight: true }).line_total_cents).toBe(0);
    expect(() => priceSubstitution({ kind: 'swap', unit_price_cents: 1700, is_variable_weight: true })).toThrow(/weight/);
  });
});
