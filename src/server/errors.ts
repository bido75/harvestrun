import { GuardrailError } from '@/domain/guardrails';

export { GuardrailError };

export class HttpError extends GuardrailError {
  constructor(status: number, message: string, public code = 'error', public details?: unknown) {
    super(message, status);
  }
}

export const unauthorized = (msg = 'Sign in to continue') => new HttpError(401, msg, 'unauthorized');
export const forbidden = (msg = 'You do not have access to this') => new HttpError(403, msg, 'forbidden');
export const notFound = (what = 'Resource') => new HttpError(404, `${what} not found`, 'not_found');
export const conflict = (msg: string) => new HttpError(409, msg, 'conflict');
export const invalid = (msg: string, details?: unknown) => new HttpError(422, msg, 'invalid', details);

/** Map Postgres errors raised by our triggers/constraints to API errors. */
export function fromPgError(e: unknown): HttpError | null {
  const err = e as { code?: string; message?: string; constraint?: string };
  if (!err || typeof err.code !== 'string') return null;
  switch (err.code) {
    case '23514': // check_violation (our guardrail triggers + CHECK constraints)
    case 'P0001':
      return new HttpError(422, cleanMessage(err), 'guardrail');
    case '55P03': // lock_not_available (claim races)
      return new HttpError(409, cleanMessage(err), 'claim_conflict');
    case '23505':
      return new HttpError(409, 'That already exists', 'duplicate', { constraint: err.constraint });
    case '23503':
      return new HttpError(422, 'A referenced record does not exist', 'foreign_key', { constraint: err.constraint });
    case '42501':
      return new HttpError(403, 'Not allowed by data access policy', 'rls_denied');
    case '22P02':
      return new HttpError(400, 'Malformed identifier', 'bad_id');
    case '42703': // undefined_column
    case '42P01': // undefined_table
    case '42883': // undefined_function
      // The code expects a newer schema than the database has: a migration was not applied.
      return new HttpError(500, process.env.NODE_ENV === 'production'
        ? 'Something went wrong. Try again.'
        : 'The database is missing a migration. Run `npm run db:migrate` and try again.', 'schema_out_of_date');
    default:
      return null;
  }
}

function cleanMessage(err: { message?: string; constraint?: string }) {
  if (err.constraint === 'wps_clearance_required') return 'Confirm EPA Worker Protection Standard clearance and water/shade before posting';
  if (err.constraint === 'capture_within_hold') return 'Final amount is above the authorized card hold';
  if (err.message?.startsWith('new row for relation')) return `Invalid value (${err.constraint ?? 'constraint'})`;
  return err.message ?? 'Request blocked';
}
