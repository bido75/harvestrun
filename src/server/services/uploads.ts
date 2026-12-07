import { createHash, randomUUID } from 'node:crypto';
import { asService, asUser, one } from '../db';
import { forbidden, invalid, notFound } from '../errors';
import { getObject, putObject, storageKind } from '../providers/storage';

const MIME: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'application/pdf': 'pdf' };
const MAX_BYTES = 10 * 1024 * 1024;
export const UPLOAD_KINDS = ['cooler_verification', 'cooler_pickup', 'delivery_proof', 'compliance_doc', 'selfie', 'chat_image', 'substitution', 'livestock_photo', 'other'] as const;
export type UploadKind = (typeof UPLOAD_KINDS)[number];

function sniff(buf: Buffer): string | null {
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  if (buf.subarray(4, 12).toString().startsWith('ftyphei') || buf.subarray(4, 12).toString().startsWith('ftypmif')) return 'image/heic';
  if (buf.subarray(0, 5).toString() === '%PDF-') return 'application/pdf';
  return null;
}

/** Validates type by magic bytes (not the client's claim), size, then stores and records it. */
export async function saveUpload(userId: string, kind: UploadKind, data: Buffer, claimedMime?: string) {
  if (!data.length) throw invalid('The file is empty');
  if (data.length > MAX_BYTES) throw invalid('Files must be 10 MB or smaller');
  const mime = sniff(data);
  if (!mime) throw invalid('Upload a JPEG, PNG, WEBP, HEIC photo or a PDF');
  if (kind !== 'compliance_doc' && mime === 'application/pdf') throw invalid('Upload a photo');
  if (claimedMime && claimedMime !== mime && !(claimedMime === 'image/jpg' && mime === 'image/jpeg')) {
    // trust the bytes, not the header
  }
  const key = `${kind}/${new Date().toISOString().slice(0, 10)}/${randomUUID()}.${MIME[mime]}`;
  await putObject(key, data, mime);
  return asUser(userId, (c) =>
    one<{ id: string }>(
      c,
      `insert into uploads (owner_id, kind, storage, object_key, mime_type, bytes, sha256) values ($1, $2, $3, $4, $5, $6, $7) returning id, kind, mime_type, bytes, created_at`,
      [userId, kind, storageKind(), key, mime, data.length, createHash('sha256').update(data).digest('hex')],
    ),
  );
}

/** Owner, admin, or a party to an order/compliance record that references the file may read it. */
export async function readUpload(userId: string, uploadId: string) {
  const row = await asService((c) =>
    one<{ storage: 's3' | 'local'; object_key: string; mime_type: string; allowed: boolean }>(
      c,
      `select u.storage, u.object_key, u.mime_type,
              (u.owner_id = $2
               or exists (select 1 from user_roles r where r.user_id = $2 and r.role = 'admin')
               or exists (select 1 from orders o join farms f on f.id = o.farm_id
                           where (o.cooler_photo_upload_id = u.id or o.delivery_photo_upload_id = u.id)
                             and $2 in (o.customer_id, o.driver_id, f.owner_id))
               or exists (select 1 from livestock_animals la where la.photo_upload_id = u.id)
               or exists (select 1 from masked_messages m join masked_threads t on t.id = m.thread_id
                           where m.upload_id = u.id and $2 = any(t.participants))) as allowed
         from uploads u where u.id = $1`,
      [uploadId, userId],
    ),
  );
  if (!row) throw notFound('File');
  if (!row.allowed) throw forbidden();
  return { data: await getObject(row.object_key, row.storage), mime: row.mime_type };
}

export async function assertOwnUpload(c: import('../db').Db, userId: string, uploadId: string, kinds: UploadKind[]) {
  const u = await one<{ owner_id: string; kind: UploadKind }>(c, 'select owner_id, kind from uploads where id = $1', [uploadId]);
  if (!u || u.owner_id !== userId) throw invalid('Upload the photo first');
  if (!kinds.includes(u.kind)) throw invalid(`Expected a ${kinds.join(' or ')} upload`);
}
