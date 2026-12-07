import { route, z, zId } from '@/server/http';
import { readUpload } from '@/server/services/uploads';

/** GET /api/uploads/:id (Bearer or ?access_token= so <Image> can load it). Only parties to the file may read it. */
export const GET = route({ query: z.object({ access_token: z.string().optional() }) }, async ({ ctx, params }) => {
  const f = await readUpload(ctx.userId, zId.parse(params.id));
  return new Response(new Uint8Array(f.data), { headers: { 'content-type': f.mime, 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff' } });
});
