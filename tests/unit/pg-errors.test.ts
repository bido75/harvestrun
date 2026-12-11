import { afterEach, describe, expect, it } from 'vitest';
import { fromPgError } from '@/server/errors';

describe('fromPgError: database behind the code', () => {
  const env = process.env.NODE_ENV;
  afterEach(() => { process.env.NODE_ENV = env; });

  it.each(['42703', '42P01', '42883'])('names the missing migration in development (%s)', (code) => {
    process.env.NODE_ENV = 'development';
    const e = fromPgError({ code, message: 'column "background_check_after_gigs" does not exist' });
    expect(e?.status).toBe(500);
    expect(e?.code).toBe('schema_out_of_date');
    expect(e?.message).toContain('npm run db:migrate');
  });

  it('keeps the generic message in production', () => {
    process.env.NODE_ENV = 'production';
    const e = fromPgError({ code: '42703', message: 'column "x" does not exist' });
    expect(e?.code).toBe('schema_out_of_date');
    expect(e?.message).not.toContain('db:migrate');
    expect(e?.message).not.toContain('column');
  });
});
