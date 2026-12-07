import { forbidden } from '@/server/errors';
import { route, z } from '@/server/http';
import * as ai from '@/server/services/ai';

/** POST /api/v1/ai/voice-command {transcript, role}: turn a spoken command into a validated tool call (never executed here). */
export const POST = route({
  roles: ['farmer', 'gig_worker'], limit: 'auth',
  body: z.object({ transcript: z.string().trim().min(2).max(500), role: z.enum(['farmer', 'gig_worker']) }),
}, ({ ctx, body }) => {
  if (!ctx.roles.has(body.role) && !ctx.roles.has('admin')) throw forbidden();
  return ai.voiceCommand(ctx.userId, body.role, body.transcript);
});
