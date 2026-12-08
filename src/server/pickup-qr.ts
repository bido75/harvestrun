// Signed pickup QR tokens. The farm's "Mark Ready & Generate Pickup QR" mints one per order:
//   hr1.<base64url(JSON payload)>.<base64url(HMAC-SHA256)>
// The payload names the order and a hash of the sealed manifest, plus a random nonce so the code
// can't be predicted. The server still compares the scanned token with the one stored on the order,
// so the signature is a second check and lets a scan find its order without an order id.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { PickupManifest } from '@/domain/pickup';
import { requireAuthSecret } from './env';

const PREFIX = 'hr1';

interface Payload { v: 1; o: string; n: number; h: string; k: string }

const key = () => createHmac('sha256', requireAuthSecret()).update('harvestrun.pickup-qr.v1').digest();
const sign = (body: string) => createHmac('sha256', key()).update(`${PREFIX}.${body}`).digest('base64url');

/** Stable hash of the manifest fields the courier cross-checks. */
export function manifestHash(m: PickupManifest) {
  const core = { o: m.order_id, l: m.order_label, t: m.ear_tags, w: m.final_weight_lbs, p: m.package_count, f: m.farmer_verified_temp_f, c: m.requires_cold_chain };
  return createHash('sha256').update(JSON.stringify(core)).digest('hex').slice(0, 16);
}

export function mintPickupToken(m: PickupManifest) {
  const payload: Payload = { v: 1, o: m.order_id, n: m.order_number, h: manifestHash(m), k: randomBytes(12).toString('base64url') };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${PREFIX}.${body}.${sign(body)}`;
}

/** Parse and verify a signed token. Returns null for anything that isn't a valid hr1 token. */
export function readPickupToken(token: string): { order_id: string; order_number: number; manifest_hash: string } | null {
  const parts = token.trim().split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) return null;
  const [, body, sig] = parts;
  const want = Buffer.from(sign(body)), got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Payload;
    if (p.v !== 1 || typeof p.o !== 'string' || typeof p.h !== 'string') return null;
    return { order_id: p.o, order_number: p.n, manifest_hash: p.h };
  } catch {
    return null;
  }
}

/** Constant-time comparison with the token stored on the order. */
export function sameToken(a: string, b: string) {
  const x = Buffer.from(a), y = Buffer.from(b.trim());
  return x.length === y.length && timingSafeEqual(x, y);
}
