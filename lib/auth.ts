import { timingSafeEqual } from 'node:crypto';

export const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });

export const unauthorized = () =>
  new Response('Unauthorized', {
    status: 401,
    headers: { 'WWW-Authenticate': 'Basic realm="halagames-device", charset="UTF-8"' },
  });

/** Constant-time compare of two secrets given as strings. */
function secretEquals(got: string, expected: string): boolean {
  const a = Buffer.from(got, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** HTTP Basic, password only (the username is ignored). Fails closed when
 *  ADMIN_PASSWORD is unset, so a misconfigured deploy is locked, not open. */
export function authorized(req: Request): boolean {
  const expected = process.env.ADMIN_PASSWORD;
  const header = req.headers.get('authorization') ?? '';
  if (!expected || !header.startsWith('Basic ')) return false;
  let decoded: string;
  try {
    decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  } catch {
    return false;
  }
  const sep = decoded.indexOf(':');
  if (sep < 0) return false;
  return secretEquals(decoded.slice(sep + 1), expected);
}

/** Machine auth for log ingest: `x-api-key`. Fails closed when LOG_INGEST_KEY is unset. */
export function ingestAuthorized(req: Request): boolean {
  const expected = process.env.LOG_INGEST_KEY;
  const got = req.headers.get('x-api-key');
  if (!expected || !got) return false;
  return secretEquals(got, expected);
}
