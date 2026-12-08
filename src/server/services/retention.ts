// Data retention metadata and litigation holds (Data Retention Policy, Classes A-F). Every record that
// must outlive its source (identity checks, tax forms, gig telemetry, messages, incidents, legal
// acceptances) gets one row here. Cleanup and anonymization code must ask purgeable() first: a record on
// litigation hold, or still inside its window, is never deleted.
import { canPurge, RETENTION_CLASS, retainUntil, type RetentionEntity } from '@/domain/worker-gates';
import { many, one, type Db } from '../db';
import { invalid } from '../errors';
import { adminAudit } from './admin-audit';

/** Idempotent: the first call fixes the window; later calls return the existing row. */
export async function recordRetention(c: Db, entity: RetentionEntity, entityId: string, from = new Date()) {
  await c.query(
    `insert into data_retention_records (entity_type, entity_id, retention_class, retain_until) values ($1, $2, $3, $4)
     on conflict (entity_type, entity_id) do nothing`,
    [entity, entityId, RETENTION_CLASS[entity], retainUntil(entity, from)]);
  return one<{ id: string; retention_class: string; retain_until: string; litigation_hold: boolean }>(c,
    'select id, retention_class, retain_until, litigation_hold from data_retention_records where entity_type = $1 and entity_id = $2', [entity, entityId]);
}

/** Place or lift a hold. Placing one creates the retention row if it does not exist yet. */
export async function setLitigationHold(c: Db, p: { entity: RetentionEntity; entityId: string; hold: boolean; reason: string | null; actorId: string | null; ip?: string }) {
  if (p.hold && !p.reason?.trim()) throw invalid('Give a reason for the litigation hold');
  const before = await recordRetention(c, p.entity, p.entityId);
  await c.query(
    `update data_retention_records set litigation_hold = $3, hold_reason = case when $3 then $4 else hold_reason end,
       hold_set_by = $5, hold_set_at = now() where entity_type = $1 and entity_id = $2`,
    [p.entity, p.entityId, p.hold, p.reason?.trim() ?? null, p.actorId]);
  await adminAudit(c, { adminId: p.actorId, action: p.hold ? 'retention.hold_placed' : 'retention.hold_lifted', targetType: p.entity, targetId: p.entityId,
    note: p.reason, prev: { litigation_hold: before?.litigation_hold ?? false }, next: { litigation_hold: p.hold }, ip: p.ip });
}

/** True when the record may be deleted or anonymized now. Records without a retention row are kept (fail closed). */
export async function purgeable(c: Db, entity: RetentionEntity, entityId: string, now = new Date()) {
  const r = await one<{ retain_until: string; litigation_hold: boolean }>(c,
    'select retain_until, litigation_hold from data_retention_records where entity_type = $1 and entity_id = $2', [entity, entityId]);
  return !!r && canPurge(r, now);
}

/** Records whose window has passed and that are not on hold: the input to any cleanup job. */
export async function purgeCandidates(c: Db, limit = 500) {
  return many<{ entity_type: RetentionEntity; entity_id: string; retain_until: string }>(c,
    'select entity_type, entity_id, retain_until from data_retention_records where not litigation_hold and retain_until < now() order by retain_until limit $1', [limit]);
}

/** Any active hold on records tied to this user (identity, legal acceptances, incidents they are part of). */
export async function userHasLitigationHold(c: Db, userId: string) {
  const r = await one<{ held: boolean }>(c,
    `select exists (
       select 1 from data_retention_records r
        where r.litigation_hold and (
          (r.entity_type = 'identity' and r.entity_id = $1)
          or (r.entity_type = 'legal_insurance' and r.entity_id in (select id from user_legal_acceptances where user_id = $1))
          or (r.entity_type = 'incident' and r.entity_id in (select id from safety_incidents where $1 in (reporter_id, subject_user_id))))
     ) or exists (select 1 from safety_incidents i where i.litigation_hold and $1 in (i.reporter_id, i.subject_user_id)) as held`, [userId]);
  return !!r?.held;
}
