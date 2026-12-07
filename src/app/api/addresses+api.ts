import { route } from '@/server/http';
import * as ob from '@/server/services/onboarding';

export const GET = route({ roles: ['customer'] }, ({ ctx }) => ob.listAddresses(ctx.userId));
