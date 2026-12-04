import { ingestAuthorized, json } from '../lib/auth.js';
import { BadRequest, confirm } from '../lib/logs.js';

/** Settle a draft log within its 5-minute window: `{"action":"keep"}` makes it
 *  official now, `{"action":"delete"}` drops it.
 *
 *  Authenticated with `x-api-key`, like ingest — the same game client calls both.
 *  No CORS headers, unlike `api/logs-raw.ts`: this is called by the game process,
 *  not by a browser on another origin. */
export async function POST(req: Request) {
  if (!ingestAuthorized(req)) return json({ error: 'unauthorized' }, 401);

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return json({ error: 'invalid json' }, 400);

  const id = new URL(req.url).searchParams.get('id') ?? '';

  try {
    const res = await confirm(id, body.action);
    if (!res.ok) return json({ error: res.error }, res.status);
    return json({ id, action: res.action });
  } catch (err) {
    if (err instanceof BadRequest) return json({ error: err.message }, 400);
    // Never let Vercel's HTML error page reach a client that parses JSON.
    return json({ error: err instanceof Error ? err.message : String(err) }, 502);
  }
}
