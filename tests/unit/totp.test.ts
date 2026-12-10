// RFC 6238 test vectors (SHA1, 8-digit in the RFC, so we compare the last 6 digits) and the verify rules.
import { describe, expect, it } from 'vitest';
import { base32Decode, base32Encode, hotp, otpauthUri, totpStep, verifyTotp } from '@/domain/totp';

const SECRET = Buffer.from('12345678901234567890', 'ascii');

describe('totp', () => {
  it('matches the RFC 6238 SHA1 vectors (last 6 digits)', () => {
    const vectors: [number, string][] = [[59, '287082'], [1111111109, '081804'], [1111111111, '050471'], [1234567890, '005924'], [2000000000, '279037']];
    for (const [t, code] of vectors) expect(hotp(SECRET, Math.floor(t / 30))).toBe(code);
  });

  it('base32 round-trips', () => {
    const b = Buffer.from([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    expect(base32Decode(base32Encode(b)).equals(b)).toBe(true);
    expect(base32Encode(SECRET)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  });

  it('accepts the current code and one step either side, rejects others', () => {
    const now = 1111111109 * 1000;
    const step = totpStep(now);
    expect(verifyTotp(SECRET, hotp(SECRET, step), now)).toBe(step);
    expect(verifyTotp(SECRET, hotp(SECRET, step - 1), now)).toBe(step - 1);
    expect(verifyTotp(SECRET, hotp(SECRET, step + 1), now)).toBe(step + 1);
    expect(verifyTotp(SECRET, hotp(SECRET, step + 2), now)).toBeNull();
    expect(verifyTotp(SECRET, 'abcdef', now)).toBeNull();
  });

  it('rejects a code that was already used (replay)', () => {
    const now = 1111111109 * 1000;
    const step = totpStep(now);
    const code = hotp(SECRET, step);
    expect(verifyTotp(SECRET, code, now, step)).toBeNull();
    expect(verifyTotp(SECRET, code, now, step - 1)).toBe(step);
  });

  it('builds an otpauth URI', () => {
    expect(otpauthUri('ABC', 'a@b.co')).toContain('otpauth://totp/HarvestRun%3Aa%40b.co?secret=ABC');
  });
});
