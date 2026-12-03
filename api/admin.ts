import { timingSafeEqual } from 'node:crypto';
import {
  CSV_URL,
  LIST_NAMES,
  decodeCsv,
  keywordHits,
  parseCsv,
  type ListName,
} from '../lib/match.js';
import { getKeywords, getLastRun, refresh, saveKeywords } from '../lib/refresh.js';
import { ADMIN_HTML } from '../lib/ui.js';

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });

const unauthorized = () =>
  new Response('Unauthorized', {
    status: 401,
    headers: { 'WWW-Authenticate': 'Basic realm="halagames-device", charset="UTF-8"' },
  });

function authorized(req: Request): boolean {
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
  const got = Buffer.from(decoded.slice(sep + 1), 'utf8');
  const want = Buffer.from(expected, 'utf8');
  return got.length === want.length && timingSafeEqual(got, want);
}

export async function GET(req: Request) {
  if (!authorized(req)) return unauthorized();
  const url = new URL(req.url);

  if (url.searchParams.get('action') === 'state') {
    const [keywords, lastRun] = await Promise.all([getKeywords(), getLastRun()]);
    return json({ keywords, lastRun });
  }

  if (url.searchParams.get('action') === 'preview') {
    const [keywords, res] = await Promise.all([getKeywords(), fetch(CSV_URL)]);
    if (!res.ok) return json({ error: `source HTTP ${res.status}` }, 502);
    const rows = parseCsv(decodeCsv(await res.arrayBuffer()));
    const all = [...new Set(LIST_NAMES.flatMap((n) => keywords[n]))];
    return json({ hits: keywordHits(rows, all) });
  }

  return new Response(ADMIN_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });
}

export async function POST(req: Request) {
  if (!authorized(req)) return unauthorized();
  // Require a JSON content-type: a cross-site form cannot send one, so a browser's cached
  // Basic-auth credentials cannot be replayed from another origin.
  if (!(req.headers.get('content-type') ?? '').includes('application/json')) {
    return json({ error: 'expected application/json' }, 415);
  }

  const body = (await req.json().catch(() => null)) as
    | { action?: string; list?: string; keyword?: string }
    | null;
  if (!body) return json({ error: 'invalid json' }, 400);

  if (body.action === 'run') return json({ lastRun: await refresh('manual') });

  if (body.action !== 'add' && body.action !== 'delete') {
    return json({ error: 'invalid action' }, 400);
  }
  if (!LIST_NAMES.includes(body.list as ListName)) return json({ error: 'invalid list' }, 400);
  const list = body.list as ListName;
  const keyword = (body.keyword ?? '').trim();
  if (!keyword || keyword.length > 80) return json({ error: 'invalid keyword' }, 400);

  const keywords = await getKeywords();
  const same = (k: string) => k.toLowerCase() === keyword.toLowerCase();
  if (body.action === 'add') {
    if (!keywords[list].some(same)) keywords[list].push(keyword);
  } else {
    keywords[list] = keywords[list].filter((k) => !same(k));
  }
  await saveKeywords(keywords);
  // Pass the in-memory value so the rebuild cannot use a stale read.
  return json({ keywords, lastRun: await refresh('keyword-edit', keywords) });
}
