// Append-only admin audit trail (admin_audit_logs). Every admin state change, approval, rejection,
// override and financial adjustment writes one row inside the same transaction as the change, so a
// change without its audit row cannot commit. Automated compliance actions use adminId = null.
import { many, one, type Db } from '../db';

export interface AdminAuditEntry {
  adminId: string | null;
  action: string;
  targetType: string;
  targetId: string;
  reasonCode?: string | null;
  note?: string | null;
  prev?: unknown;
  next?: unknown;
  ip?: string | null;
}

export async function adminAudit(c: Db, e: AdminAuditEntry) {
  await c.query(
    `insert into admin_audit_logs (admin_id, actor_sub_role, action_type, target_type, target_id, reason_code, note, previous_state, new_state, ip_address, prev_hash, row_hash)
     values ($1, (select string_agg(sub_role, ',' order by sub_role) from admin_roles where user_id = $1), $2, $3, $4, $5, $6, $7, $8, $9, '', '')`,
    [e.adminId, e.action, e.targetType, e.targetId, e.reasonCode ?? null, e.note ?? null,
     e.prev === undefined ? null : JSON.stringify(e.prev), e.next === undefined ? null : JSON.stringify(e.next), e.ip ?? null],
  );
}

export async function listAdminAudit(c: Db, f: { target_type?: string; target_id?: string; admin_id?: string; action?: string; before_id?: number; limit?: number }) {
  return many(c,
    `select a.id, a.admin_id, a.actor_sub_role, a.action_type, a.target_type, a.target_id, a.reason_code, a.note, a.previous_state, a.new_state,
            a.ip_address, a.created_at, a.row_hash, coalesce(u.full_name, 'HarvestRun automation') as admin_name
       from admin_audit_logs a left join users u on u.id = a.admin_id
      where ($1::text is null or a.target_type = $1) and ($2::text is null or a.target_id = $2) and ($3::uuid is null or a.admin_id = $3)
        and ($4::text is null or a.action_type like $4 || '%') and ($5::bigint is null or a.id < $5)
      order by a.id desc limit $6`,
    [f.target_type ?? null, f.target_id ?? null, f.admin_id ?? null, f.action ?? null, f.before_id ?? null, Math.min(f.limit ?? 100, 500)]);
}

/** Recompute the hash chain. Any edited, inserted-out-of-band or deleted row shows up as the first break. */
export async function verifyAdminAuditChain(c: Db) {
  const r = await one<{ rows: number; first_bad_id: number | null }>(c,
    `with ordered as (
       select a.id, a.prev_hash, a.row_hash, lag(a.row_hash) over (order by a.id) as expected_prev,
              app.admin_audit_row_hash(a.prev_hash, a) as recomputed
         from admin_audit_logs a
     )
     select count(*)::int as rows,
            min(id) filter (where prev_hash <> coalesce(expected_prev, 'genesis') or row_hash <> recomputed) as first_bad_id
       from ordered`);
  return { ok: r?.first_bad_id == null, rows: r?.rows ?? 0, first_bad_id: r?.first_bad_id ?? null };
}
