import { route } from '@/server/http';
import { sync, syncBody } from '@/server/services/sync';

/** POST /api/v1/sync: replay actions a device recorded offline (idempotent per client_event_id). */
export const POST = route({ body: syncBody, limit: 'mutation' }, ({ ctx, body, ip }) => sync(ctx.userId, body.device_id, body.events, ip));
