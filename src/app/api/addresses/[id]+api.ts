import { route, zId } from '@/server/http';
import * as ob from '@/server/services/onboarding';

export const DELETE = route({ roles: ['customer'] }, ({ ctx, params }) => ob.deleteAddress(ctx.userId, zId.parse(params.id)));
