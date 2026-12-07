import { HttpError } from '@/server/errors';
import { route, z } from '@/server/http';
import { saveUpload, UPLOAD_KINDS } from '@/server/services/uploads';

/** POST /api/uploads?kind=… with the raw file as the body (image/* or application/pdf, ≤10 MB). */
export const POST = route(
  { raw: true, query: z.object({ kind: z.enum(UPLOAD_KINDS) }), status: 201 },
  async ({ ctx, request, query }) => {
    const len = Number(request.headers.get('content-length') ?? 0);
    if (len > 10 * 1024 * 1024) throw new HttpError(413, 'Files must be 10 MB or smaller', 'too_large');
    const buf = Buffer.from(await request.arrayBuffer());
    return saveUpload(ctx.userId, query.kind, buf, request.headers.get('content-type') ?? undefined);
  },
);
