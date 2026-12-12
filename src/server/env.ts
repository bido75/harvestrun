// Server configuration. Every external service has a real mode (keys present) and an
// explicit local mode. The active modes are reported by /api/health and shown in the UI.

const read = (k: string) => {
  const v = process.env[k];
  return v && v.trim() ? v.trim() : undefined;
};

export const env = {
  databaseUrl: read('DATABASE_URL'),
  authSecret: read('AUTH_SECRET'),
  appOrigins: (read('APP_ORIGINS') ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  publicUrl: read('PUBLIC_APP_URL') ?? 'http://localhost:8081',
  isProduction: process.env.NODE_ENV === 'production',
  devAuthCodes: read('AUTH_DEV_CODES') === '1' && process.env.NODE_ENV !== 'production',
  stripeSecretKey: read('STRIPE_SECRET_KEY'),
  stripeWebhookSecret: read('STRIPE_WEBHOOK_SECRET'),
  mapboxToken: read('MAPBOX_ACCESS_TOKEN') ?? read('EXPO_PUBLIC_MAPBOX_TOKEN'),
  twilioSid: read('TWILIO_ACCOUNT_SID'),
  twilioToken: read('TWILIO_AUTH_TOKEN'),
  twilioFrom: read('TWILIO_FROM_NUMBER'),
  maskedCalls: read('MASKED_CALLS_ENABLED') === '1',
  resendKey: read('RESEND_API_KEY'),
  emailFrom: read('EMAIL_FROM') ?? 'HarvestRun <no-reply@harvestrun.app>',
  s3: {
    endpoint: read('S3_ENDPOINT'),
    region: read('S3_REGION') ?? 'us-east-1',
    bucket: read('S3_BUCKET'),
    accessKeyId: read('S3_ACCESS_KEY_ID'),
    secretAccessKey: read('S3_SECRET_ACCESS_KEY'),
  },
  localStorageDir: read('LOCAL_STORAGE_DIR') ?? '.storage',
  claimLeaseMinutes: Number(read('CLAIM_LEASE_MINUTES') ?? 10),
  checkr: {
    apiKey: read('CHECKR_API_KEY'),
    // Staging while developing; switch to https://api.checkr.com/v1 with a live key in production.
    baseUrl: (read('CHECKR_API_BASE') ?? 'https://api.checkr-staging.com/v1').replace(/\/$/, ''),
    // Checkr signs webhooks with the account's secret API key unless a separate secret is set.
    webhookSecret: read('CHECKR_WEBHOOK_SECRET') ?? read('CHECKR_API_KEY'),
    packageSlug: read('CHECKR_PACKAGE') ?? 'driver_pro',
    workState: read('CHECKR_WORK_STATE') ?? 'MD',
    workCity: read('CHECKR_WORK_CITY'),
  },
  nhtsaBaseUrl: (read('NHTSA_VPIC_BASE') ?? 'https://vpic.nhtsa.dot.gov/api').replace(/\/$/, ''),
  stripeTax: read('STRIPE_TAX_ENABLED') === '1',
  stripeTaxCodeFood: read('STRIPE_TAX_CODE_FOOD') ?? 'txcd_40040000',
  stripeTaxCodeDelivery: read('STRIPE_TAX_CODE_DELIVERY') ?? 'txcd_92010001',
  twilioConversationsService: read('TWILIO_CONVERSATIONS_SERVICE_SID'),
  // Backup phone verification (OTP fallback) when the primary SMS code fails or never arrives.
  otpFallback: {
    twilioVerifyServiceSid: read('TWILIO_VERIFY_SERVICE_SID'),
    firebaseProjectId: read('FIREBASE_PROJECT_ID'),
    // Optional service account (the JSON key, on one line). Adds the "session not revoked" check.
    firebaseServiceAccountJson: read('FIREBASE_SERVICE_ACCOUNT_JSON'),
    providerTimeoutMs: Number(read('OTP_FALLBACK_PROVIDER_TIMEOUT_MS') ?? 8000),
  },
  cronSecret: read('CRON_SECRET'),
  // Marketing opt-in program (docs/compliance/SMS_MARKETING.md). Unset business details render as a
  // visible [PLACEHOLDER] in the public pages and texts, and the admin Marketing screen lists them.
  marketing: {
    legalName: read('MARKETING_LEGAL_NAME'),
    supportEmail: read('SUPPORT_EMAIL'),
    supportPhone: read('SUPPORT_PHONE'),
    postalAddress: read('MARKETING_POSTAL_ADDRESS'),
    smsMaxPerMonth: Math.max(1, Math.min(60, Number(read('MARKETING_SMS_MAX_PER_MONTH') ?? 6) || 6)),
    emailFrom: read('MARKETING_EMAIL_FROM'),
    resendWebhookSecret: read('RESEND_WEBHOOK_SECRET'),
    // On (default): Twilio Advanced Opt-Out sends the STOP/START/HELP replies, so the app stays silent on those.
    twilioAdvancedOptOut: read('TWILIO_ADVANCED_OPT_OUT') !== '0',
  },
  safetyOpsPhone: read('SAFETY_OPS_PHONE'),
  // On-device model files (.litertlm) the phone downloads after install. Blank = that model is not offered.
  deviceModelUrls: {
    'gemma-4-e2b': read('AI_DEVICE_MODEL_URL_VISION') ?? 'https://huggingface.co/litert-community/gemma-4-E2B-it-litert-lm/resolve/main/gemma-4-E2B-it.litertlm',
    'functiongemma-270m': read('AI_DEVICE_MODEL_URL_TOOLS'),
  } as Record<string, string | undefined>,
};

export const modes = () => ({
  payments: env.stripeSecretKey ? (env.stripeSecretKey.startsWith('sk_live') ? 'stripe-live' : 'stripe-test') : 'ledger',
  maps: env.mapboxToken ? 'mapbox' : 'estimate',
  sms: env.twilioSid && env.twilioToken && env.twilioFrom ? 'twilio' : 'in-app',
  otp_fallback: [env.otpFallback.firebaseProjectId ? 'firebase-phone' : null, env.twilioSid && env.twilioToken && env.otpFallback.twilioVerifyServiceSid ? 'twilio-verify' : null]
    .filter(Boolean).join('+') || 'off',
  email: env.resendKey ? 'resend' : env.devAuthCodes ? 'dev-codes' : 'disabled',
  storage: env.s3.bucket && env.s3.accessKeyId ? 's3' : 'local',
  realtime: 'postgres-listen-sse',
  background_checks: env.checkr.apiKey ? (env.checkr.baseUrl.includes('staging') ? 'checkr-staging' : 'checkr-live') : 'unconfigured',
  vin_decoder: 'nhtsa-vpic',
  tax: env.stripeTax && env.stripeSecretKey ? 'stripe-tax' : 'none',
  masked_chat: env.twilioConversationsService ? 'in-app+twilio-conversations' : 'in-app',
  masked_calls: env.maskedCalls && env.twilioSid && env.twilioToken && env.twilioFrom ? 'twilio-bridge' : 'off',
  watchdog: env.cronSecret ? 'cron-endpoint' : 'cron-endpoint-unsecured-dev',
});

export function requireAuthSecret(): string {
  if (!env.authSecret || env.authSecret.length < 32) {
    throw new Error('AUTH_SECRET must be set to a random string of at least 32 characters');
  }
  return env.authSecret;
}
