import { env } from '@/server/env';
import { route } from '@/server/http';

const SIZES: Record<string, string> = { 'gemma-4-e2b': 'about 2.6 GB', 'functiongemma-270m': 'about 300 MB' };
const PURPOSE: Record<string, string> = { 'gemma-4-e2b': 'Photo checks (cooler, packaging, meat labels)', 'functiongemma-270m': 'Voice commands without signal' };

/** GET /api/v1/ai/device-models: which on-device Gemma models the app may download, and from where (https only). */
export const GET = route({ roles: ['farmer', 'gig_worker'], limit: 'read' }, () => ({
  models: Object.entries(env.deviceModelUrls)
    .filter(([, url]) => !!url && url.startsWith('https://'))
    .map(([name, url]) => ({ name, url, size: SIZES[name] ?? null, purpose: PURPOSE[name] ?? null })),
}));
