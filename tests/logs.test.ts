import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** In-memory stand-ins for R2 and D1, so the handlers run without credentials. */
const objects = new Map<string, string>();
let statements: { sql: string; params: unknown[] }[] = [];
/** Rows the fake D1 returns, newest first; each test sets what it needs. */
let rows: Record<string, unknown>[] = [];
let count = 0;
/** `meta.changes` the fake D1 reports for a write; 7 is what the prune test expects. */
let changes = 7;

vi.mock('../lib/store.js', () => ({
  KEYWORDS_KEY: 'keywords.json',
  DEVICES_KEY: 'devices.json',
  LAST_RUN_KEY: 'last-run.json',
  readJson: async () => null,
  writeJson: async () => {},
  getObject: async () => null,
  putText: async (key: string, text: string) => void objects.set(key, text),
  getText: async (key: string) => objects.get(key) ?? null,
}));

vi.mock('../lib/d1.js', () => ({
  query: async (sql: string, params: unknown[] = []) => {
    statements.push({ sql, params });
    return { results: rows, success: true, meta: { changes } };
  },
  batch: async (list: { sql: string; params?: unknown[] }[]) => {
    for (const s of list) statements.push({ sql: s.sql, params: s.params ?? [] });
    return [
      { results: [{ n: count }], success: true },
      { results: rows, success: true },
    ];
  },
}));

const { GET, POST } = await import('../api/logs.js');
const { GET: RAW_GET, OPTIONS: RAW_OPTIONS } = await import('../api/logs-raw.js');
const { POST: CONFIRM_POST } = await import('../api/logs-confirm.js');
const { logKey, prune, maybePrune, logState, RETENTION_MS, DRAFT_WINDOW_MS } = await import(
  '../lib/logs.js'
);

const KEY = 'ingest-key';
const PASSWORD = 'secret-pw';
const basic = `Basic ${Buffer.from(`admin:${PASSWORD}`).toString('base64')}`;

const post = (body: unknown, headers: Record<string, string> = { 'x-api-key': KEY }) =>
  POST(
    new Request('https://x/api/logs', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
  );

const get = (qs = '', auth = basic) =>
  GET(new Request(`https://x/api/logs${qs}`, { headers: auth ? { authorization: auth } : {} }));

const sql = () => statements.map((s) => s.sql).join('\n');

beforeEach(() => {
  objects.clear();
  statements = [];
  rows = [];
  count = 0;
  changes = 7;
  process.env.ADMIN_PASSWORD = PASSWORD;
  process.env.LOG_INGEST_KEY = KEY;
});

afterEach(() => {
  delete process.env.LOG_INGEST_KEY;
});

describe('ingest auth', () => {
  it('rejects a missing or wrong x-api-key', async () => {
    expect((await post({}, {})).status).toBe(401);
    expect((await post({}, { 'x-api-key': 'nope' })).status).toBe(401);
  });

  it('rejects everything when LOG_INGEST_KEY is unset', async () => {
    delete process.env.LOG_INGEST_KEY;
    expect((await post({ content: 'x', gameId: 'g', levelId: 'l', type: 'crash' })).status).toBe(
      401,
    );
  });

  it('does not accept the admin password', async () => {
    expect((await post({ content: 'x' }, { authorization: basic })).status).toBe(401);
  });
});

describe('ingest', () => {
  it('writes the body to R2 and one row to D1', async () => {
    const res = await post({
      content: 'boom\nstack',
      gameId: 'tlmn',
      levelId: 'lv_12',
      type: 'crash',
    });
    expect(res.status).toBe(201);
    const meta = (await res.json()) as { id: string; r2Key: string; createdAt: number };

    expect(meta.r2Key).toMatch(/^logs\/tlmn\/\d{4}-\d{2}-\d{2}\/[0-9a-f-]{36}\.txt$/);
    expect(objects.get(meta.r2Key)).toBe('boom\nstack');
    expect(statements[0].sql).toContain('INSERT OR IGNORE INTO logs');
    expect(statements[0].params).toEqual([
      meta.id,
      meta.r2Key,
      'tlmn',
      'lv_12',
      'crash',
      0,
      meta.createdAt,
    ]);
  });

  const ok = { content: 'x', gameId: 'g', levelId: 'l', type: 't' };
  const bad: [string, Record<string, unknown>][] = [
    ['content missing', { ...ok, content: undefined }],
    ['content empty', { ...ok, content: '' }],
    ['content too big', { ...ok, content: 'x'.repeat(32 * 1024 + 1) }],
    ['content not a string', { ...ok, content: 123 }],
    ['content an object', { ...ok, content: { msg: 'boom' } }],
    ['gameId missing', { ...ok, gameId: undefined }],
    ['gameId blank', { ...ok, gameId: '  ' }],
    ['gameId traversal', { ...ok, gameId: '../../etc' }],
    ['gameId slash', { ...ok, gameId: 'a/b' }],
    ['gameId not a string', { ...ok, gameId: 7 }],
    ['levelId space', { ...ok, levelId: 'a b' }],
    ['gameId too long', { ...ok, gameId: 'y'.repeat(65) }],
    ['type missing', { ...ok, type: undefined }],
    ['type blank', { ...ok, type: ' ' }],
    ['type slash', { ...ok, type: 'a/b' }],
    ['type not a string', { ...ok, type: 7 }],
    ['type too long', { ...ok, type: 'z'.repeat(65) }],
  ];
  it.each(bad)('rejects %s', async (_label, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(objects.size).toBe(0);
    expect(statements).toHaveLength(0);
  });
});

describe('draft on ingest', () => {
  it('defaults to 0, so a client that never sends it is unchanged', async () => {
    const res = await post({ content: 'x', gameId: 'g', levelId: 'l', type: 't' });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { state: string }).state).toBe('official');
    expect(statements[0].sql).toContain('draft');
    expect(statements[0].params).toContain(0);
  });

  it.each([
    [1, 1],
    [true, 1],
    [0, 0],
    [false, 0],
    // The spec says "other types → 400"; the plan reads null as absent. The plan
    // wins: a loose serializer emitting null meant "no draft", not "bad request".
    [null, 0],
  ])('accepts %o as %i', async (sent, stored) => {
    await post({ content: 'x', gameId: 'g', levelId: 'l', type: 't', draft: sent });
    expect(statements[0].params[5]).toBe(stored);
  });

  it.each(['1', 'true', 2, {}, []])('rejects %o with 400', async (draft) => {
    const res = await post({ content: 'x', gameId: 'g', levelId: 'l', type: 't', draft });
    expect(res.status).toBe(400);
    expect(statements).toHaveLength(0);
    expect(objects.size).toBe(0);
  });

  it('reports state pending with the time left', async () => {
    const res = await post({ content: 'x', gameId: 'g', levelId: 'l', type: 't', draft: 1 });
    const meta = (await res.json()) as { state: string; confirmMsLeft: number };
    expect(meta.state).toBe('pending');
    expect(meta.confirmMsLeft).toBeGreaterThan(4 * 60 * 1000);
  });
});

describe('client-supplied id', () => {
  const ID = '11111111-2222-4333-8444-555555555555';
  const body = (id?: unknown) => ({
    content: 'x',
    gameId: 'g',
    levelId: 'l',
    type: 't',
    ...(id === undefined ? {} : { id }),
  });

  it('uses the id the client sent, in the row and in the R2 key', async () => {
    const res = await post(body(ID));
    expect(res.status).toBe(201);
    const meta = (await res.json()) as { id: string; r2Key: string };
    expect(meta.id).toBe(ID);
    expect(meta.r2Key).toContain(ID);
    expect(statements[0].params[0]).toBe(ID);
  });

  it('generates one when the client sends none', async () => {
    const meta = (await (await post(body())).json()) as { id: string };
    expect(meta.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('lowercases it, so the same UUID cannot become two rows', async () => {
    const meta = (await (await post(body(ID.toUpperCase()))).json()) as { id: string };
    expect(meta.id).toBe(ID);
  });

  it.each([
    ['not a uuid', 'abc'],
    ['path traversal', '../../devices'],
    ['empty', ''],
    ['a number', 7],
    ['a uuid with trailing junk', `${ID}x`],
  ])('rejects %s with 400 and writes nothing', async (_label, id) => {
    const res = await post(body(id));
    expect(res.status).toBe(400);
    expect(objects.size).toBe(0);
    expect(statements).toHaveLength(0);
  });

  it('reports a duplicate as 409 without touching the existing body', async () => {
    changes = 0; // the fake D1 reporting INSERT OR IGNORE finding the id taken
    const res = await post(body(ID));
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe('duplicate id');
    // The load-bearing assertion: R2 is never written, so a duplicate id cannot
    // overwrite the body of the log that already owns it.
    expect(objects.size).toBe(0);
  });

  it('inserts before writing R2, which is what makes the duplicate check safe', async () => {
    changes = 1;
    await post(body(ID));
    expect(statements[0].sql).toContain('INSERT OR IGNORE INTO logs');
    expect(objects.size).toBe(1);
  });
});

describe('logState', () => {
  const NOW = 1_764_800_000_000;
  const row = (draft: number, confirmed_at: number | null, ageMs: number) => ({
    draft,
    confirmed_at,
    created_at: NOW - ageMs,
  });

  it.each([
    ['official   (never a draft)', row(0, null, 0), 'official'],
    ['official   (pre-migration row)', row(0, null, 99 * 60_000), 'official'],
    ['confirmed  (client said keep)', row(1, NOW, 60_000), 'confirmed'],
    ['pending    (inside the window)', row(1, null, 60_000), 'pending'],
    ['unanswered (window elapsed)', row(1, null, 6 * 60_000), 'unanswered'],
  ])('%s', (_label, r, want) => expect(logState(r, NOW)).toBe(want));

  it('treats the boundary as elapsed', () => {
    expect(logState(row(1, null, DRAFT_WINDOW_MS), NOW)).toBe('unanswered');
    expect(logState(row(1, null, DRAFT_WINDOW_MS - 1), NOW)).toBe('pending');
  });
});

describe('cleanup', () => {
  it('deletes rows older than the retention window', async () => {
    const now = 1_700_000_000_000;
    expect(await prune(now)).toBe(7);
    expect(statements[0].sql).toBe('DELETE FROM logs WHERE created_at < ?');
    expect(statements[0].params).toEqual([now - RETENTION_MS]);
  });

  it('only runs on the sampled fraction of writes', async () => {
    await maybePrune(0.9);
    expect(statements).toHaveLength(0);
    await maybePrune(0.01);
    expect(sql()).toContain('DELETE FROM logs');
  });
});

describe('listing', () => {
  it('needs the admin password, not the ingest key', async () => {
    expect((await get('', '')).status).toBe(401);
    expect((await get('', 'Basic bad')).status).toBe(401);
  });

  it('defaults to newest first, 20 per page, within the retention window', async () => {
    count = 45;
    rows = [
      { id: 'a', r2_key: 'k', game_id: 'g', level_id: 'l', type: 't',
        draft: 0, confirmed_at: null, created_at: 1 },
    ];
    const data = (await get()).json() as unknown as Promise<{
      total: number;
      totalPages: number;
      limit: number;
      items: { id: string }[];
    }>;
    const out = await data;
    expect(out.total).toBe(45);
    expect(out.totalPages).toBe(3);
    expect(out.limit).toBe(20);
    expect(out.items[0].id).toBe('a');
    expect(sql()).toContain('ORDER BY created_at DESC, id DESC');
    expect(sql()).toContain('created_at >= ?');
    expect(statements[1].params.slice(-2)).toEqual([20, 0]);
  });

  it('clamps limit and page, and whitelists sort', async () => {
    await get('?limit=999&page=-3&sort=asc');
    expect(sql()).toContain('ORDER BY created_at ASC, id ASC');
    expect(statements[1].params.slice(-2)).toEqual([100, 0]);

    statements = [];
    await get('?sort=; DROP TABLE logs');
    expect(sql()).toContain('ORDER BY created_at DESC');
    expect(sql()).not.toContain('DROP');
  });

  it('binds the filters and escapes LIKE wildcards', async () => {
    await get('?gameId=100%25_win&levelId=lv&type=crash');
    expect(sql()).toContain("game_id LIKE ? ESCAPE '\\'");
    expect(sql()).toContain("type LIKE ? ESCAPE '\\'");
    expect(statements[1].params).toContain('%100\\%\\_win%');
    expect(statements[1].params).toContain('%lv%');
    expect(statements[1].params).toContain('%crash%');
  });

  it('selects the draft columns and reports a state per row', async () => {
    rows = [
      {
        id: 'a',
        r2_key: 'k',
        game_id: 'g',
        level_id: 'l',
        type: 't',
        draft: 1,
        confirmed_at: null,
        created_at: Date.now(),
      },
    ];
    const out = (await (await get()).json()) as { items: { state: string }[] };
    expect(sql()).toContain('draft');
    expect(sql()).toContain('confirmed_at');
    expect(out.items[0].state).toBe('pending');
  });

  it('omits an empty filter from the WHERE clause', async () => {
    await get('?gameId=&levelId=&type=');
    expect(sql()).not.toContain('game_id LIKE');
    expect(sql()).not.toContain('level_id LIKE');
    expect(sql()).not.toContain('type LIKE');
  });

  it('rejects a type filter past the 50-byte LIKE limit', async () => {
    const res = await get(`?type=${'a'.repeat(49)}`);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('type filter too long');
  });
});

describe('detail', () => {
  it('returns the metadata plus the body read back from R2', async () => {
    const created = await post({
      content: 'trace here',
      gameId: 'g1',
      levelId: 'l1',
      type: 'warn',
    });
    const meta = (await created.json()) as { id: string; r2Key: string };
    rows = [
      {
        id: meta.id,
        r2_key: meta.r2Key,
        game_id: 'g1',
        level_id: 'l1',
        type: 'warn',
        draft: 0,
        confirmed_at: null,
        created_at: 123,
      },
    ];

    const data = (await (await get(`?id=${meta.id}`)).json()) as {
      content: string;
      gameId: string;
      type: string;
    };
    expect(data.content).toBe('trace here');
    expect(data.gameId).toBe('g1');
    expect(data.type).toBe('warn');
  });

  it('404s on an unknown id', async () => {
    rows = [];
    expect((await get('?id=nope')).status).toBe(404);
  });

  it('404s when the row outlived its R2 body', async () => {
    rows = [
      {
        id: 'x',
        r2_key: 'logs/g/2026-01-01/x.txt',
        game_id: 'g',
        level_id: 'l',
        type: 't',
        draft: 0,
        confirmed_at: null,
        created_at: 1,
      },
    ];
    const res = await get('?id=x');
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe('body expired');
  });
});

describe('logKey', () => {
  it('groups by game then by UTC day', () => {
    expect(logKey('tlmn', 'abc', Date.UTC(2026, 11, 3, 23, 59))).toBe(
      'logs/tlmn/2026-12-03/abc.txt',
    );
  });
});

describe('GET error envelope', () => {
  it('reports a thrown D1 error as JSON, so the admin tab can show it', async () => {
    const d1 = await import('../lib/d1.js');
    const spy = vi.spyOn(d1, 'batch').mockRejectedValueOnce(new Error('missing env D1_DATABASE_ID'));
    const res = await get();
    expect(res.status).toBe(502);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(((await res.json()) as { error: string }).error).toContain('D1_DATABASE_ID');
    spy.mockRestore();
  });
});

describe('raw body route (public, for ?replay_data=)', () => {
  const ID = '11111111-2222-4333-8444-555555555555';
  const raw = (id: string) => RAW_GET(new Request(`https://x/api/logs-raw?id=${id}`));

  it('serves the body with no credentials at all', async () => {
    const created = await post({ content: 'replay-blob', gameId: 'g', levelId: 'l', type: 't' });
    const meta = (await created.json()) as { id: string; r2Key: string };
    rows = [{ r2_key: meta.r2Key }];

    const res = await raw(meta.id);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('replay-blob');
    expect(res.headers.get('content-type')).toContain('text/plain');
  });

  it('sends the CORS header the replay page needs', async () => {
    rows = [{ r2_key: 'logs/g/2026-01-01/x.txt' }];
    objects.set('logs/g/2026-01-01/x.txt', 'body');
    const res = await raw(ID);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://devices.hala-remote.com');

    const pre = await RAW_OPTIONS();
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBe('https://devices.hala-remote.com');
  });

  it('404s on an unknown id, and on one whose body expired', async () => {
    rows = [];
    expect((await raw(ID)).status).toBe(404);

    rows = [{ r2_key: 'logs/g/2026-01-01/gone.txt' }];
    expect((await raw(ID)).status).toBe(404);
  });

  it('rejects a malformed id before it costs a D1 query', async () => {
    for (const bad of ['', 'nope', '../../devices.json', `${ID}x`]) {
      expect((await raw(encodeURIComponent(bad))).status).toBe(404);
    }
    expect(statements).toHaveLength(0);
  });

  it('serves a draft body too — a crashed client never confirms', async () => {
    const created = await post({ content: 'blob', gameId: 'g', levelId: 'l', type: 't', draft: 1 });
    const meta = (await created.json()) as { id: string; r2Key: string };
    rows = [{ r2_key: meta.r2Key }];
    expect((await raw(meta.id)).status).toBe(200);
  });

  it('reads the R2 key from the row, never from the caller', async () => {
    rows = [{ r2_key: 'logs/g/2026-01-01/x.txt' }];
    objects.set('logs/g/2026-01-01/x.txt', 'body');
    objects.set('keywords.json', 'SECRET');

    expect(await (await raw(ID)).text()).toBe('body');
    expect(statements[0].sql).toBe('SELECT r2_key FROM logs WHERE id = ?');
    expect(statements[0].params).toEqual([ID]);
  });
});

describe('confirm', () => {
  const ID = '11111111-2222-4333-8444-555555555555';
  const confirmReq = (
    id: string,
    body: unknown,
    headers: Record<string, string> = { 'x-api-key': KEY },
  ) =>
    CONFIRM_POST(
      new Request(`https://x/api/logs-confirm?id=${id}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }),
    );

  it('needs the ingest key, not the admin password', async () => {
    expect((await confirmReq(ID, { action: 'keep' }, {})).status).toBe(401);
    expect((await confirmReq(ID, { action: 'keep' }, { authorization: basic })).status).toBe(401);
    expect(statements).toHaveLength(0);
  });

  it('keep stamps confirmed_at, with the window in the WHERE', async () => {
    changes = 1;
    const res = await confirmReq(ID, { action: 'keep' });
    expect(res.status).toBe(200);
    expect(statements[0].sql).toContain('UPDATE logs SET confirmed_at');
    expect(statements[0].sql).toContain('draft = 1');
    expect(statements[0].sql).toContain('confirmed_at IS NULL');
    expect(statements[0].sql).toContain('created_at >= ?');
    expect(statements).toHaveLength(1); // no diagnosis query on the happy path
  });

  it('delete removes the row, under the same WHERE', async () => {
    changes = 1;
    expect((await confirmReq(ID, { action: 'delete' })).status).toBe(200);
    expect(statements[0].sql).toContain('DELETE FROM logs');
    expect(statements[0].sql).toContain('draft = 1');
    expect(statements[0].sql).toContain('created_at >= ?');
  });

  it.each([
    ['unknown id', [], 404, 'not found'],
    ['not a draft', [{ draft: 0, confirmed_at: null, created_at: 0 }], 409, 'not a draft'],
    ['already confirmed', [{ draft: 1, confirmed_at: 5, created_at: 0 }], 409, 'already confirmed'],
    ['window closed', [{ draft: 1, confirmed_at: null, created_at: 0 }], 409, 'confirm window closed'],
  ])('explains why it did nothing: %s', async (_label, diagnosis, status, error) => {
    changes = 0;
    rows = diagnosis as Record<string, unknown>[];
    const res = await confirmReq(ID, { action: 'delete' });
    expect(res.status).toBe(status);
    expect(((await res.json()) as { error: string }).error).toBe(error);
    expect(statements[1].sql).toContain('SELECT draft, confirmed_at, created_at');
  });

  it.each([undefined, 'KEEP', 'remove', 1, null])('rejects action %o with 400', async (action) => {
    const res = await confirmReq(ID, { action });
    expect(res.status).toBe(400);
    expect(statements).toHaveLength(0);
  });

  it('404s a malformed id before it costs a query', async () => {
    const res = await confirmReq('nope', { action: 'keep' });
    expect(res.status).toBe(404);
    expect(statements).toHaveLength(0);
  });
});

describe('failure logging', () => {
  it('logs the reason for a 4xx, so Runtime Logs says more than the status', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await post({ content: 'x', gameId: 'g', levelId: 'l', type: 'a/b' });
      expect(warn.mock.calls[0][0]).toContain('[http 400]');
      expect(warn.mock.calls[0][0]).toContain('type allows only');
    } finally {
      warn.mockRestore();
    }
  });

  it('says nothing on a 2xx', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await post({ content: 'x', gameId: 'g', levelId: 'l', type: 't' });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("D1's 50-byte LIKE pattern limit", () => {
  it('accepts a filter that fits', async () => {
    const res = await get(`?gameId=${'a'.repeat(40)}`);
    expect(res.status).toBe(200);
    expect(statements[1].params).toContain(`%${'a'.repeat(40)}%`);
  });

  it('rejects one that does not, instead of letting D1 fail the query', async () => {
    const res = await get(`?levelId=${'a'.repeat(49)}`);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('levelId filter too long');
  });

  it('counts bytes, not characters, so multi-byte input is capped too', async () => {
    const res = await get(`?gameId=${encodeURIComponent('đ'.repeat(25))}`);
    expect(res.status).toBe(400);
  });

  it('counts the escape characters an input adds', async () => {
    const res = await get(`?gameId=${encodeURIComponent('%'.repeat(25))}`);
    expect(res.status).toBe(400);
  });
});
