import { route, z } from '@/server/http';
import * as profile from '@/server/services/profile';

/** GET /api/v1/profile: everything the Profile & Preferences center shows (identity, roles, preferences, devices, pass scans). */
export const GET = route({}, ({ ctx }) => profile.profileCenter(ctx.userId, ctx.sessionId));

/** PATCH /api/v1/profile {full_name?, timezone?, language?}: identity fields that need no re-verification. */
export const PATCH = route({
  body: z.object({
    full_name: z.string().trim().min(2).max(120).optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
    language: z.enum(['en', 'es']).optional(),
  }),
}, ({ ctx, body, ip }) => profile.updateIdentity(ctx.userId, body, ip));
