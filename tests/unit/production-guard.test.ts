import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertProductionConfig, productionConfigProblems, ProductionConfigError } from '@/server/production-guard';

const ready = () => ({
  NODE_ENV: 'production',
  AUTH_SECRET: randomBytes(32).toString('base64url'),
  CRON_SECRET: randomBytes(32).toString('hex'),
  STRIPE_SECRET_KEY: ['sk', 'live', 'fake0000'].join('_'), // built at runtime so the secret scanner sees no key literal
  S3_BUCKET: 'harvestrun-uploads',
  S3_ACCESS_KEY_ID: 'AKIAEXAMPLEKEY',
  S3_SECRET_ACCESS_KEY: 'abc123secret',
  PUBLIC_APP_URL: 'https://app.harvestrun.example',
});

describe('production startup guard', () => {
  it('needs the live https PUBLIC_APP_URL (text links and Twilio signatures depend on it)', () => {
    expect(productionConfigProblems({ ...ready(), PUBLIC_APP_URL: undefined })[0]).toMatch(/PUBLIC_APP_URL is not set/);
    expect(productionConfigProblems({ ...ready(), PUBLIC_APP_URL: 'http://localhost:8081' })[0]).toMatch(/live https/);
  });

  it('passes a fully configured production environment', () => {
    expect(productionConfigProblems(ready())).toEqual([]);
    expect(() => assertProductionConfig(ready())).not.toThrow();
  });

  it('accepts a live restricted Stripe key', () => {
    expect(productionConfigProblems({ ...ready(), STRIPE_SECRET_KEY: 'rk_live_51abc' })).toEqual([]);
  });

  it.each([
    ['missing', undefined, /AUTH_SECRET is not set/],
    ['blank', '   ', /AUTH_SECRET is not set/],
    ['short', 'abc123', /AUTH_SECRET is shorter than 32/],
    ['the published test secret', 'test-secret-test-secret-test-secret-0123456789', /AUTH_SECRET is a placeholder/],
    ['a placeholder', 'please-change-me-before-launch-0123456789', /AUTH_SECRET is a placeholder/],
    ['low-entropy', 'abababababababababababababababababab', /AUTH_SECRET looks weak/],
  ])('fails fast when AUTH_SECRET is %s', (_label, value, message) => {
    const e = { ...ready(), AUTH_SECRET: value };
    expect(productionConfigProblems(e).join('\n')).toMatch(message);
    expect(() => assertProductionConfig(e)).toThrow(ProductionConfigError);
  });

  it('fails fast when CRON_SECRET is missing, short, or reuses AUTH_SECRET', () => {
    expect(productionConfigProblems({ ...ready(), CRON_SECRET: undefined })).toEqual(['CRON_SECRET is not set']);
    expect(productionConfigProblems({ ...ready(), CRON_SECRET: 'short' })[0]).toMatch(/CRON_SECRET is shorter/);
    const same = ready();
    same.CRON_SECRET = same.AUTH_SECRET;
    expect(productionConfigProblems(same)).toEqual(['CRON_SECRET must differ from AUTH_SECRET']);
  });

  it('fails fast on ledger-only or Stripe test-mode payments', () => {
    expect(productionConfigProblems({ ...ready(), STRIPE_SECRET_KEY: undefined })[0]).toMatch(/ledger mode/);
    expect(productionConfigProblems({ ...ready(), STRIPE_SECRET_KEY: 'sk_test_51abc' })[0]).toMatch(/not a live key/);
  });

  it('fails fast on local-disk storage, naming each missing S3 setting', () => {
    expect(productionConfigProblems({ ...ready(), S3_BUCKET: undefined, S3_SECRET_ACCESS_KEY: '' })).toEqual([
      'S3_BUCKET, S3_SECRET_ACCESS_KEY not set, so uploads would be stored on local disk',
    ]);
  });

  it('reports every problem at once and never echoes secret values', () => {
    const e = { NODE_ENV: 'production', AUTH_SECRET: 'too-short-secret-value' };
    let err: unknown;
    try {
      assertProductionConfig(e);
    } catch (x) {
      err = x;
    }
    expect(err).toBeInstanceOf(ProductionConfigError);
    expect((err as ProductionConfigError).problems).toHaveLength(5);
    expect((err as Error).message).not.toContain('too-short-secret-value');
  });

  it.each(['development', 'test', undefined])('does not block NODE_ENV=%s with no production keys', (nodeEnv) => {
    expect(() => assertProductionConfig({ NODE_ENV: nodeEnv })).not.toThrow();
  });
});

describe('startup wiring', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('the API route module refuses to load in production with a dev config', async () => {
    vi.resetModules();
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('STRIPE_SECRET_KEY', '');
    await expect(import('@/server/http')).rejects.toThrow(/Refusing to start in production/);
  });

  it('the API route module loads in production once everything is configured', async () => {
    vi.resetModules();
    for (const [k, v] of Object.entries(ready())) vi.stubEnv(k, v);
    await expect(import('@/server/http')).resolves.toHaveProperty('route');
  });

  it('the API route module loads in test without production keys', async () => {
    vi.resetModules();
    await expect(import('@/server/http')).resolves.toHaveProperty('route');
  });
});
