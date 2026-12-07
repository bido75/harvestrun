import { route, z, zId } from '@/server/http';
import * as safety from '@/server/services/safety';

/** GET /api/v1/selfie: whether a selfie check is due, and the latest submission. */
export const GET = route({ roles: ['gig_worker'] }, ({ ctx }) => safety.mySelfieStatus(ctx.userId));

/** POST /api/v1/selfie {upload_id}: submit a live selfie (upload kind 'selfie') for review. Front camera capture needs a device. */
export const POST = route({ roles: ['gig_worker'], limit: 'auth', body: z.object({ upload_id: zId }) },
  ({ ctx, body }) => safety.submitSelfie(ctx.userId, body.upload_id));
