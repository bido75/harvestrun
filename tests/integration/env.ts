// Integration tests run against a real Postgres+PostGIS database (TEST_DATABASE_URL), reset and seeded
// before the run. Providers run in their local modes (ledger payments, estimated routes, local storage).
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:54329/harvestrun_test';
process.env.AUTH_SECRET = 'test-secret-test-secret-test-secret-0123456789';
process.env.AUTH_DEV_CODES = '1';
process.env.LOG_REQUESTS = '0';
process.env.LOCAL_STORAGE_DIR = '/tmp/harvestrun-test-storage';
for (const k of ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'MAPBOX_ACCESS_TOKEN', 'EXPO_PUBLIC_MAPBOX_TOKEN', 'TWILIO_ACCOUNT_SID', 'RESEND_API_KEY', 'S3_BUCKET', 'CHECKR_API_KEY', 'CHECKR_WEBHOOK_SECRET', 'TWILIO_CONVERSATIONS_SERVICE_SID', 'STRIPE_TAX_ENABLED', 'CRON_SECRET']) delete process.env[k];
