// NHTSA vPIC VIN decoder (free, no key): https://vpic.nhtsa.dot.gov/api/
import { env } from '../env';
import { HttpError } from '../errors';

export interface DecodedVin { make: string | null; model: string | null; year: number | null; body_class: string | null; error_code: string | null; error_text: string | null }

const clean = (v: unknown) => (typeof v === 'string' && v.trim() && v.trim() !== 'Not Applicable' ? v.trim() : null);

export async function decodeVin(vin: string): Promise<DecodedVin> {
  const res = await fetch(`${env.nhtsaBaseUrl}/vehicles/decodevinvalues/${encodeURIComponent(vin)}?format=json`, { headers: { Accept: 'application/json' } }).catch(() => null);
  if (!res || !res.ok) throw new HttpError(502, 'The NHTSA VIN service is not responding. Try again in a minute.', 'vin_unavailable');
  const data = (await res.json()) as { Results?: Record<string, unknown>[] };
  const r = data.Results?.[0] ?? {};
  const year = Number(r.ModelYear);
  return {
    make: clean(r.Make), model: clean(r.Model), year: Number.isFinite(year) && year > 1900 ? year : null,
    body_class: clean(r.BodyClass), error_code: clean(r.ErrorCode), error_text: clean(r.ErrorText),
  };
}
