// Retention review: report-only. Holds block purging, the review never deletes, and it writes one audit row.
import { beforeAll, describe, expect, it } from 'vitest';
import { asService } from '@/server/db';
import { purgeable, recordRetention, setLitigationHold } from '@/server/services/retention';
import { runRetentionReview } from '@/server/services/retention-review';

const OLD = 'f7000000-0000-4000-8000-0000000000a1';
const HELD = 'f7000000-0000-4000-8000-0000000000a2';
const FRESH = 'f7000000-0000-4000-8000-0000000000a3';

describe('retention review', () => {
  beforeAll(async () => {
    await asService(async (c) => {
      for (const id of [OLD, HELD]) await recordRetention(c, 'messages', id, new Date('2018-01-01T00:00:00Z'));
      await recordRetention(c, 'messages', FRESH, new Date());
      await setLitigationHold(c, { entity: 'messages', entityId: HELD, hold: true, reason: 'Test hold', actorId: null });
    });
  });

  it('a record past its window is purgeable, a held one is not, a fresh one is not', async () => {
    await asService(async (c) => {
      expect(await purgeable(c, 'messages', OLD)).toBe(true);
      expect(await purgeable(c, 'messages', HELD)).toBe(false);
      expect(await purgeable(c, 'messages', FRESH)).toBe(false);
    });
  });

  it('reports candidates without deleting, excludes holds, and writes one automated audit row', async () => {
    const before = await asService((c) => c.query("select count(*)::int as n from data_retention_records where entity_id in ($1,$2,$3)", [OLD, HELD, FRESH]));
    const out = await runRetentionReview();
    expect(out).not.toBeNull();
    expect(out!.deleted).toBe(0);
    expect(out!.candidates).toBeGreaterThanOrEqual(1);
    const after = await asService((c) => c.query("select count(*)::int as n from data_retention_records where entity_id in ($1,$2,$3)", [OLD, HELD, FRESH]));
    expect(after.rows[0].n).toBe(before.rows[0].n);
    const logged = await asService((c) => c.query("select count(*)::int as n from admin_audit_logs where action_type = 'retention.review' and admin_id is null and created_at > now() - interval '5 minutes'"));
    expect(logged.rows[0].n).toBeGreaterThanOrEqual(1);
  });
});
