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

/** How long a draft stays retractable. Enforced inside the SQL of `confirm`,
 *  never by comparing timestamps in application code, so expiry cannot race a
 *  confirm that arrives at the same moment. */
export const DRAFT_WINDOW_MS = 5 * 60 * 1000;

export type LogRow = {
  id: string;
  r2_key: string;
  game_id: string;
  level_id: string;
  type: string;
  /** 1 if submitted as a draft. Never changes after the insert. */
  draft: number;
  /** Epoch ms, set when a client confirms `keep`. */
  confirmed_at: number | null;
  created_at: number;
};

/** `official` covers a plain log. The other three only occur on a draft, and
 *  `unanswered` is the interesting one: the client died before deciding, which
 *  is exactly when the body is worth reading. */
export type LogState = 'official' | 'confirmed' | 'pending' | 'unanswered';

export function logState(
  r: Pick<LogRow, 'draft' | 'confirmed_at' | 'created_at'>,
  now: number,
): LogState {
  if (!Number(r.draft)) return 'official';
  // Loose !=, so a column absent from a REST row reads as unset, not confirmed.
  if (r.confirmed_at != null) return 'confirmed';
  return now - Number(r.created_at) < DRAFT_WINDOW_MS ? 'pending' : 'unanswered';
}

export type LogMeta = {
  id: string;
  gameId: string;
  levelId: string;
  type: string;
  createdAt: number;
  r2Key: string;
  state: LogState;
  /** Milliseconds left to confirm. Only present while the state is `pending`. */
  confirmMsLeft?: number;
};

const toMeta = (r: LogRow, now: number): LogMeta => {
  const createdAt = Number(r.created_at);
  const state = logState(r, now);
  return {
    id: r.id,
    gameId: r.game_id,
    levelId: r.level_id,
    type: r.type,
    createdAt,
    r2Key: r.r2_key,
    state,
    ...(state === 'pending' ? { confirmMsLeft: createdAt + DRAFT_WINDOW_MS - now } : {}),
  };
};

/** Columns every read selects, in LogRow order. */
const COLS = 'id, r2_key, game_id, level_id, type, draft, confirmed_at, created_at';

/** Thrown for anything the caller got wrong; the handler turns it into a 400. */
export class BadRequest extends Error {}

/** Thrown when the caller's request collides with something already stored;
 *  the handler turns it into a 409. */
export class Conflict extends Error {}

export function validField(value: unknown, name: string): string {
  if (typeof value !== 'string') throw new BadRequest(`${name} must be a string`);
  const v = value.trim();
  if (!v) throw new BadRequest(`${name} is required`);
  if (v.length > MAX_FIELD_LENGTH) throw new BadRequest(`${name} longer than ${MAX_FIELD_LENGTH}`);
  if (!FIELD_RE.test(v)) throw new BadRequest(`${name} allows only A-Z a-z 0-9 . _ -`);
  return v;
}

/** A client may choose the id so it can confirm a draft even when the response
 *  never arrives. Validation is load-bearing, not tidiness: the id goes into the
 *  R2 key, so an unchecked value escapes the `logs/` prefix. Lowercased, because
 *  SQLite's TEXT primary key is case-sensitive and the same UUID in two cases
 *  would otherwise become two rows. */
function validId(value: unknown): string {
  if (value === undefined || value === null) return crypto.randomUUID();
  if (typeof value !== 'string') throw new BadRequest('id must be a string');
  if (!UUID_RE.test(value)) throw new BadRequest('id must be a UUID');
  return value.toLowerCase();
}

/** Optional on ingest, so a client that never sends it keeps working. Anything
 *  other than these five shapes is a mistake worth a 400 rather than a guess. */
function validDraft(value: unknown): 0 | 1 {
  if (value === undefined || value === null || value === 0 || value === false) return 0;
  if (value === 1 || value === true) return 1;
  throw new BadRequest('draft must be 1, true, 0 or false');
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
  draft?: unknown;
  id?: unknown;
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
  const draft = validDraft(input.draft);
  const id = validId(input.id);

  const createdAt = Date.now();
  const r2Key = logKey(gameId, id, createdAt);

  // D1 first, and OR IGNORE so a taken id reports changes 0 rather than an error
  // string we would have to parse. The order matters only because the client may
  // choose the id: writing R2 first would overwrite the body of the log that
  // already owns that id before the INSERT could refuse it. A failed R2 write
  // after a successful INSERT leaves a row whose detail view says "body expired",
  // which is a visible state; the reverse leaves a body nothing can reach.
  const res = await query(INSERT_SQL, [id, r2Key, gameId, levelId, type, draft, createdAt]);
  if ((res.meta?.changes ?? 0) === 0) throw new Conflict('duplicate id');
  await putText(r2Key, input.content);

  return toMeta(
    {
      id,
      r2_key: r2Key,
      game_id: gameId,
      level_id: levelId,
      type,
      draft,
      confirmed_at: null,
      created_at: createdAt,
    },
    createdAt,
  );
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
  const items = ((rowsRes?.results ?? []) as unknown as LogRow[]).map((r) => toMeta(r, now));
  return { items, total, page, limit, totalPages: Math.max(Math.ceil(total / limit), 1), sort };
}

/** Metadata plus the body read back from R2. null when the id is unknown. */
export async function detail(
  id: string,
  now = Date.now(),
): Promise<(LogMeta & { content: string | null }) | null> {
  const res = await query<LogRow>(`SELECT ${COLS} FROM logs WHERE id = ?`, [id]);
  const row = res.results[0];
  if (!row) return null;
  return { ...toMeta(row, now), content: await getText(row.r2_key) };
}

/** `OR IGNORE` is what turns a taken id into `changes: 0` instead of an error
 *  string we would have to parse out of D1's REST response. Exported so
 *  tests/sql.test.ts can run this exact statement against SQLite. */
export const INSERT_SQL =
  'INSERT OR IGNORE INTO logs (id, r2_key, game_id, level_id, type, draft, created_at) ' +
  'VALUES (?, ?, ?, ?, ?, ?, ?)';

export type ConfirmAction = 'keep' | 'delete';

/** The window is a `WHERE` term, not an `if` in application code, so a confirm
 *  arriving as the window closes cannot win a race against it. `confirmed_at IS
 *  NULL` makes a second `keep` a no-op instead of re-stamping the first one, and
 *  `draft = 1` is what stops a stray `delete` from removing a real log.
 *  Exported so tests/sql.test.ts can run these exact strings against SQLite. */
export const CONFIRM_SQL = {
  keep:
    'UPDATE logs SET confirmed_at = ? ' +
    'WHERE id = ? AND draft = 1 AND confirmed_at IS NULL AND created_at >= ?',
  delete:
    'DELETE FROM logs WHERE id = ? AND draft = 1 AND confirmed_at IS NULL AND created_at >= ?',
} as const;

export type ConfirmResult =
  | { ok: true; action: ConfirmAction }
  | { ok: false; status: 404 | 409; error: string };

/** Settle a draft: `keep` makes it official now, `delete` drops the row (the R2
 *  body is left to the lifecycle rule). Outside the window both do nothing.
 *
 *  A write that changes no row has three different causes, and a client
 *  integrating against this needs to know which, so the failure path spends one
 *  extra read to say. Reads are the cheap side of D1's quota. */
export async function confirm(
  id: string,
  action: unknown,
  now = Date.now(),
): Promise<ConfirmResult> {
  if (action !== 'keep' && action !== 'delete') {
    throw new BadRequest("action must be 'keep' or 'delete'");
  }
  if (!UUID_RE.test(id)) return { ok: false, status: 404, error: 'not found' };

  const cutoff = now - DRAFT_WINDOW_MS;
  const res =
    action === 'keep'
      ? await query(CONFIRM_SQL.keep, [now, id, cutoff])
      : await query(CONFIRM_SQL.delete, [id, cutoff]);
  if ((res.meta?.changes ?? 0) > 0) return { ok: true, action };

  const row = (
    await query<Pick<LogRow, 'draft' | 'confirmed_at' | 'created_at'>>(
      'SELECT draft, confirmed_at, created_at FROM logs WHERE id = ?',
      [id],
    )
  ).results[0];
  if (!row) return { ok: false, status: 404, error: 'not found' };
  if (!Number(row.draft)) return { ok: false, status: 409, error: 'not a draft' };
  if (row.confirmed_at != null) return { ok: false, status: 409, error: 'already confirmed' };
  return { ok: false, status: 409, error: 'confirm window closed' };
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
