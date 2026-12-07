// Photo/document storage: S3-compatible bucket (AWS S3, Supabase Storage S3 endpoint, MinIO)
// via SigV4, or a local directory. Objects are only served through authorized API routes.
import { createHash, createHmac } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { env } from '../env';

const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest();
const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

function s3Url(key: string) {
  const base = env.s3.endpoint ?? `https://s3.${env.s3.region}.amazonaws.com`;
  return `${base.replace(/\/$/, '')}/${env.s3.bucket}/${key.split('/').map(encodeURIComponent).join('/')}`;
}

function sign(method: string, url: URL, body: Buffer | '', contentType?: string) {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const payloadHash = sha(body);
  const headers: Record<string, string> = { host: url.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  if (contentType) headers['content-type'] = contentType;
  const signed = Object.keys(headers).sort();
  const canonical = [method, url.pathname, url.searchParams.toString(), signed.map((h) => `${h}:${headers[h]}\n`).join(''), signed.join(';'), payloadHash].join('\n');
  const scope = `${date}/${env.s3.region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha(canonical)].join('\n');
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${env.s3.secretAccessKey}`, date), env.s3.region), 's3'), 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(toSign).digest('hex');
  return {
    ...headers,
    Authorization: `AWS4-HMAC-SHA256 Credential=${env.s3.accessKeyId}/${scope}, SignedHeaders=${signed.join(';')}, Signature=${signature}`,
  };
}

export const storageKind = (): 's3' | 'local' => (env.s3.bucket && env.s3.accessKeyId && env.s3.secretAccessKey ? 's3' : 'local');

export async function putObject(key: string, data: Buffer, contentType: string) {
  if (storageKind() === 's3') {
    const url = new URL(s3Url(key));
    const r = await fetch(url, { method: 'PUT', headers: sign('PUT', url, data, contentType), body: new Uint8Array(data) });
    if (!r.ok) throw new Error(`S3 upload failed (${r.status})`);
    return;
  }
  const path = localPath(key);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data);
}

export async function getObject(key: string, storage: 's3' | 'local'): Promise<Buffer> {
  if (storage === 's3') {
    const url = new URL(s3Url(key));
    const r = await fetch(url, { headers: sign('GET', url, '') });
    if (!r.ok) throw new Error(`S3 download failed (${r.status})`);
    return Buffer.from(await r.arrayBuffer());
  }
  return readFile(localPath(key));
}

function localPath(key: string) {
  const root = resolve(env.localStorageDir);
  const p = resolve(join(root, key));
  if (!p.startsWith(root)) throw new Error('Invalid object key');
  return p;
}
