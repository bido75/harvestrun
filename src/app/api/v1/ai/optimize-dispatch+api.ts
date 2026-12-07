import { route } from '@/server/http';
import * as ai from '@/server/services/ai';

/** POST /api/v1/ai/optimize-dispatch: suggested multi-stop loops and Pick & Deliver bundles (admin). */
export const POST = route({ roles: ['admin'], limit: 'auth' }, ({ ctx }) => ai.optimizeDispatch(ctx.userId));
