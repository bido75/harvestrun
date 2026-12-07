// zod request schemas shared by API routes.
import { z, zCents, zId, zLat, zLng } from './http';

export const zEmail = z.string().trim().toLowerCase().email().max(254);
export const zPoint = z.object({ lat: zLat, lng: zLng });
export const zFix = z.object({ lat: zLat, lng: zLng, accuracy_m: z.number().min(0).max(5000) });
export const zMode = z.enum(['express_delivery', 'scheduled_batch', 'hybrid_pick_deliver']);
export const zCategory = z.enum(['meat', 'produce', 'dairy', 'eggs']);
export const zRole = z.enum(['customer', 'farmer', 'gig_worker']);
const text = (max: number) => z.string().trim().min(1).max(max);
const optText = (max: number) => z.string().trim().max(max).nullish();

export const auth = {
  signup: z.object({ email: zEmail, password: z.string().min(1).max(200), full_name: text(120), phone: z.string().trim().regex(/^\+?[0-9 ()-]{7,20}$/).optional(), roles: z.array(zRole).min(1) }),
  login: z.object({ email: zEmail, password: z.string().min(1).max(200) }),
  requestCode: z.object({ email: zEmail, purpose: z.enum(['login', 'reset_password', 'verify_email']) }),
  verifyCode: z.object({ email: zEmail, code: z.string().regex(/^\d{6}$/), purpose: z.enum(['login', 'verify_email']) }),
  reset: z.object({ email: zEmail, code: z.string().regex(/^\d{6}$/), password: z.string().min(1).max(200) }),
  refresh: z.object({ refresh_token: z.string().min(20).max(400) }),
  requestPhoneCode: z.object({ phone: z.string().trim().regex(/^\+[1-9][0-9]{7,14}$/, 'Use international format, e.g. +15555550101').optional() }),
  verifyPhone: z.object({ code: z.string().regex(/^\d{6}$/) }),
};

export const farm = z.object({
  name: text(120), tagline: optText(200), description: optText(2000), address: text(300), location: zPoint.optional(),
  service_radius_miles: z.number().min(1).max(100).optional(), operating_hours: optText(200), pickup_instructions: optText(500),
  supports_express: z.boolean().optional(), supports_batch: z.boolean().optional(), supports_hybrid_pick: z.boolean().optional(),
});

export const item = z.object({
  name: text(120), description: optText(1000), emoji: optText(8), category: zCategory, unit: z.enum(['each', 'lb', 'oz', 'crate', 'dozen']),
  unit_price_cents: zCents.min(1), is_variable_weight: z.boolean(), estimated_weight_lbs: z.number().positive().max(500).nullish(),
  requires_cold_chain: z.boolean().optional(), prep_lead_minutes: z.number().int().min(0).max(24 * 60), stock_quantity: z.number().int().min(0).max(100000),
  is_available: z.boolean(),
});

export const itemPatch = z.object({
  is_available: z.boolean().optional(), stock_quantity: z.number().int().min(0).max(100000).optional(), unit_price_cents: zCents.min(1).optional(), archived: z.boolean().optional(),
});

export const checkout = z.object({
  farm_id: zId, mode: zMode, lines: z.array(z.object({ item_id: zId, quantity: z.number().int().min(1).max(100) })).min(1).max(50),
  address_id: zId.optional(), address: z.string().trim().min(5).max(300).optional(), location: zPoint.optional(),
  delivery_notes: optText(500), tip_cents: zCents.max(50_000).default(0), batch_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

export const shift = z.object({
  title: text(120), description: optText(1000), task_type: z.enum(['harvest', 'packing', 'livestock_prep', 'hybrid_pick_deliver']),
  pay_type: z.enum(['hourly', 'per_crate']), rate_cents: zCents.min(1), estimated_hours: z.number().positive().max(16),
  estimated_crates: z.number().int().min(0).nullish(), requires_cooler_vehicle: z.boolean().optional(), requires_heavy_lifting: z.boolean().optional(),
  wps_confirmed: z.boolean(), water_shade_confirmed: z.boolean(), start_time: z.string().datetime({ offset: true }), end_time: z.string().datetime({ offset: true }),
});

export const dispute = z.object({
  order_id: zId.optional(), shift_id: zId.optional(),
  category: z.enum(['missing_item', 'damaged', 'warm_item', 'weight_discrepancy', 'no_show', 'safety', 'other']),
  description: text(2000), requested_refund_cents: zCents.nullish(),
});
