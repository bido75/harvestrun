import { describe, expect, it } from 'vitest';
import {
  allocateRouteGuarantee, calculateCustomerDeliveryFee, calculateDriverGuaranteedPayout, calculatePeakMultiplier, demandBonus,
  DELIVERY_PRICING, estimatedStopShareMiles,
} from '@/domain/delivery-pricing';
import { orderSplit } from '@/domain/pricing';

// Local-time dates (the peak windows use the server clock, like the batch window).
const tueNoon = new Date(2026, 11, 8, 12, 0);   // Tuesday 12:00, off-peak
const tueDinner = new Date(2026, 11, 8, 17, 30); // Tuesday 17:30, dinner rush
const satMorning = new Date(2026, 11, 12, 10, 0); // Saturday 10:00, weekend rush
const calm = { openGigs: 0, onlineDrivers: 5, adverseWeather: false };

describe('peak multiplier', () => {
  it('is 1.00x off-peak with drivers keeping up', () => {
    const p = calculatePeakMultiplier({ at: tueNoon, ...calm });
    expect(p).toMatchObject({ multiplier: 1, isPeakActive: false, breakdown: { scheduleBonus: 0, demandBonus: 0, weatherBonus: 0 } });
  });
  it('adds 0.15 in a peak window', () => {
    expect(calculatePeakMultiplier({ at: tueDinner, ...calm })).toMatchObject({ multiplier: 1.15, isPeakActive: true, window: 'Dinner rush' });
    expect(calculatePeakMultiplier({ at: satMorning, ...calm }).multiplier).toBe(1.15);
  });
  it('demand bonus is 0.10 to 0.25 only when open gigs exceed online drivers', () => {
    expect(demandBonus(3, 3)).toBe(0);
    expect(demandBonus(0, 0)).toBe(0);
    expect(demandBonus(4, 3)).toBeGreaterThanOrEqual(0.1);
    expect(demandBonus(4, 3)).toBeLessThan(0.25);
    expect(demandBonus(6, 3)).toBe(0.25);
    expect(demandBonus(2, 0)).toBe(0.25);
  });
  it('adds 0.10 for adverse weather', () => {
    expect(calculatePeakMultiplier({ at: tueNoon, ...calm, adverseWeather: true }).multiplier).toBe(1.1);
  });
  it('caps at 1.50x', () => {
    const p = calculatePeakMultiplier({ at: satMorning, openGigs: 10, onlineDrivers: 0, adverseWeather: true });
    expect(p.breakdown).toEqual({ scheduleBonus: 0.15, demandBonus: 0.25, weatherBonus: 0.1 }); // 1.50 uncapped
    expect(p.multiplier).toBe(1.5);
    expect(p.multiplier).toBeLessThanOrEqual(DELIVERY_PRICING.MAX_MULTIPLIER);
  });
});

describe('customer delivery fee', () => {
  it('express: (8.99 + 0.95/mi) x multiplier, e.g. 8 mi at 1.25x = $20.74', () => {
    expect(calculateCustomerDeliveryFee({ mode: 'express_delivery', miles: 8, multiplier: 1.25 })).toBe(2074);
    expect(calculateCustomerDeliveryFee({ mode: 'express_delivery', miles: 8 })).toBe(1659);
  });
  it('express never exceeds the 1.5x cap even if asked', () => {
    expect(calculateCustomerDeliveryFee({ mode: 'express_delivery', miles: 0, multiplier: 3 })).toBe(Math.round(899 * 1.5));
  });
  it('batch: 6.99 + 0.25/mi of the route share; 22 mi / 6 stops = $7.91 per order', () => {
    expect(calculateCustomerDeliveryFee({ mode: 'scheduled_batch', miles: 0, stopShareMiles: 22 / 6 })).toBe(791);
  });
  it('batch is never below $6.99 and ignores the express surge (1.10x cap)', () => {
    expect(calculateCustomerDeliveryFee({ mode: 'scheduled_batch', miles: 0 })).toBe(699);
    expect(calculateCustomerDeliveryFee({ mode: 'scheduled_batch', miles: 0, multiplier: 1.5 })).toBe(Math.round(699 * 1.1));
  });
  it('batch estimates the route share at checkout as road miles / 4', () => {
    expect(estimatedStopShareMiles(9)).toBe(2.3);
    expect(calculateCustomerDeliveryFee({ mode: 'scheduled_batch', miles: 9 })).toBe(757); // 699 + 2.3 x 25 = 756.5
  });
});

describe('driver guaranteed payout', () => {
  it('express, time floor wins: 8 mi, 25 min, peak, $6 tip = $16.50', () => {
    const p = calculateDriverGuaranteedPayout({ mode: 'express_delivery', estMinutes: 25, totalMiles: 8, isPeakActive: true, tipsCents: 600 });
    expect(p).toMatchObject({ timeFloorCents: 750, distanceFloorCents: 520, rushBonusCents: 300, baseGuaranteeCents: 1050, tipsCents: 600, totalPayoutCents: 1650 });
  });
  it('express, mileage floor wins: 30 mi in 40 min, off-peak, no tip', () => {
    const p = calculateDriverGuaranteedPayout({ mode: 'express_delivery', estMinutes: 40, totalMiles: 30, isPeakActive: false });
    expect(p.timeFloorCents).toBe(1200);
    expect(p.distanceFloorCents).toBe(1950);
    expect(p.rushBonusCents).toBe(0);
    expect(p.baseGuaranteeCents).toBe(1950);
    expect(p.totalPayoutCents).toBe(1950);
  });
  it('batch: 6 stops, 22 mi, 90 min, $18 tips = $45.00 ($27 base, $30/hr gross)', () => {
    const p = calculateDriverGuaranteedPayout({ mode: 'scheduled_batch', estMinutes: 90, totalMiles: 22, stopsCount: 6, tipsCents: 1800 });
    expect(p).toMatchObject({ timeFloorCents: 2700, distanceFloorCents: 2180, baseGuaranteeCents: 2700, totalPayoutCents: 4500, effectiveHourlyCents: 3000 });
  });
  it('batch base pay never drops below $18/hr of route time, plus 100% of tips', () => {
    for (const stops of [2, 4, 6, 8, 12]) {
      for (const minutes of [30, 60, 90, 150]) {
        for (const miles of [3, 12, 22, 45]) {
          const tips = stops * 250;
          const p = calculateDriverGuaranteedPayout({ mode: 'scheduled_batch', estMinutes: minutes, totalMiles: miles, stopsCount: stops, tipsCents: tips });
          expect(p.baseGuaranteeCents).toBeGreaterThanOrEqual(Math.round((minutes / 60) * 1800));
          expect(p.baseGuaranteeCents).toBeGreaterThanOrEqual(Math.round(miles * 65 + stops * 125));
          expect(p.totalPayoutCents).toBe(p.baseGuaranteeCents + tips);
        }
      }
    }
  });
  it('batch rush bonus is added on top', () => {
    const p = calculateDriverGuaranteedPayout({ mode: 'scheduled_batch', estMinutes: 60, totalMiles: 10, stopsCount: 4, rushBonusCents: 400 });
    expect(p.baseGuaranteeCents).toBe(1800 + 400);
  });
});

describe('route guarantee allocation and settlement', () => {
  it('splits a route guarantee across orders to the cent', () => {
    expect(allocateRouteGuarantee(2700, 6)).toEqual([450, 450, 450, 450, 450, 450]);
    const s = allocateRouteGuarantee(1001, 3);
    expect(s.reduce((a, b) => a + b, 0)).toBe(1001);
  });
  it('tops a driver up to the guarantee and keeps every cent accounted for', () => {
    const s = orderSplit({ subtotal_cents: 2500, delivery_fee_cents: 757, service_fee_cents: 150, tip_cents: 300, commission_rate: 0.1, driver_guarantee_cents: 1100 });
    expect(s.worker_delivery_cents).toBe(1100);
    expect(s.driver_guarantee_topup_cents).toBe(343);
    expect(s.worker_payout_cents).toBe(1400); // guarantee + 100% tip
    expect(s.farmer_payout_cents + s.worker_payout_cents + s.platform_revenue_cents).toBe(s.customer_total_cents);
  });
  it('never pays the driver less than the delivery fees when the guarantee is lower', () => {
    const s = orderSplit({ subtotal_cents: 8500, delivery_fee_cents: 2229, service_fee_cents: 510, tip_cents: 700, commission_rate: 0.1, driver_guarantee_cents: 1140 });
    expect(s.worker_delivery_cents).toBe(2229);
    expect(s.driver_guarantee_topup_cents).toBe(0);
  });
});
