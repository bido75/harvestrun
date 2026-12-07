import { asUser, many } from '@/server/db';
import { route, z, zId } from '@/server/http';

export const GET = route({}, ({ ctx }) => asUser(ctx.userId, (c) => many(c,
  'select id, kind, title, body, data, read_at, created_at from notifications where user_id = $1 order by created_at desc limit 50', [ctx.userId])));

/** POST {ids?: uuid[]} marks read (all when omitted). */
export const POST = route({ body: z.object({ ids: z.array(zId).max(100).optional() }) }, async ({ ctx, body }) => {
  await asUser(ctx.userId, (c) => c.query('update notifications set read_at = now() where user_id = $1 and read_at is null and ($2::uuid[] is null or id = any($2))', [ctx.userId, body.ids ?? null]));
  return { ok: true };
});
