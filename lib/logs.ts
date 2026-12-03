import { batch, query } from './d1.js';
import { getText, putText } from './store.js';

/** Log bodies expire from R2 after this long (the bucket lifecycle rule owns the deletion).
 *  Listing applies the same cutoff so a row never outlives its body in the UI. */
export const RETENTION_DAYS = 14;
export const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;

/** Objects live under this prefix. The R2 lifecycle rule MUST be scoped to it,
 *  or it also deletes keywords.json and devices.json. */
export const LOG_PREFIX = 'logs';

export const MAX_CONTENT_BYTES = 32 * 1024;
export const MAX_FIELD_LENGTH = 64;
/** D1 caps a LIKE/GLOB pattern at 50 bytes, and the pattern is `%` + escaped term + `%`.
 *  https://developers.cloudflare.com/d1/platform/limits/ */
export const MAX_LIKE_PATTERN_BYTES = 50;
/** game_id goes into the R2 key, so keep it to characters that cannot traverse or escape a path. */
const FIELD_RE = /^[A-Za-z0-9._-]+$/;

export type LogRow = {
  id: string;
  r2_key: string;
  game_id: string;
  level_id: string;
  type: string;
  created_at: number;
};

export type LogMeta = {
  id: string;
  gameId: string;
  levelId: string;
  type: string;
  createdAt: number;
  r2Key: string;
};

const toMeta = (r: LogRow): LogMeta => ({
  id: r.id,
  gameId: r.game_id,
  levelId: r.level_id,
  type: r.type,
  createdAt: Number(r.created_at),
  r2Key: r.r2_key,
});

/** Columns every read selects, in LogRow order. */
const COLS = 'id, r2_key, game_id, level_id, type, created_at';

/** Thrown for anything the caller got wrong; the handler turns it into a 400. */
export class BadRequest extends Error {}

export function validField(value: unknown, name: string): string {
  if (typeof value !== 'string') throw new BadRequest(`${name} must be a string`);
  const v = value.trim();
  if (!v) throw new BadRequest(`${name} is required`);
  if (v.length > MAX_FIELD_LENGTH) throw new BadRequest(`${name} longer than ${MAX_FIELD_LENGTH}`);
  if (!FIELD_RE.test(v)) throw new BadRequest(`${name} allows only A-Z a-z 0-9 . _ -`);
  return v;
}

/** logs/{gameId}/{YYYY-MM-DD}/{id}.txt — one level per game keeps a day's listing small. */
export function logKey(gameId: string, id: string, at: number): string {
  const day = new Date(at).toISOString().slice(0, 10);
  return `${LOG_PREFIX}/${gameId}/${day}/${id}.txt`;
}

/** Escape the LIKE wildcards so a keyword containing % or _ is matched literally.
 *  Rejects a term whose finished pattern would exceed D1's 50-byte LIKE limit —
 *  escaping and multi-byte characters both inflate it, so measure the result. */
function likeTerm(term: string, name: string): string {
  const pattern = `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  if (Buffer.byteLength(pattern, 'utf8') > MAX_LIKE_PATTERN_BYTES) {
    throw new BadRequest(`${name} filter too long (max ${MAX_LIKE_PATTERN_BYTES - 2} bytes)`);
  }
  return pattern;
}

export async function ingest(input: {
  content: unknown;
  gameId: unknown;
  levelId: unknown;
  type: unknown;
}): Promise<LogMeta> {
  if (typeof input.content !== 'string' || input.content === '') {
    throw new BadRequest('content must be a non-empty string');
  }
  if (Buffer.byteLength(input.content, 'utf8') > MAX_CONTENT_BYTES) {
    throw new BadRequest(`content larger than ${MAX_CONTENT_BYTES} bytes`);
  }
  const gameId = validField(input.gameId, 'gameId');
  const levelId = validField(input.levelId, 'levelId');
  const type = validField(input.type, 'type');

  const id = crypto.randomUUID();
  const createdAt = Date.now();
  const r2Key = logKey(gameId, id, createdAt);

  // R2 first: an orphan object expires on its own, while an orphan row is a broken detail view.
  await putText(r2Key, input.content);
  await query(
    'INSERT INTO logs (id, r2_key, game_id, level_id, type, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    [id, r2Key, gameId, levelId, type, createdAt],
  );

  return { id, gameId, levelId, type, createdAt, r2Key };
}

/** Drop rows whose body R2 has already expired. Called on a fraction of writes so the
 *  table stays near one retention window without a scheduled job of its own. */
export async function prune(now = Date.now()): Promise<number> {
  const res = await query('DELETE FROM logs WHERE created_at < ?', [now - RETENTION_MS]);
  return res.meta?.changes ?? 0;
}

export const CLEANUP_PROBABILITY = 0.05;

/** Best effort: a failed cleanup must never fail the ingest that triggered it. */
export async function maybePrune(random = Math.random()): Promise<void> {
  if (random >= CLEANUP_PROBABILITY) return;
  try {
    await prune();
  } catch {
    /* ignore */
  }
}

export type ListQuery = {
  page?: number;
  limit?: number;
  sort?: string;
  gameId?: string;
  levelId?: string;
  type?: string;
};

export async function list(q: ListQuery, now = Date.now()) {
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? 20) || 20, 1), 100);
  const page = Math.max(Math.trunc(q.page ?? 1) || 1, 1);
  const sort = q.sort === 'asc' ? 'ASC' : 'DESC';

  const where = ['created_at >= ?'];
  const params: (string | number)[] = [now - RETENTION_MS];
  if (q.gameId?.trim()) {
    where.push("game_id LIKE ? ESCAPE '\\'");
    params.push(likeTerm(q.gameId.trim(), 'gameId'));
  }
  if (q.levelId?.trim()) {
    where.push("level_id LIKE ? ESCAPE '\\'");
    params.push(likeTerm(q.levelId.trim(), 'levelId'));
  }
  if (q.type?.trim()) {
    where.push("type LIKE ? ESCAPE '\\'");
    params.push(likeTerm(q.type.trim(), 'type'));
  }
  const clause = `WHERE ${where.join(' AND ')}`;

  // One round trip for both the page and the total.
  const [countRes, rowsRes] = await batch<Record<string, unknown>>([
    { sql: `SELECT COUNT(*) AS n FROM logs ${clause}`, params },
    {
      sql:
        `SELECT ${COLS} FROM logs ${clause} ` +
        `ORDER BY created_at ${sort}, id ${sort} LIMIT ? OFFSET ?`,
      params: [...params, limit, (page - 1) * limit],
    },
  ]);

  const total = Number(countRes?.results?.[0]?.n ?? 0);
  const items = ((rowsRes?.results ?? []) as unknown as LogRow[]).map(toMeta);
  return { items, total, page, limit, totalPages: Math.max(Math.ceil(total / limit), 1), sort };
}

/** Metadata plus the body read back from R2. null when the id is unknown. */
export async function detail(id: string): Promise<(LogMeta & { content: string | null }) | null> {
  const res = await query<LogRow>(
    `SELECT ${COLS} FROM logs WHERE id = ?`,
    [id],
  );
  const row = res.results[0];
  if (!row) return null;
  return { ...toMeta(row), content: await getText(row.r2_key) };
}

/** An id as `crypto.randomUUID` writes it. The raw route is public, so reject a
 *  malformed id before it costs a D1 query. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Body only, for the public raw route. null when the id is unknown, malformed,
 *  or the body has expired. The R2 key comes from the row, never from the caller,
 *  so this cannot be pointed at devices.json or keywords.json. */
export async function rawBody(id: string): Promise<string | null> {
  if (!UUID_RE.test(id)) return null;
  const res = await query<Pick<LogRow, 'r2_key'>>('SELECT r2_key FROM logs WHERE id = ?', [id]);
  const row = res.results[0];
  if (!row) return null;
  return getText(row.r2_key);
}
