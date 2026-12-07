// VIN validation and NHTSA body-class matching. Pure functions, no I/O.
import type { VehicleType } from './types';

const TRANSLIT: Record<string, number> = {
  A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8, J: 1, K: 2, L: 3, M: 4, N: 5, P: 7, R: 9, S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9,
};
const WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];

export function normalizeVin(vin: string) {
  return vin.trim().toUpperCase().replace(/[\s-]/g, '');
}

/** Format + North American check digit (position 9). Returns null when valid, else a reason. */
export function vinProblem(raw: string): string | null {
  const vin = normalizeVin(raw);
  if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) return 'A VIN is 17 letters and numbers (no I, O or Q)';
  const sum = [...vin].reduce((s, ch, i) => s + (/\d/.test(ch) ? Number(ch) : TRANSLIT[ch]) * WEIGHTS[i], 0);
  const r = sum % 11;
  const check = r === 10 ? 'X' : String(r);
  if (vin[8] !== check) return 'That VIN does not pass the check-digit test; check for a typo';
  return null;
}

/** Which declared vehicle classes a decoded NHTSA body class supports. */
export function allowedTypesForBodyClass(bodyClass: string): VehicleType[] {
  const b = bodyClass.toLowerCase();
  if (b.includes('pickup')) return ['pickup_truck'];
  if (b.includes('sport utility') || b.includes('suv') || b.includes('crossover') || b.includes('multi-purpose')) return ['suv'];
  if (b.includes('van')) return ['suv', 'refrigerated_van']; // minivan or cargo van; refrigeration is proven by the cooler check
  if (b.includes('truck')) return ['pickup_truck', 'refrigerated_van'];
  if (/sedan|saloon|hatchback|coupe|convertible|wagon|liftback|notchback/.test(b)) return ['sedan'];
  return [];
}

export function matchVehicle(declared: VehicleType, bodyClass: string | null): { verified: boolean; note: string } {
  if (!bodyClass) return { verified: false, note: 'NHTSA did not return a body class for this VIN' };
  const allowed = allowedTypesForBodyClass(bodyClass);
  if (!allowed.length) return { verified: false, note: `Unrecognised body class "${bodyClass}"; an admin will review it` };
  if (!allowed.includes(declared)) {
    return { verified: false, note: `This VIN is a ${bodyClass}, which does not match the vehicle type you chose (${declared.replace('_', ' ')})` };
  }
  return { verified: true, note: `Verified: ${bodyClass}` };
}
