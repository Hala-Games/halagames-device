import {
  CSV_URL,
  DEFAULT_KEYWORDS,
  LIST_NAMES,
  decodeCsv,
  keywordHits,
  matchModels,
  normalizeKeywords,
  parseCsv,
  type Keywords,
  type ListName,
} from './lib';
import { ADMIN_HTML } from './ui';

export interface Env {
  DEVICE_KV: KVNamespace;
  DEVICE_BUCKET: R2Bucket;
  ADMIN_PASSWORD: string;
}

const KV_KEYWORDS = 'keywords';
const KV_LAST_RUN = 'last_run';
const R2_KEY = 'devices.json';

type LastRun = {
  startedAt: string;
  finishedAt?: string;
  ok: boolean;
  trigger: string;
  error?: string;
  rowCount?: number;
  counts?: Record<ListName, number>;
  durationMs?: number;
};

async function getKeywords(env: Env): Promise<Keywords> {
  const stored = await env.DEVICE_KV.get(KV_KEYWORDS, 'json');
  // Seed only when the key is absent, so deleting every keyword does not resurrect defaults.
  if (stored === null) return structuredClone(DEFAULT_KEYWORDS);
  return normalizeKeywords(stored);
}

/** Fetch -> parse -> match -> write R2. Never overwrites R2 unless the whole pipeline is good. */
async function refresh(env: Env, trigger: string, known?: Keywords): Promise<LastRun> {
  const t0 = Date.now();
  const startedAt = new Date().toISOString();
  const run: LastRun = { startedAt, ok: false, trigger };
  try {
    // KV is eventually consistent (and caches misses), so a just-written value may not read
    // back yet. Callers that already hold the keywords pass them in.
    const keywords = known ?? (await getKeywords(env));
    const res = await fetch(CSV_URL, { cf: { cacheTtl: 0 } });
    if (!res.ok) throw new Error(`source HTTP ${res.status}`);
    const rows = parseCsv(decodeCsv(await res.arrayBuffer()));
    const { rowCount, models, counts } = matchModels(rows, keywords);

    const payload = {
      generatedAt: new Date().toISOString(),
      trigger,
      source: CSV_URL,
      csvRows: rowCount,
      counts,
      keywords,
      ...models,
    };
    await env.DEVICE_BUCKET.put(R2_KEY, JSON.stringify(payload), {
      httpMetadata: { contentType: 'application/json; charset=utf-8' },
    });

    run.ok = true;
    run.rowCount = rowCount;
    run.counts = counts;
  } catch (err) {
    run.error = err instanceof Error ? err.message : String(err);
  }
  run.finishedAt = new Date().toISOString();
  run.durationMs = Date.now() - t0;
  await env.DEVICE_KV.put(KV_LAST_RUN, JSON.stringify(run));
  return run;
}

function unauthorized() {
  return new Response('Unauthorized', {
    status: 401,
    headers: { 'WWW-Authenticate': 'Basic realm="halagames-device", charset="UTF-8"' },
  });
}

function timingSafeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  if (ea.byteLength !== eb.byteLength) return false;
  return crypto.subtle.timingSafeEqual(ea, eb);
}

function authorized(req: Request, env: Env): boolean {
  const header = req.headers.get('Authorization') ?? '';
  if (!header.startsWith('Basic ') || !env.ADMIN_PASSWORD) return false;
  let decoded: string;
  try {
    // atob throws on a malformed header; decode the bytes as UTF-8 so a non-ASCII
    // password still matches.
    const bytes = Uint8Array.from(atob(header.slice(6)), (c) => c.charCodeAt(0));
    decoded = new TextDecoder().decode(bytes);
  } catch {
    return false;
  }
  const sep = decoded.indexOf(':');
  if (sep < 0) return false;
  return timingSafeEqual(decoded.slice(sep + 1), env.ADMIN_PASSWORD);
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });

export default {
  async scheduled(_event: ScheduledController, env: Env) {
    const run = await refresh(env, 'cron');
    // Rethrow so the cron event is recorded as failed in the dashboard, not silently "ok".
    if (!run.ok) throw new Error(`refresh failed: ${run.error}`);
  },

  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);

    // Public output.
    if (url.pathname === '/devices.json') {
      const obj = await env.DEVICE_BUCKET.get(R2_KEY);
      if (!obj) return json({ error: 'not generated yet' }, 404);
      return new Response(obj.body, {
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'public, max-age=300',
          etag: obj.httpEtag,
        },
      });
    }

    if (!authorized(req, env)) return unauthorized();

    if (url.pathname === '/' && req.method === 'GET') {
      return new Response(ADMIN_HTML, {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }

    if (url.pathname === '/api/state' && req.method === 'GET') {
      const [keywords, lastRun] = await Promise.all([
        getKeywords(env),
        env.DEVICE_KV.get(KV_LAST_RUN, 'json'),
      ]);
      return json({ keywords, lastRun });
    }

    // Mutating endpoints require a JSON content-type: a cross-site form cannot send it,
    // so cached Basic-auth credentials cannot be replayed by another origin.
    const isJsonBody = (req.headers.get('content-type') ?? '').includes('application/json');

    if (url.pathname === '/api/keywords' && req.method === 'POST') {
      if (!isJsonBody) return json({ error: 'expected application/json' }, 415);
      const body = (await req.json().catch(() => null)) as
        | { action?: string; list?: string; keyword?: string }
        | null;
      if (!body) return json({ error: 'invalid json' }, 400);
      const { action, list, keyword } = body;
      if (!LIST_NAMES.includes(list as ListName)) return json({ error: 'invalid list' }, 400);
      const name = list as ListName;
      const kw = (keyword ?? '').trim();
      if (!kw || kw.length > 80) return json({ error: 'invalid keyword' }, 400);

      const keywords = await getKeywords(env);
      if (action === 'add') {
        if (!keywords[name].some((k) => k.toLowerCase() === kw.toLowerCase())) {
          keywords[name].push(kw);
        }
      } else if (action === 'delete') {
        keywords[name] = keywords[name].filter((k) => k.toLowerCase() !== kw.toLowerCase());
      } else {
        return json({ error: 'invalid action' }, 400);
      }
      await env.DEVICE_KV.put(KV_KEYWORDS, JSON.stringify(keywords));
      const run = await refresh(env, 'keyword-edit', keywords);
      return json({ keywords, lastRun: run });
    }

    if (url.pathname === '/api/run' && req.method === 'POST') {
      if (!isJsonBody) return json({ error: 'expected application/json' }, 415);
      return json({ lastRun: await refresh(env, 'manual') });
    }

    if (url.pathname === '/api/preview' && req.method === 'GET') {
      const keywords = await getKeywords(env);
      const res = await fetch(CSV_URL);
      if (!res.ok) return json({ error: `source HTTP ${res.status}` }, 502);
      const rows = parseCsv(decodeCsv(await res.arrayBuffer()));
      const all = LIST_NAMES.flatMap((n) => keywords[n]);
      return json({ hits: keywordHits(rows, [...new Set(all)]) });
    }

    return new Response('Not found', { status: 404 });
  },
} satisfies ExportedHandler<Env>;
