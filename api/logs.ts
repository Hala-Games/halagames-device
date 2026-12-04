import { authorized, ingestAuthorized, json, unauthorized } from '../lib/auth.js';
import { BadRequest, Conflict, detail, ingest, list, maybePrune } from '../lib/logs.js';

/** Ingest. Authenticated with `x-api-key`, not Basic, because the caller is a game client.
 *  No CSRF guard is needed: a browser never attaches that header on its own. */
export async function POST(req: Request) {
  if (!ingestAuthorized(req)) return json({ error: 'unauthorized' }, 401);

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return json({ error: 'invalid json' }, 400);

  try {
    const meta = await ingest({
      content: body.content,
      gameId: body.gameId,
      levelId: body.levelId,
      type: body.type,
      draft: body.draft,
      id: body.id,
    });
    await maybePrune();
    return json(meta, 201);
  } catch (err) {
    if (err instanceof BadRequest) return json({ error: err.message }, 400);
    if (err instanceof Conflict) return json({ error: err.message }, 409);
    throw err;
  }
}

/** Listing and detail, both behind the existing admin password.
 *  `?id=` returns one log with its body; otherwise a filtered, sorted page of metadata. */
export async function GET(req: Request) {
  if (!authorized(req)) return unauthorized();
  const p = new URL(req.url).searchParams;

  // The admin page always parses the body as JSON, so a thrown error (missing D1 env,
  // D1 unreachable) has to come back as JSON too, not as Vercel's HTML 500 page.
  try {
    const id = p.get('id');
    if (id) {
      const found = await detail(id);
      if (!found) return json({ error: 'not found' }, 404);
      if (found.content === null) return json({ ...found, error: 'body expired' }, 404);
      return json(found);
    }

    return json(
      await list({
        page: Number(p.get('page')) || 1,
        limit: Number(p.get('limit')) || 20,
        sort: p.get('sort') ?? 'desc',
        gameId: p.get('gameId') ?? '',
        levelId: p.get('levelId') ?? '',
        type: p.get('type') ?? '',
      }),
    );
  } catch (err) {
    if (err instanceof BadRequest) return json({ error: err.message }, 400);
    return json({ error: err instanceof Error ? err.message : String(err) }, 502);
  }
}
