import { asService, one } from '@/server/db';
import { notFound } from '@/server/errors';
import { route } from '@/server/http';

const KEYS: Record<string, string> = { privacy: 'privacy_policy', terms: 'tos' };

/** GET /api/legal/privacy | terms: the latest active version, public so carriers and visitors can read it without an account. */
export const GET = route({ public: true, limit: 'read' }, async ({ params }) => {
  const key = KEYS[params.doc];
  if (!key) throw notFound('Document');
  const d = await asService((c) => one<{ title: string; version: string; body_markdown: string; published_at: Date; enforced: boolean }>(c,
    `select title, version, body_markdown, published_at, enforced from legal_documents where doc_key = $1 and is_active and state_code is null
      order by published_at desc limit 1`, [key]));
  if (!d) throw notFound('Document');
  return { ...d, draft: /draft/i.test(d.version) };
});
