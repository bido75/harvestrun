// zod request schemas shared by API routes.
import { z, zCents, zId, zLat, zLng } from './http';

export const zEmail = z.string().trim().toLowerCase().email().max(254);
export const zPoint = z.object({ lat: zLat, lng: zLng });
export const zFix = z.object({ lat: zLat, lng: zLng, accuracy_m: z.number().min(0).max(5000) });
export const zMode = z.enum(['express_delivery', 'scheduled_batch', 'hybrid_pick_deliver']);
export const zCategory = z.enum(['meat', 'produce', 'dairy', 'eggs', 'livestock']);
export const zRole = z.enum(['customer', 'farmer', 'gig_worker']);
export const zE164 = z.string().trim().regex(/^\+[1-9][0-9]{7,14}$/, 'Use international format, e.g. +15555550101');
const text = (max: number) => z.string().trim().min(1).max(max);
const optText = (max: number) => z.string().trim().max(max).nullish();

/** Marketing consent choices sent with a form. Only `true` opts in; an unchecked box is simply left out. */
export const zConsents = z.object({
  sms_transactional: z.boolean().optional(),
  sms_marketing: z.boolean().optional(),
  email_marketing: z.boolean().optional(),
});
const zPageUrl = z.string().trim().max(2000).nullish();
const zConsentVersion = z.string().trim().min(1).max(40);

export const marketing = {
  subscribe: z.object({
    first_name: text(80), last_name: optText(80), email: zEmail.nullish().or(z.literal('').transform(() => null)), phone: z.string().trim().max(30).nullish(),
    zip: z.string().trim().regex(/^[0-9]{5}$/, 'Enter a 5-digit ZIP code'),
    interested_as: z.array(z.enum(['customer', 'farmer', 'gig_worker'])).max(3).optional(),
    interests: z.array(z.enum(['produce', 'fruit_u_pick', 'eggs_dairy', 'meat_butchered', 'live_animals', 'bulk_orders'])).max(6).optional(),
    source: z.enum(['sms_opt_in_page', 'landing', 'subscribe_page', 'signup', 'checkout', 'order_delivered', 'profile', 'sms_keyword', 'admin_import']),
    page_url: zPageUrl, utm: z.record(z.string().regex(/^utm_[a-z]{2,10}$/), z.string().max(200)).optional(), timezone: z.string().max(64).nullish(),
    consents: zConsents, consent_version: zConsentVersion,
    website: z.string().max(200).nullish(),
  }),
  me: z.object({ consents: zConsents, consent_version: zConsentVersion, source: z.enum(['checkout', 'order_delivered', 'profile']), page_url: zPageUrl }),
  unsubscribe: z.object({
    email: zEmail.nullish().or(z.literal('').transform(() => null)), phone: z.string().trim().max(30).nullish(), channels: z.array(z.enum(['sms', 'email'])).max(2).optional(),
    token: z.string().trim().max(1000).nullish(), website: z.string().max(200).nullish(),
  }),
};

export const auth = {
  signup: z.object({ email: zEmail, password: z.string().min(1).max(200), full_name: text(120), phone: z.string().trim().regex(/^\+?[0-9 ()-]{7,20}$/).optional(), roles: z.array(zRole).min(1),
    consents: zConsents.optional(), consent_version: zConsentVersion.optional(), page_url: zPageUrl }),
  login: z.object({ email: zEmail, password: z.string().min(1).max(200) }),
  requestCode: z.object({ email: zEmail, purpose: z.enum(['login', 'reset_password', 'verify_email']) }),
  verifyCode: z.object({ email: zEmail, code: z.string().regex(/^\d{6}$/), purpose: z.enum(['login', 'verify_email']) }),
  reset: z.object({ email: zEmail, code: z.string().regex(/^\d{6}$/), password: z.string().min(1).max(200) }),
  refresh: z.object({ refresh_token: z.string().min(20).max(400) }),
  requestPhoneCode: z.object({ phone: z.string().trim().regex(/^\+[1-9][0-9]{7,14}$/, 'Use international format, e.g. +15555550101').optional() }),
  verifyPhone: z.object({ code: z.string().regex(/^\d{6}$/) }),
  otpFallbackStart: z.object({
    phone: zE164,
    purpose: z.enum(['onboarding', 'phone_change', 'recovery', 'mfa_fallback']),
    // firebase_phone: the app sends the text with Firebase; this call only checks eligibility and rate limits.
    provider: z.enum(['twilio_verify', 'firebase_phone']).default('twilio_verify'),
    channel: z.enum(['sms', 'call']).default('sms'),
    mfa_ticket: z.string().min(10).max(2000).optional(),
  }).refine((b) => b.provider === 'twilio_verify' || b.channel === 'sms', { message: 'Voice calls use twilio_verify' }),
  otpFallbackVerify: z.object({
    phone: zE164,
    purpose: z.enum(['onboarding', 'phone_change', 'recovery', 'mfa_fallback']),
    provider: z.enum(['twilio_verify', 'firebase_phone']),
    code: z.string().regex(/^\d{4,10}$/).optional(),
    id_token: z.string().min(20).max(8192).optional(),
    mfa_ticket: z.string().min(10).max(2000).optional(),
  }).refine((b) => (b.provider === 'firebase_phone' ? !!b.id_token : !!b.code), { message: 'Send the code (or the Firebase ID token for firebase_phone)' }),
};

export const farm = z.object({
  name: text(120), tagline: optText(200), description: optText(2000), address: text(300), location: zPoint.optional(),
  service_radius_miles: z.number().min(1).max(100).optional(), operating_hours: optText(200), pickup_instructions: optText(500),
  supports_express: z.boolean().optional(), supports_batch: z.boolean().optional(), supports_hybrid_pick: z.boolean().optional(),
  state_code: z.string().regex(/^[A-Za-z]{2}$/).nullish(),
});

export const item = z.object({
  name: text(120), description: optText(1000), emoji: optText(8), category: zCategory, unit: z.enum(['each', 'lb', 'oz', 'crate', 'dozen']),
  unit_price_cents: zCents.min(1), is_variable_weight: z.boolean(), estimated_weight_lbs: z.number().positive().max(500).nullish(),
  requires_cold_chain: z.boolean().optional(), prep_lead_minutes: z.number().int().min(0).max(24 * 60), stock_quantity: z.number().int().min(0).max(100000),
  is_available: z.boolean(),
});

export const itemPatch = z.object({
  harvested_now: z.boolean().optional(),
  is_available: z.boolean().optional(), stock_quantity: z.number().int().min(0).max(100000).optional(), unit_price_cents: zCents.min(1).optional(), archived: z.boolean().optional(),
});

export const zCutSheet = z.object({
  cuts: z.array(z.enum(['curry_stew_cubes', 'bone_in_chops_roasts', 'whole_primals', 'ground'])).min(1).max(4),
  keep_offal: z.boolean(), notes: optText(300),
});

/** A live animal listing (the herd manager's quick-add form). */
export const animal = z.object({
  ear_tag: z.string().trim().min(1).max(24).regex(/^[A-Za-z0-9-]+$/, 'Letters, numbers and dashes only'),
  species: z.enum(['goat', 'lamb', 'sheep', 'cattle', 'pig', 'poultry']), breed: text(80), sex: optText(40),
  age_months: z.number().int().min(0).max(240).nullish(), live_weight_lbs: z.number().positive().max(3000),
  dressed_yield_pct: z.number().min(30).max(75).optional(),
  price_basis: z.enum(['per_head', 'per_lb_live']), price_cents: zCents.min(1),
  photo_upload_id: zId.nullish(), slaughter_path: z.enum(['custom_exempt', 'usda_plant']),
  allows_butcher_delivery: z.boolean(), allows_live_pickup: z.boolean(), description: optText(1000),
}).refine((a) => a.allows_butcher_delivery || a.allows_live_pickup, { message: 'Offer butchering, live pickup or both', path: ['allows_live_pickup'] });

export const animalStatus = z.object({ status: z.enum(['available', 'reserved', 'in_processing']) });

export const checkout = z.object({
  farm_id: zId, mode: zMode, lines: z.array(z.object({ item_id: zId, quantity: z.number().int().min(1).max(100) })).min(1).max(50),
  address_id: zId.optional(), address: z.string().trim().min(5).max(300).optional(), location: zPoint.optional(),
  delivery_notes: optText(500), tip_cents: zCents.max(50_000).default(0), batch_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  livestock: z.object({
    fulfillment: z.enum(['butcher_delivery', 'live_pickup']),
    bill_of_sale_accepted: z.literal(true, { message: 'Accept the bill of sale to buy a live animal' }),
    cut_sheets: z.array(z.object({ item_id: zId }).extend(zCutSheet.shape)).max(20).default([]),
  }).optional(),
});

export const shift = z.object({
  title: text(120), description: optText(1000), task_type: z.enum(['harvest', 'packing', 'livestock_prep', 'hybrid_pick_deliver']),
  pay_type: z.enum(['hourly', 'per_crate']), rate_cents: zCents.min(1), estimated_hours: z.number().positive().max(16),
  estimated_crates: z.number().int().min(0).nullish(), requires_cooler_vehicle: z.boolean().optional(), requires_heavy_lifting: z.boolean().optional(),
  requires_equipment: z.boolean().optional(),
  wps_confirmed: z.boolean(), water_shade_confirmed: z.boolean(), start_time: z.string().datetime({ offset: true }), end_time: z.string().datetime({ offset: true }),
});

export const dispute = z.object({
  order_id: zId.optional(), shift_id: zId.optional(),
  category: z.enum(['missing_item', 'damaged', 'warm_item', 'weight_discrepancy', 'no_show', 'safety', 'other']),
  description: text(2000), requested_refund_cents: zCents.nullish(),
});
