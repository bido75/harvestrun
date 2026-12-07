import { route } from '@/server/http';
import * as ai from '@/server/services/ai';

/** GET /api/v1/ai/status: is the Gemma endpoint configured and reachable, and which models it has. */
export const GET = route({}, () => ai.status());
