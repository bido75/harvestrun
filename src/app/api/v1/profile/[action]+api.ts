import { notFound } from '@/server/errors';
import { route, z, zId } from '@/server/http';
import { zEmail, zMode } from '@/server/schemas';
import * as accounts from '@/server/services/accounts';
import * as ob from '@/server/services/onboarding';
import * as profile from '@/server/services/profile';

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM (24-hour)');
const zCard = z.object({ payment_method: z.string().regex(/^pm_[A-Za-z0-9_]+$/) });

/** POST /api/v1/profile/:action. Contact changes re-verify; password and account closure re-check the password. */
const posts: Record<string, ReturnType<typeof route<any, any>>> = {
  avatar: route({ body: z.object({ upload_id: zId }) }, ({ ctx, body, ip }) => profile.setAvatar(ctx.userId, body.upload_id, ip)),
  'email-request': route({ limit: 'auth', body: z.object({ email: zEmail }) }, ({ ctx, body }) => profile.requestEmailChange(ctx.userId, body.email)),
  'email-confirm': route({ limit: 'auth', body: z.object({ code: z.string().regex(/^\d{6}$/) }) }, ({ ctx, body, ip }) => profile.confirmEmailChange(ctx.userId, body.code, ip)),
  'email-verify-request': route({ limit: 'auth' }, ({ ctx }) => profile.requestEmailVerify(ctx.userId)),
  'email-verify-confirm': route({ limit: 'auth', body: z.object({ code: z.string().regex(/^\d{6}$/) }) }, ({ ctx, body, ip }) => profile.confirmEmailVerify(ctx.userId, body.code, ip)),
  'phone-request': route({ limit: 'auth', body: z.object({ phone: z.string().regex(/^\+[1-9]\d{7,14}$/, 'Use international format, e.g. +15555550123') }) },
    ({ ctx, body }) => accounts.requestPhoneCode(ctx.userId, body.phone)),
  'phone-confirm': route({ limit: 'auth', body: z.object({ code: z.string().regex(/^\d{6}$/) }) }, ({ ctx, body }) => accounts.verifyPhone(ctx.userId, body.code)),
  password: route({ limit: 'auth', body: z.object({ current_password: z.string().max(200).optional(), new_password: z.string().min(1).max(200) }) },
    ({ ctx, body, ip }) => profile.changePassword(ctx.userId, ctx.sessionId, body.current_password, body.new_password, ip)),
  'sign-out-device': route({ body: z.object({ session_id: zId }) }, ({ ctx, body, ip }) => profile.revokeDevice(ctx.userId, body.session_id, ip)),
  'sign-out-others': route({}, ({ ctx, ip }) => profile.revokeOtherDevices(ctx.userId, ctx.sessionId, ip)),
  preferences: route({
    body: z.object({
      push_order_updates: z.boolean(), sms_order_updates: z.boolean(), push_shift_alerts: z.boolean(), sms_shift_alerts: z.boolean(),
      push_compliance: z.boolean(), sms_compliance: z.boolean(), push_payouts: z.boolean(), sms_payouts: z.boolean(),
      quiet_hours_start: hhmm.nullable(), quiet_hours_end: hhmm.nullable(),
      default_fulfillment_mode: zMode.nullable(), default_tip_cents: z.number().int().min(0).max(5000).nullable(),
      max_dispatch_radius_miles: z.number().int().min(5).max(50), preferred_gig_types: z.enum(['deliveries', 'farm_shifts', 'both']),
    }).partial().refine((p) => !('quiet_hours_start' in p || 'quiet_hours_end' in p) || (p.quiet_hours_start == null) === (p.quiet_hours_end == null),
      { message: 'Set both quiet-hours times, or neither' }),
  }, ({ ctx, body }) => profile.savePreferences(ctx.userId, body)),
  'customer-defaults': route({ roles: ['customer'], body: z.object({ cold_chain_notes: z.string().max(500).nullish(), allergen_notes: z.string().max(500).nullish() }) },
    ({ ctx, body }) => profile.saveCustomerDefaults(ctx.userId, body)),
  farm: route({ roles: ['farmer'], body: z.object({ farm_id: zId, tagline: z.string().max(200).nullish(), operating_hours: z.string().max(200).nullish(), pickup_instructions: z.string().max(500).nullish() }) },
    ({ ctx, body }) => profile.saveFarmDetails(ctx.userId, body.farm_id, body)),
  'emergency-contact': route({ roles: ['gig_worker'], body: z.object({ name: z.string().trim().min(2).max(120), phone: z.string().regex(/^\+[1-9]\d{7,14}$/) }) },
    ({ ctx, body }) => ob.saveEmergencyContact(ctx.userId, body)),
  'card-default': route({ roles: ['customer', 'farmer'], body: zCard }, ({ ctx, body }) => profile.setDefaultCard(ctx.userId, body.payment_method)),
  'card-remove': route({ roles: ['customer', 'farmer'], body: zCard }, ({ ctx, body, ip }) => profile.removeCard(ctx.userId, body.payment_method, ip)),
  deactivate: route({ limit: 'auth', body: z.object({ password: z.string().max(200).optional(), confirm: z.string().max(20) }) },
    ({ ctx, body, ip }) => profile.deactivateAccount(ctx.userId, body, ip)),
};

/** GET /api/v1/profile/payment-methods | export */
const gets: Record<string, ReturnType<typeof route<any, any>>> = {
  'payment-methods': route({ roles: ['customer', 'farmer'] }, ({ ctx }) => profile.paymentMethods(ctx.userId)),
  export: route({ limit: 'auth' }, async ({ ctx }) => new Response(JSON.stringify(await profile.exportData(ctx.userId), null, 2), {
    headers: { 'content-type': 'application/json', 'content-disposition': `attachment; filename="harvestrun-my-data-${new Date().toISOString().slice(0, 10)}.json"`, 'cache-control': 'no-store' },
  })),
};

const missing = () => Response.json({ error: { code: 'not_found', message: notFound('Profile action').message } }, { status: 404 });
export const POST = (request: Request, params: Record<string, string>) => (posts[params.action] ?? missing)(request, params);
export const GET = (request: Request, params: Record<string, string>) => (gets[params.action] ?? missing)(request, params);
