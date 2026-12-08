import { notFound } from '@/server/errors';
import { route, z, zId } from '@/server/http';
import { farm, zFix, zPoint } from '@/server/schemas';
import * as ob from '@/server/services/onboarding';
import { submitDriverDocs } from '@/server/services/admin-console';

const returnPath = z.object({ return_path: z.string().regex(/^\/[A-Za-z0-9/_-]*$/).default('/') });

/** POST /api/onboarding/:step. Each step is role-gated; the database re-checks ownership with RLS. */
const steps: Record<string, ReturnType<typeof route<any, any>>> = {
  'customer-profile': route({ roles: ['customer'], body: z.object({ cold_chain_notes: z.string().max(500).nullish(), allergen_notes: z.string().max(500).nullish() }) },
    ({ ctx, body }) => ob.saveCustomerProfile(ctx.userId, body)),
  address: route({ roles: ['customer'], body: z.object({ label: z.string().trim().min(1).max(40), address: z.string().trim().min(5).max(300), location: zPoint.optional(), gate_notes: z.string().max(300).nullish(), is_default: z.boolean().optional() }) },
    ({ ctx, body }) => ob.addAddress(ctx.userId, body)),
  'payment-method': route({ roles: ['customer', 'farmer'], body: returnPath }, ({ ctx, body }) => ob.startPaymentMethodSetup(ctx.userId, body.return_path)),
  'payment-method-refresh': route({ roles: ['customer', 'farmer'], body: z.object({ session_id: z.string().regex(/^cs_[A-Za-z0-9_]+$/).optional() }) },
    ({ ctx, body }) => ob.syncPaymentMethod(ctx.userId, body.session_id)),
  payouts: route({ roles: ['farmer', 'gig_worker'], body: returnPath.extend({ kind: z.enum(['farmer', 'gig_worker']) }) },
    ({ ctx, body }) => ob.startPayoutOnboarding(ctx.userId, body.kind, body.return_path)),
  'payouts-refresh': route({ roles: ['farmer', 'gig_worker'] }, ({ ctx }) => ob.refreshPayoutStatus(ctx.userId)),
  'payouts-dashboard': route({ roles: ['farmer', 'gig_worker'] }, ({ ctx }) => ob.payoutDashboard(ctx.userId)),
  farm: route({ roles: ['farmer'], body: farm.extend({ farm_id: zId.optional() }) }, ({ ctx, body }) => { const { farm_id, ...f } = body; return ob.upsertFarm(ctx.userId, f, farm_id); }),
  attest: route({ roles: ['farmer'], body: z.object({ farm_id: zId, fsma: z.boolean().optional(), cold_storage: z.boolean().optional(), wps: z.boolean().optional() }) },
    ({ ctx, body, ip }) => ob.attestFarm(ctx.userId, body.farm_id, body, ip)),
  'compliance-doc': route({ roles: ['farmer'], body: z.object({ farm_id: zId, doc_type: z.enum(['usda_grant_of_inspection', 'state_meat_inspection', 'fsma_attestation', 'wps_attestation', 'cold_storage', 'liability_insurance', 'other']), upload_id: zId, inspection_number: z.string().trim().max(60).nullish(), expires_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish() }) },
    ({ ctx, body, ip }) => ob.submitComplianceDoc(ctx.userId, body.farm_id, body, ip)),
  vin: route({ roles: ['gig_worker'], limit: 'auth', body: z.object({ vin: z.string().trim().min(11).max(25) }) },
    ({ ctx, body, ip }) => ob.verifyVehicle(ctx.userId, body.vin, ip)),
  'background-check': route({ roles: ['gig_worker'], limit: 'auth' }, ({ ctx, ip }) => ob.startBackgroundCheck(ctx.userId, ip)),
  'background-check-refresh': route({ roles: ['gig_worker'] }, ({ ctx }) => ob.refreshBackgroundCheck(ctx.userId)),
  w9: route({ roles: ['farmer', 'gig_worker'], body: z.object({
      legal_name: z.string().trim().min(2).max(120),
      tax_classification: z.enum(['individual', 'sole_proprietor', 'llc', 'c_corp', 's_corp', 'partnership', 'other']),
      tin_last4: z.string().regex(/^\d{4}$/),
      signature_name: z.string().trim().min(2).max(120),
      certify: z.literal(true),
    }) },
    ({ ctx, body, ip }) => ob.submitW9(ctx.userId, body, ip)),
  'emergency-contact': route({ roles: ['gig_worker'], body: z.object({ name: z.string().trim().min(2).max(80), phone: z.string().regex(/^\+[1-9]\d{7,14}$/) }) },
    ({ ctx, body }) => ob.saveEmergencyContact(ctx.userId, body)),
  'worker-profile': route({ roles: ['gig_worker'], body: z.object({ vehicle_type: z.enum(['sedan', 'suv', 'pickup_truck', 'refrigerated_van']), vehicle_description: z.string().max(120).nullish(), license_last4: z.string().regex(/^[A-Za-z0-9]{4}$/).nullish() }) },
    ({ ctx, body }) => ob.saveWorkerProfile(ctx.userId, body)),
  'contractor-agreement': route({ roles: ['gig_worker'] }, ({ ctx, ip, request }) => ob.acceptContractorAgreement(ctx.userId, ip, request.headers.get('user-agent'))),
  // 3-tier verification inputs
  identity: route({ roles: ['customer', 'farmer', 'gig_worker'], body: z.object({ date_of_birth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), state_code: z.string().regex(/^[A-Za-z]{2}$/) }) },
    ({ ctx, body, ip }) => ob.saveIdentityBasics(ctx.userId, body, ip)),
  'identity-doc': route({ roles: ['gig_worker'], body: z.object({ upload_id: zId, doc_type: z.enum(['state_id', 'passport', 'drivers_license', 'other']) }) },
    ({ ctx, body }) => ob.submitIdentityDoc(ctx.userId, body)),
  'gps-permission': route({ roles: ['gig_worker'], body: z.object({ granted: z.boolean() }) }, ({ ctx, body }) => ob.setGpsPermission(ctx.userId, body.granted)),
  'equipment-operator': route({ roles: ['gig_worker'], body: z.object({ experience: z.string().trim().min(10).max(1000) }) },
    ({ ctx, body }) => ob.requestEquipmentOperator(ctx.userId, body.experience)),
  'driver-docs': route({ roles: ['gig_worker'], body: z.object({ insurance_policy_number: z.string().trim().min(3).max(60), insurance_expires_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      insurance_upload_id: zId, license_expires_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), license_upload_id: zId }) },
    ({ ctx, body }) => submitDriverDocs(ctx.userId, body)),
  cooler: route({ roles: ['gig_worker'], body: z.object({ upload_id: zId }) }, ({ ctx, body }) => ob.submitCoolerVerification(ctx.userId, body.upload_id)),
  'farm-labor': route({ roles: ['gig_worker'] }, ({ ctx }) => ob.requestFarmLabor(ctx.userId)),
  online: route({ roles: ['gig_worker'], body: z.object({ online: z.boolean(), location: zFix.partial({ accuracy_m: true }).optional() }) },
    ({ ctx, body }) => ob.setOnline(ctx.userId, body.online, body.location)),
  'push-token': route({ body: z.object({ token: z.string().min(10).max(200), platform: z.enum(['ios', 'android', 'web']) }) },
    ({ ctx, body }) => ob.registerPushToken(ctx.userId, body.token, body.platform)),
};

export async function POST(request: Request, params: Record<string, string>) {
  const h = steps[params.step];
  if (!h) return Response.json({ error: { code: 'not_found', message: notFound('Onboarding step').message } }, { status: 404 });
  return h(request, params);
}
