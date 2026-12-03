/** Cloudflare R2 access over its S3-compatible API. R2 is strongly consistent for
 *  read-after-write, so a value written here reads back immediately. */
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

export const KEYWORDS_KEY = 'keywords.json';
export const DEVICES_KEY = 'devices.json';
export const LAST_RUN_KEY = 'last-run.json';

/** R2 reports a missing object as NoSuchKey; accept a bare 404 too, in case the
 *  S3-compatible layer only sets the status. */
function isMissing(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === 'NoSuchKey' || e?.$metadata?.httpStatusCode === 404;
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`missing env ${name}`);
  return value;
}

let client: S3Client | null = null;

function s3(): S3Client {
  // Lazy, so importing this module during a build without env vars does not throw.
  if (!client) {
    client = new S3Client({
      region: 'auto',
      endpoint: `https://${env('R2_ACCOUNT_ID')}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: env('R2_ACCESS_KEY_ID'),
        secretAccessKey: env('R2_SECRET_ACCESS_KEY'),
      },
      // Newer aws-sdk versions add CRC32 integrity headers by default, which some
      // S3-compatible backends reject. Keep them off unless an operation requires them.
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }
  return client;
}

const bucket = () => env('R2_BUCKET');

export async function readJson<T>(key: string): Promise<T | null> {
  try {
    const res = await s3().send(new GetObjectCommand({ Bucket: bucket(), Key: key }));
    const text = await res.Body!.transformToString();
    return JSON.parse(text) as T;
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

export async function writeJson(key: string, value: unknown): Promise<void> {
  await s3().send(
    new PutObjectCommand({
      Bucket: bucket(),
      Key: key,
      Body: JSON.stringify(value),
      ContentType: 'application/json; charset=utf-8',
    }),
  );
}

/** Stream an object straight through to the caller (used by /devices.json). */
export async function getObject(key: string) {
  try {
    const res = await s3().send(new GetObjectCommand({ Bucket: bucket(), Key: key }));
    return {
      body: res.Body!.transformToWebStream(),
      etag: res.ETag,
      length: res.ContentLength,
    };
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

/** Write a plain-text object (used for log bodies under the `logs/` prefix). */
export async function putText(key: string, text: string): Promise<void> {
  await s3().send(
    new PutObjectCommand({
      Bucket: bucket(),
      Key: key,
      Body: text,
      ContentType: 'text/plain; charset=utf-8',
    }),
  );
}

/** Read a plain-text object. Returns null when it is gone (expired by the lifecycle rule). */
export async function getText(key: string): Promise<string | null> {
  try {
    const res = await s3().send(new GetObjectCommand({ Bucket: bucket(), Key: key }));
    return await res.Body!.transformToString();
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}
