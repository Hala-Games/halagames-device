import { json } from '../lib/auth.js';
import { rawBody } from '../lib/logs.js';

/** The replay page is served from this origin and fetches a log body with JS, so
 *  it needs a CORS header from us. The bucket itself stays private: the body is
 *  streamed through this function, never read from R2 by the browser. */
const REPLAY_ORIGIN = 'https://devices.hala-remote.com';

const cors = {
  'access-control-allow-origin': REPLAY_ORIGIN,
  'access-control-allow-methods': 'GET, OPTIONS',
  'access-control-max-age': '86400',
  vary: 'origin',
};

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: cors });
}

/** Public, unauthenticated read of one log body, for `?replay_data=`.
 *  Anyone holding a log id can read that log; ids are random v4 UUIDs and are
 *  only handed out by the authenticated admin listing. Nothing else is exposed:
 *  an unknown or malformed id is a 404, and the R2 key is taken from the row. */
export async function GET(req: Request) {
  const id = new URL(req.url).searchParams.get('id') ?? '';

  try {
    const body = await rawBody(id);
    if (body === null) return json({ error: 'not found' }, 404, cors);
    return new Response(body, {
      headers: {
        ...cors,
        'content-type': 'text/plain; charset=utf-8',
        // A body never changes once written, so let the CDN keep it.
        'cache-control': 'public, max-age=60, s-maxage=3600',
      },
    });
  } catch (err) {
    return json({ error: err instanceof Error ? err.message : String(err) }, 502, cors);
  }
}
