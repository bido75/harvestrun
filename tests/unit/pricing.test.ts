import { describe, expect, it } from 'vitest';
import { deliveryFeeCents, orderSplit, quoteOrder, serviceFeeCents, shiftSplit, hoursBetween } from '@/domain/pricing';

describe('delivery fees (SPEC §3A.2)', () => {
  it('express is $8.99 + $0.95/mile off-peak, times the peak multiplier', () => {
    expect(deliveryFeeCents('express_delivery', 14)).toBe(899 + 1330);
    expect(deliveryFeeCents('express_delivery', 0)).toBe(899);
    expect(deliveryFeeCents('express_delivery', 8, { multiplier: 1.25 })).toBe(2074);
  });
  it('scheduled batch is $6.99 + $0.25/mile of the order\'s route share (road miles / 4 at checkout)', () => {
    expect(deliveryFeeCents('scheduled_batch', 22)).toBe(699 + 138); // 5.5 mi x 25 = 137.5
    expect(deliveryFeeCents('scheduled_batch', 0)).toBe(699);
  });
  it('service fee is 6% of subtotal', () => {
    expect(serviceFeeCents(8500)).toBe(510);
  });
});

describe('quote with variable-weight hold (SPEC §3A.2)', () => {
  const goat = { unit_price_cents: 1700, quantity: 1, is_variable_weight: true, estimated_weight_lbs: 5 };
  it('matches the seeded goat order', () => {
    const q = quoteOrder({ lines: [goat], mode: 'express_delivery', miles: 14, tip_cents: 700 });
    expect(q).toMatchObject({
      subtotal_cents: 8500,
      delivery_fee_cents: 2229,
      service_fee_cents: 510,
      tip_cents: 700,
      total_cents: 11939,
      hold_buffer_cents: 1275 + 77,
      authorized_amount_cents: 13291,
    });
  });
  it('adds no hold buffer for fixed-price produce', () => {
    const q = quoteOrder({
      lines: [
        { unit_price_cents: 650, quantity: 2, is_variable_weight: false, estimated_weight_lbs: null },
        { unit_price_cents: 1200, quantity: 1, is_variable_weight: false, estimated_weight_lbs: null },
      ],
      mode: 'scheduled_batch',
      miles: 9,
      tip_cents: 300,
    });
    expect(q.subtotal_cents).toBe(2500);
    expect(q.hold_buffer_cents).toBe(0);
    expect(q.total_cents).toBe(2500 + 757 + 150 + 300);
    expect(q.authorized_amount_cents).toBe(q.total_cents);
  });
  it('hybrid pick & deliver adds the field-pick fee', () => {
    const q = quoteOrder({ lines: [{ unit_price_cents: 650, quantity: 1, is_variable_weight: false, estimated_weight_lbs: null }], mode: 'hybrid_pick_deliver', miles: 9, tip_cents: 0 });
    expect(q.pick_fee_cents).toBe(600);
    expect(q.total_cents).toBe(650 + 899 + 855 + 600 + 39);
  });
});

describe('order split (SPEC §4.2)', () => {
  it('pays farmer 90%, worker delivery + 100% tip, platform commission + service fee', () => {
    const s = orderSplit({ subtotal_cents: 8500, delivery_fee_cents: 1829, service_fee_cents: 510, tip_cents: 700, commission_rate: 0.1 });
    expect(s).toEqual({
      customer_total_cents: 11539,
      farmer_payout_cents: 7650,
      worker_payout_cents: 2529,
      worker_delivery_cents: 1829,
      worker_tip_cents: 700,
      driver_guarantee_topup_cents: 0,
      platform_revenue_cents: 850 + 510,
      sales_tax_cents: 0,
    });
  });
  it('accounts for every cent', () => {
    for (const subtotal of [1, 999, 8333, 12345]) {
      const s = orderSplit({ subtotal_cents: subtotal, delivery_fee_cents: 777, service_fee_cents: serviceFeeCents(subtotal), tip_cents: 123, commission_rate: 0.1 });
      expect(s.farmer_payout_cents + s.worker_payout_cents + s.platform_revenue_cents).toBe(s.customer_total_cents);
    }
  });
});

describe('shift split (SPEC §4.3)', () => {
  it('4 h × $18 = $72 to worker, 15% markup billed to farm', () => {
    expect(shiftSplit({ pay_type: 'hourly', rate_cents: 1800, hours_worked: 4 })).toEqual({
      worker_payout_cents: 7200,
      platform_fee_cents: 1080,
      total_billed_to_farm_cents: 8280,
    });
  });
  it('per-crate pays crates × rate', () => {
    expect(shiftSplit({ pay_type: 'per_crate', rate_cents: 350, crates: 22 }).worker_payout_cents).toBe(7700);
  });
  it('hoursBetween rounds to the minute', () => {
    expect(hoursBetween('2026-01-01T08:00:00Z', '2026-01-01T12:30:20Z')).toBe(4.5);
  });
});
