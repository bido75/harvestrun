import { describe, expect, it } from 'vitest';
import { parseCommand } from '@/domain/ai/voice-tools';
import { applicableChecks, checkFinalization, crossCheckPrompt, finalizeBlockers, keypadInput, parseKeypadNumber, crossCheckVerdict, handlingBlockReason, labelMatches, missingManualCheck, type CrossCheck, type PickupManifest } from '@/domain/pickup';
import { manifestHash, mintPickupToken, readPickupToken, sameToken } from '@/server/pickup-qr';

const M: PickupManifest = {
  order_id: '00000000-0000-4000-8000-000000000104', order_number: 104, order_label: 'ORD-104', farm_name: 'Shepherd Farms', ear_tags: ['G-104'],
  lines: [{ name: 'Boer Cross Buckling', emoji: '🐐', quantity: 1, unit: 'each', final_weight_lbs: 5.6, ear_tag: 'G-104', cut_sheet: { cuts: ['curry_stew_cubes'], keep_offal: false } }],
  final_weight_lbs: 5.6, package_count: 2, farmer_verified_temp_f: 36, requires_cold_chain: true, max_temp_f: 40, live_animal: false,
  customer_drop_off_notes: 'Porch cooler', finalized_at: '2026-12-07T22:00:00Z',
};
const good: CrossCheck = { manifest_match: true, ocr_tag_matched: true, detected_package_count: 2, cooler_and_ice_verified: true, seal_intact: true, confidence: 0.96, discrepancies: [], label_text: 'SHEPHERD FARMS #G-104' };

describe('farm finalization', () => {
  it('needs a package count, and a holding temp at or below 40°F for cold chain', () => {
    expect(checkFinalization({ requires_cold_chain: true, live_animal: false, package_count: null, farmer_verified_temp_f: 36 })).toMatch(/sealed packages/);
    expect(checkFinalization({ requires_cold_chain: true, live_animal: false, package_count: 2, farmer_verified_temp_f: null })).toMatch(/holding temperature/);
    expect(checkFinalization({ requires_cold_chain: true, live_animal: false, package_count: 2, farmer_verified_temp_f: 41 })).toMatch(/40°F/);
    expect(checkFinalization({ requires_cold_chain: true, live_animal: false, package_count: 2, farmer_verified_temp_f: 40 })).toBeNull();
    expect(checkFinalization({ requires_cold_chain: false, live_animal: true, package_count: 0, farmer_verified_temp_f: null })).toMatch(/animals/);
    expect(checkFinalization({ requires_cold_chain: false, live_animal: false, package_count: 3, farmer_verified_temp_f: null })).toBeNull();
  });
});

describe('finalize button blockers', () => {
  const base = { live_animal: false, requires_cold_chain: true, weighed: [{ label: 'Tag #G-108', value: '36' }], packages: '2', hold_temp_f: '36' };
  it('is empty once everything is filled in', () => {
    expect(finalizeBlockers(base)).toEqual([]);
  });
  it('names each missing field so a greyed-out button explains itself', () => {
    expect(finalizeBlockers({ ...base, weighed: [{ label: 'Tag #G-108', value: '' }], packages: '', hold_temp_f: '' })).toEqual([
      'Enter the final weight for Tag #G-108', 'Enter how many sealed packages are going out', 'Log the cold-storage holding temperature (°F)',
    ]);
    expect(finalizeBlockers({ ...base, hold_temp_f: '41' })).toEqual(['Chill to 40°F or below before pickup']);
    expect(finalizeBlockers({ ...base, live_animal: true, requires_cold_chain: false, packages: '0' })).toEqual(['Enter how many animals are going out']);
  });
  it('number boxes drop letters, units and labels as they are typed', () => {
    expect(keypadInput('68 lb')).toBe('68');
    expect(keypadInput('36.5.2')).toBe('36.52');
    expect(keypadInput('1 / ORD-108', false)).toBe('1108');
    expect(keypadInput('2 boxes', false)).toBe('2');
  });
  it('accepts a decimal comma and spaces from phone keypads', () => {
    expect(finalizeBlockers({ ...base, weighed: [{ label: 'x', value: ' 36,5 ' }], hold_temp_f: '38,2' })).toEqual([]);
    expect(parseKeypadNumber('36,5')).toBe(36.5);
    expect(parseKeypadNumber('')).toBeNaN();
  });
});

describe('Gemma cross-check verdict', () => {
  it('unlocks only on a full match at 0.90 or more', () => {
    expect(crossCheckVerdict(good, M).verdict).toBe('match');
    expect(crossCheckVerdict({ ...good, confidence: 0.89 }, M).verdict).toBe('unsure');
    expect(crossCheckVerdict(good, M).checks.map((c) => c.ok)).toEqual([true, true, true, true]);
  });
  it('recomputes every field instead of trusting manifest_match', () => {
    const r = crossCheckVerdict({ ...good, detected_package_count: 1 }, M);
    expect(r.verdict).toBe('mismatch');
    expect(r.discrepancies[0]).toBe('QR says 2 sealed packages but 1 is in the photo');
    const wrongTag = crossCheckVerdict({ ...good, label_text: 'ORD-105 #G-108' }, M);
    expect(wrongTag.verdict).toBe('mismatch');
    expect(wrongTag.discrepancies[0]).toMatch(/Label reads "ORD-105 #G-108", expected #G-104/);
    expect(crossCheckVerdict({ ...good, seal_intact: false }, M).discrepancies[0]).toMatch(/seal/);
    expect(crossCheckVerdict({ ...good, cooler_and_ice_verified: false }, M).discrepancies[0]).toMatch(/cooler/);
  });
  it('a low-confidence problem asks for the manual checklist instead of blocking', () => {
    expect(crossCheckVerdict({ ...good, detected_package_count: 1, confidence: 0.5 }, M).verdict).toBe('unsure');
    expect(crossCheckVerdict({ ...good, manifest_match: false, discrepancies: ['glare on the label'] }, M).verdict).toBe('unsure');
    expect(crossCheckVerdict(null, M).verdict).toBe('unavailable');
  });
  it('reads labels loosely (case, spaces, dashes) but never accepts another order', () => {
    expect(labelMatches('ord 104', M)).toBe(true);
    expect(labelMatches('tag g104', M)).toBe(true);
    expect(labelMatches('ORD-1040', { ...M, ear_tags: [] })).toBe(false);
    expect(labelMatches('#G-104 · 36°F', M)).toBe(true);
    expect(labelMatches('ORD-105', M)).toBe(false);
  });
  it('skips seal and cooler checks for a live animal, and puts the expected state in the prompt', () => {
    const live = { ...M, live_animal: true, requires_cold_chain: false, package_count: 1, farmer_verified_temp_f: null };
    expect(applicableChecks(live).map((c) => c.key)).toEqual(['label', 'count']);
    expect(crossCheckVerdict({ ...good, detected_package_count: 1, seal_intact: false, cooler_and_ice_verified: false }, live).verdict).toBe('match');
    const p = crossCheckPrompt(M);
    expect(p).toContain('#G-104');
    expect(p).toContain('2 sealed package(s)');
    expect(p).toContain('36°F');
  });
  it('the manual checklist needs every applicable item ticked', () => {
    expect(missingManualCheck({ label: true, count: true, seal: true }, M)).toMatch(/cooler/i);
    expect(missingManualCheck({ label: true, count: true, seal: true, cooler: true }, M)).toBeNull();
    expect(missingManualCheck(undefined, M)).toMatch(/Label/);
  });
});

describe('signed pickup QR', () => {
  it('round-trips, binds the manifest, and rejects tampering', () => {
    const t = mintPickupToken(M);
    expect(t.length).toBeLessThan(600);
    expect(readPickupToken(t)).toEqual({ order_id: M.order_id, order_number: 104, manifest_hash: manifestHash(M) });
    expect(manifestHash({ ...M, package_count: 3 })).not.toBe(manifestHash(M));
    const [p, body, sig] = t.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), o: 'other' })).toString('base64url');
    expect(readPickupToken(`${p}.${forged}.${sig}`)).toBeNull();
    expect(readPickupToken('x'.repeat(32))).toBeNull();
    expect(mintPickupToken(M)).not.toBe(t); // random nonce
    expect(sameToken(t, ` ${t} `)).toBe(true);
  });
});

describe('food-handling boundary', () => {
  it('allows handling only while clocked into a farm shift with Farm Labor approval', () => {
    const on = { farm_labor_approved: true, clock_in_at: '2026-12-07T08:00:00Z', clock_out_at: null, shift_status: 'in_progress' };
    expect(handlingBlockReason(on)).toBeNull();
    expect(handlingBlockReason({ ...on, farm_labor_approved: false })).toMatch(/Farm Labor approval/);
    expect(handlingBlockReason({ ...on, clock_in_at: null, shift_status: 'claimed' })).toMatch(/Clock in/);
    expect(handlingBlockReason({ ...on, clock_out_at: '2026-12-07T12:00:00Z' })).toMatch(/clocked out/);
  });
});

describe('voice finalize', () => {
  it('hears the package count and holding temperature', () => {
    const c = parseCommand('Order 104 sealed at 5.6 pounds, two packages, holding at 36 degrees', ['finalize_order_weight']);
    expect(c).toMatchObject({ tool: 'finalize_order_weight', args: { order_number: 104, weight_lbs: 5.6, package_count: 2, holding_temp_f: 36 } });
  });
});
