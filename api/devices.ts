import { DEVICES_KEY, getObject } from '../lib/store.js';

/** Public read of the generated list. Cached at the CDN so client traffic does not
 *  hit R2 or this function on every request. */
export async function GET() {
  const obj = await getObject(DEVICES_KEY);
  if (!obj) {
    return new Response(JSON.stringify({ error: 'not generated yet' }), {
      status: 404,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  }
  return new Response(obj.body as unknown as ReadableStream, {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, max-age=60, s-maxage=300, stale-while-revalidate=86400',
      ...(obj.etag ? { etag: obj.etag } : {}),
    },
  });
}
