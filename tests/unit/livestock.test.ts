import { describe, expect, it } from 'vitest';
import { ageLabel, billOfSaleStatement } from '@/domain/livestock';
import { animalPriceCents, billableDressedLbs, estimatedDressedLbs, LIVESTOCK, processingFeeCents, quoteOrder } from '@/domain/pricing';

describe('live animal pricing', () => {
  it('estimates dressed weight from live weight and yield', () => {
    expect(estimatedDressedLbs(68, 47)).toBe(32);
    expect(estimatedDressedLbs(75, 48)).toBe(36);
    expect(estimatedDressedLbs(82, 49)).toBe(40.2);
  });

  it('prices per head or per lb of live weight', () => {
    expect(animalPriceCents({ price_basis: 'per_head', unit_price_cents: 25500, live_weight_lbs: 68 })).toBe(25500);
    expect(animalPriceCents({ price_basis: 'per_lb_live', unit_price_cents: 0, price_per_lb_live_cents: 385, live_weight_lbs: 80 })).toBe(30800);
  });

  // The seeded G-099 order was placed at the old $4.99 express base (its fees are snapshotted); priced today it is $4.00 more.
  it('prices the G-099 butcher order to the cent at the current express rate', () => {
    const q = quoteOrder({ lines: [{ unit_price_cents: 24000, quantity: 1, is_variable_weight: false, estimated_weight_lbs: null, processing_dressed_lbs: 30.1 }], mode: 'express_delivery', miles: 14, tip_cents: 700 });
    expect(q.subtotal_cents).toBe(33015);
    expect(q.total_cents).toBe(37525 + 400);
    expect(q.authorized_amount_cents).toBe(38243 + 400);
  });

  it('never bills more processing than the hold covers', () => {
    for (const est of [12.3, 30.1, 32, 36.7, 40.2, 251.9]) {
      const q = quoteOrder({ lines: [{ unit_price_cents: 20000, quantity: 1, is_variable_weight: false, estimated_weight_lbs: null, processing_dressed_lbs: est }], mode: 'scheduled_batch', miles: 0, tip_cents: 0 });
      const worst = 20000 + processingFeeCents(billableDressedLbs(est * 3, est));
      const charged = worst + q.delivery_fee_cents + Math.round(worst * 0.06);
      expect(charged).toBeLessThanOrEqual(q.authorized_amount_cents);
    }
    expect(billableDressedLbs(30, 32)).toBe(30);
  });

  it('adds the hauler surcharge for live pickup', () => {
    const q = quoteOrder({ lines: [{ unit_price_cents: 28000, quantity: 1, is_variable_weight: false, estimated_weight_lbs: null }], mode: 'express_delivery', miles: 10, tip_cents: 0, live_haul: true });
    expect(q.pick_fee_cents).toBe(LIVESTOCK.LIVE_HAUL_FEE_CENTS);
    expect(q.hold_buffer_cents).toBe(0);
  });
});

describe('bill of sale', () => {
  it('names the buyer, the tags and the pre-slaughter ownership', () => {
    const s = billOfSaleStatement({ buyer_name: 'Jordan Rivera', buyer_address: '210 Main St', farm_name: 'Shepherd Farms', ear_tags: ['G-104'], fulfillment: 'butcher_delivery' });
    expect(s).toMatch(/Jordan Rivera of 210 Main St buys live animal #G-104 from Shepherd Farms and takes ownership before slaughter/);
    expect(ageLabel(7)).toBe('7 mo');
    expect(ageLabel(26)).toBe('2 yr 2 mo');
  });
});
