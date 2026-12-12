// Production startup guard. When NODE_ENV=production the server refuses to serve requests while any
// setting below would quietly run a dev-grade mode (unsigned tokens, open cron endpoints, the internal
// payment ledger, photos on the container's local disk). Development and test are never blocked.
//
// No imports on purpose: scripts/check-production-env.mjs loads this file directly with Node's type
// stripping, so a deploy can fail before the server starts.

type Env = Record<string, string | undefined>;

const read = (e: Env, k: string) => {
  const v = e[k];
  return v && v.trim() ? v.trim() : undefined;
};

/** Values that have been published (docs, tests, tutorials) and must never sign production tokens. */
const KNOWN_WEAK_SECRETS = new Set([
  'test-secret-test-secret-test-secret-0123456789',
  'changeme', 'change-me', 'secret', 'password',
]);

export const MIN_SECRET_LENGTH = 32;
/** A random 32-byte secret in hex has 16 distinct characters and in base64url about 28; repeated patterns have far fewer. */
const MIN_DISTINCT_CHARS = 10;

function secretProblem(name: string, value: string | undefined): string | null {
  if (!value) return `${name} is not set`;
  if (value.length < MIN_SECRET_LENGTH) return `${name} is shorter than ${MIN_SECRET_LENGTH} characters`;
  const lower = value.toLowerCase();
  if (KNOWN_WEAK_SECRETS.has(lower) || /change[-_ ]?me|example|placeholder|your[-_ ]?secret/.test(lower)) {
    return `${name} is a placeholder value`;
  }
  if (new Set(value).size < MIN_DISTINCT_CHARS) return `${name} looks weak (too few distinct characters); generate a random one`;
  return null;
}

/** Everything that would make a production server unsafe to run. Empty when the config is production-ready. */
export function productionConfigProblems(e: Env = process.env): string[] {
  const problems: string[] = [];

  const authSecret = read(e, 'AUTH_SECRET');
  const authProblem = secretProblem('AUTH_SECRET', authSecret);
  if (authProblem) problems.push(authProblem);

  const cronSecret = read(e, 'CRON_SECRET');
  const cronProblem = secretProblem('CRON_SECRET', cronSecret);
  if (cronProblem) problems.push(cronProblem);
  if (authSecret && cronSecret && authSecret === cronSecret) problems.push('CRON_SECRET must differ from AUTH_SECRET');

  // Same rule as modes().payments: no key = internal ledger, sk_test_ = Stripe test mode.
  const stripeKey = read(e, 'STRIPE_SECRET_KEY');
  if (!stripeKey) problems.push('STRIPE_SECRET_KEY is not set, so payments would run in internal ledger mode');
  else if (!/^(sk|rk)_live_/.test(stripeKey)) problems.push('STRIPE_SECRET_KEY is not a live key (sk_live_… or rk_live_…)');

  // Same rule as storageKind(): all three S3 values or photos go to the local disk.
  const missingS3 = ['S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'].filter((k) => !read(e, k));
  if (missingS3.length) problems.push(`${missingS3.join(', ')} not set, so uploads would be stored on local disk`);

  // Links in texts and emails, the unsubscribe links and the Twilio webhook signature check all use this URL.
  const publicUrl = read(e, 'PUBLIC_APP_URL');
  if (!publicUrl) problems.push('PUBLIC_APP_URL is not set, so text and email links and Twilio webhook signatures would use localhost');
  else if (!/^https:\/\//.test(publicUrl) || /localhost|127\.0\.0\.1/.test(publicUrl)) problems.push('PUBLIC_APP_URL must be the live https:// address of the app');

  return problems;
}

export class ProductionConfigError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`Refusing to start in production:\n${problems.map((p) => `  - ${p}`).join('\n')}\nSee docs/OPERATIONS.md.`);
    this.problems = problems;
    this.name = 'ProductionConfigError';
  }
}

/** Throws ProductionConfigError when NODE_ENV=production and the config is not production-ready. No-op otherwise. */
export function assertProductionConfig(e: Env = process.env): void {
  if (e.NODE_ENV !== 'production') return;
  const problems = productionConfigProblems(e);
  if (problems.length) throw new ProductionConfigError(problems);
}
