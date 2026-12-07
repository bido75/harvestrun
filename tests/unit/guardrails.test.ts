import { describe, expect, it } from 'vitest';
import { canClaimOrder, canClaimShift, canPublishItem, canTransition, checkColdChainTemp } from '@/domain/guardrails';
import { withinGeofence } from '@/domain/geo';
import type { WorkerProfile } from '@/domain/types';

const worker = (p: Partial<WorkerProfile> = {}): WorkerProfile => ({
  user_id: 'w', vehicle_type: 'sedan', has_insulated_cooler: false, cooler_verified_at: null,
  farm_labor_approved: false, current_location: { lat: 0, lng: 0 }, is_online: true, rating: 5, ...p,
});
const order = { requires_cold_chain: true, total_estimated_weight_lbs: 5, mode: 'express_delivery' as const, driver_id: null, status: 'ready_for_pickup' as const };

describe('food safety guardrails (SPEC §4.4)', () => {
  it('blocks meat listings without a USDA number', () => {
    expect(canPublishItem({ category: 'meat' }, { usda_inspection_number: null })).toMatch(/USDA/);
    expect(canPublishItem({ category: 'meat' }, { usda_inspection_number: '  ' })).toMatch(/USDA/);
    expect(canPublishItem({ category: 'meat' }, { usda_inspection_number: 'USDA-EST-4492' })).toBeNull();
    expect(canPublishItem({ category: 'produce' }, { usda_inspection_number: null })).toBeNull();
  });
  it('blocks cold-chain orders for workers without a cooler', () => {
    expect(canClaimOrder(order, worker())).toMatch(/cooler/);
    expect(canClaimOrder(order, worker({ has_insulated_cooler: true }))).toBeNull();
  });
  it('needs an SUV/truck/van for bulk orders and labor approval for pick & deliver', () => {
    expect(canClaimOrder({ ...order, requires_cold_chain: false, total_estimated_weight_lbs: 60 }, worker())).toMatch(/SUV/);
    expect(canClaimOrder({ ...order, requires_cold_chain: false, mode: 'hybrid_pick_deliver' }, worker())).toMatch(/Farm Labor/);
  });
  it('refuses already-claimed orders', () => {
    expect(canClaimOrder({ ...order, driver_id: 'x' }, worker({ has_insulated_cooler: true }))).toMatch(/already/);
  });
  it('enforces <= 40°F at pickup', () => {
    expect(checkColdChainTemp(40)).toBeNull();
    expect(checkColdChainTemp(36.5)).toBeNull();
    expect(checkColdChainTemp(41)).toMatch(/40°F/);
    expect(checkColdChainTemp(null)).toMatch(/temperature/);
  });
  it('gates farm shifts on labor approval and cooler vehicle', () => {
    const shift = { status: 'open' as const, requires_cooler_vehicle: true, worker_id: null };
    expect(canClaimShift(shift, worker())).toMatch(/Farm Labor/);
    expect(canClaimShift(shift, worker({ farm_labor_approved: true }))).toMatch(/cooler/);
    expect(canClaimShift(shift, worker({ farm_labor_approved: true, has_insulated_cooler: true }))).toBeNull();
  });
  it('only allows forward order transitions', () => {
    expect(canTransition('pending', 'preparing')).toBeNull();
    expect(canTransition('ready_for_pickup', 'delivered')).toMatch(/Cannot/);
    expect(canTransition('delivered', 'cancelled')).toMatch(/Cannot/);
  });
  it('geofences clock-in at 200 m', () => {
    const farm = { lat: 39.6068, lng: -76.0022 };
    expect(withinGeofence({ lat: 39.6077, lng: -76.0022 }, farm)).toBe(true); // ~100 m
    expect(withinGeofence({ lat: 39.6158, lng: -76.0022 }, farm)).toBe(false); // ~1 km
  });
});
