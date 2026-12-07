import { route, z } from '@/server/http';
import { zRole } from '@/server/schemas';
import * as accounts from '@/server/services/accounts';

/**
 * GET /api/me: profile, roles and per-role onboarding checklist.
 * POST {role} adds a self-serve role; POST {active_role} switches which role the app opens in.
 */
export const GET = route({}, ({ ctx }) => accounts.me(ctx.userId));
export const POST = route(
  { body: z.union([z.object({ role: zRole }), z.object({ active_role: z.enum(['customer', 'farmer', 'gig_worker', 'admin']) })]) },
  ({ ctx, body, ip }) => ('role' in body ? accounts.addRole(ctx.userId, body.role, ip) : accounts.setActiveRole(ctx.userId, body.active_role)),
);
