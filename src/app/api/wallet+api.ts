import { route } from '@/server/http';
import * as money from '@/server/services/money';

/** GET /api/wallet: pending vs settled payouts for workers and farmers. */
export const GET = route({ roles: ['gig_worker', 'farmer'] }, ({ ctx }) => money.wallet(ctx.userId));
