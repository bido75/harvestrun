import { asService } from '@/server/db';
import { env, modes } from '@/server/env';
import { productionConfigProblems } from '@/server/production-guard';

/** GET /api/health: liveness plus database reachability and which providers are live vs local. */
export async function GET() {
  const started = Date.now();
  // In production a host health check fails the deploy while the startup guard would refuse requests.
  // Only variable names are listed, never values.
  const problems = env.isProduction ? productionConfigProblems() : [];
  if (problems.length) return Response.json({ ok: false, config: { ok: false, problems }, providers: modes() }, { status: 503 });
  try {
    const r = await asService((c) => c.query<{ postgis: string }>('select postgis_lib_version() as postgis'));
    return Response.json({ ok: true, db: { ok: true, ms: Date.now() - started, postgis: r.rows[0].postgis }, providers: modes(), time: new Date().toISOString() });
  } catch (e) {
    return Response.json({ ok: false, db: { ok: false, error: String((e as Error).message ?? e) }, providers: modes() }, { status: 503 });
  }
}
