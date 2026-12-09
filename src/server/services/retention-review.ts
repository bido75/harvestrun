// Daily retention review (POST /api/cron/retention-review). It only reports. It counts the records whose
// retention window has passed and that are not on litigation hold, and writes one automated audit row.
// It never deletes or anonymizes anything: purging needs counsel sign-off and a separate, reviewed job.
import { asService, pool } from '../db';
import { log } from '../http';
import { adminAudit } from './admin-audit';
import { purgeCandidates } from './retention';

const LOCK_KEY = 0x48525252; // "HRRR"

export async function runRetentionReview(now = new Date()) {
  const lock = await pool().connect();
  try {
    const got = await lock.query<{ ok: boolean }>('select pg_try_advisory_lock($1) as ok', [LOCK_KEY]);
    if (!got.rows[0]?.ok) return null;
    const candidates = await asService((c) => purgeCandidates(c, 5000));
    const byEntity: Record<string, number> = {};
    for (const r of candidates) byEntity[r.entity_type] = (byEntity[r.entity_type] ?? 0) + 1;
    await asService((c) => adminAudit(c, {
      adminId: null, action: 'retention.review', targetType: 'system', targetId: 'retention',
      note: 'Daily retention review (report only, nothing deleted)', next: { candidates: candidates.length, by_entity: byEntity },
    }));
    log('info', { msg: 'retention review', candidates: candidates.length, by_entity: byEntity, at: now.toISOString() });
    return { candidates: candidates.length, by_entity: byEntity, deleted: 0 };
  } finally {
    await lock.query('select pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => undefined);
    lock.release();
  }
}
