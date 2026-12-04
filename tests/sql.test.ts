import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';

let db: DatabaseSync;

/** Point `confirm()` at the in-memory database, binding exactly the way
 *  `lib/d1.ts` does — every param through `String()`. The fake in logs.test.ts
 *  records params without executing them, so it cannot catch a swapped argument
 *  or a cutoff computed in the wrong direction. This can. */
vi.mock('../lib/d1.js', () => ({
  query: async (sql: string, params: (string | number | null)[] = []) => {
    const bound = params.map((p) => (p === null ? null : String(p)));
    const st = db.prepare(sql);
    if (/^\s*select/i.test(sql)) return { results: st.all(...bound), success: true };
    const r = st.run(...bound);
    return { results: [], success: true, meta: { changes: Number(r.changes) } };
  },
  batch: async () => [],
}));

const { CONFIRM_SQL, DRAFT_WINDOW_MS, INSERT_SQL, confirm } = await import('../lib/logs.js');

/** The confirm window lives in SQL, and `lib/d1.ts` binds every param as a string
 *  (the REST API documents params as array-of-string). So the whole 5-minute rule
 *  rests on SQLite applying the column's INTEGER affinity to a text operand. The
 *  fake D1 in logs.test.ts cannot prove that; a real engine can. */
const NOW = 1_764_800_000_000;
const CUTOFF = NOW - DRAFT_WINDOW_MS;

/** The statements the implementation actually sends, not a copy of them — a test
 *  holding its own SQL would still pass if `confirm` shipped something else. */
const { keep: KEEP, delete: DELETE } = CONFIRM_SQL;

/** Bind the way lib/d1.ts does: everything as a string. */
const s = (...v: unknown[]) => v.map(String);

/** Insert a row with `draft` and an age in ms, exactly as `ingest` would. */
function insert(id: string, draft: number, ageMs: number): number {
  return Number(
    db.prepare(INSERT_SQL).run(...s(id, `logs/g/d/${id}.txt`, 'g', 'l', 't', draft, NOW - ageMs))
      .changes,
  );
}

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  // The real schema, so a column the file forgets is a failure here too.
  db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
});

describe('the confirm window, against a real SQLite', () => {
  it('enforces the window even though every param is bound as a string', () => {
    insert('fresh', 1, 60_000);
    insert('stale', 1, 10 * 60_000);

    expect(db.prepare(KEEP).run(...s(NOW, 'fresh', CUTOFF)).changes).toBe(1);
    expect(db.prepare(KEEP).run(...s(NOW, 'stale', CUTOFF)).changes).toBe(0);
    expect(db.prepare(DELETE).run(...s('stale', CUTOFF)).changes).toBe(0);
  });

  it('refuses a second keep, so confirmed_at is never re-stamped', () => {
    insert('a', 1, 60_000);
    expect(db.prepare(KEEP).run(...s(NOW, 'a', CUTOFF)).changes).toBe(1);
    expect(db.prepare(KEEP).run(...s(NOW + 1000, 'a', CUTOFF)).changes).toBe(0);
    expect(db.prepare('SELECT confirmed_at AS c FROM logs WHERE id = ?').get('a')).toEqual({
      c: NOW,
    });
  });

  it('leaves an official row alone when delete names it', () => {
    insert('official', 0, 60_000);
    expect(db.prepare(DELETE).run(...s('official', CUTOFF)).changes).toBe(0);
    expect(db.prepare('SELECT COUNT(*) AS n FROM logs').get()).toEqual({ n: 1 });
  });

  it('stores string-bound numbers with integer affinity', () => {
    insert('a', 1, 0);
    db.prepare(KEEP).run(...s(NOW, 'a', CUTOFF));
    expect(
      db
        .prepare('SELECT typeof(draft) AS d, typeof(created_at) AS c, typeof(confirmed_at) AS k ' +
          'FROM logs WHERE id = ?')
        .get('a'),
    ).toEqual({ d: 'integer', c: 'integer', k: 'integer' });
  });
});

/** The statements above are proven, but nothing proved that `confirm()` binds its
 *  params into them correctly, or computes `cutoff` in the right direction. Swap
 *  two arguments or write `now + DRAFT_WINDOW_MS` and the in-memory fake in
 *  logs.test.ts stays green while every expired draft becomes deletable forever —
 *  the spec's anti-goal, reached by a one-token typo. So drive the real function. */
describe('confirm() end to end against a real SQLite', () => {
  const ID = '11111111-2222-4333-8444-555555555555';
  const row = () => db.prepare('SELECT confirmed_at AS c FROM logs WHERE id = ?').get(ID);
  const count = () => (db.prepare('SELECT COUNT(*) AS n FROM logs').get() as { n: number }).n;

  it('keep stamps this row with this timestamp', async () => {
    insert(ID, 1, 60_000);
    await expect(confirm(ID, 'keep', NOW)).resolves.toEqual({ ok: true, action: 'keep' });
    expect(row()).toEqual({ c: NOW });
  });

  it('delete removes a fresh draft', async () => {
    insert(ID, 1, 60_000);
    await expect(confirm(ID, 'delete', NOW)).resolves.toEqual({ ok: true, action: 'delete' });
    expect(count()).toBe(0);
  });

  it('refuses either action once the window has elapsed, and keeps the row', async () => {
    insert(ID, 1, 10 * 60_000);
    const closed = { ok: false, status: 409, error: 'confirm window closed' };
    await expect(confirm(ID, 'delete', NOW)).resolves.toEqual(closed);
    await expect(confirm(ID, 'keep', NOW)).resolves.toEqual(closed);
    expect(count()).toBe(1);
    expect(row()).toEqual({ c: null });
  });

  it('will not delete a log that was never a draft', async () => {
    insert(ID, 0, 60_000);
    await expect(confirm(ID, 'delete', NOW)).resolves.toEqual({
      ok: false,
      status: 409,
      error: 'not a draft',
    });
    expect(count()).toBe(1);
  });

  it('reports a second keep as already confirmed, with the first timestamp intact', async () => {
    insert(ID, 1, 60_000);
    await confirm(ID, 'keep', NOW);
    await expect(confirm(ID, 'keep', NOW + 1000)).resolves.toEqual({
      ok: false,
      status: 409,
      error: 'already confirmed',
    });
    expect(row()).toEqual({ c: NOW });
  });
});

/** A client may choose the id, so a taken id has to be refused rather than
 *  overwrite the log that owns it. `INSERT OR IGNORE` is the whole mechanism. */
describe('the INSERT, against a real SQLite', () => {
  it('reports a taken id as zero changes instead of throwing', () => {
    expect(insert('11111111-2222-4333-8444-555555555555', 1, 0)).toBe(1);
    expect(insert('11111111-2222-4333-8444-555555555555', 0, 99)).toBe(0);
  });

  it('leaves the row that owns the id exactly as it was', () => {
    insert('11111111-2222-4333-8444-555555555555', 1, 0);
    insert('11111111-2222-4333-8444-555555555555', 0, 99);
    expect(
      db.prepare('SELECT draft AS d, created_at AS c FROM logs WHERE id = ?').get(
        '11111111-2222-4333-8444-555555555555',
      ),
    ).toEqual({ d: 1, c: NOW });
    expect(db.prepare('SELECT COUNT(*) AS n FROM logs').get()).toEqual({ n: 1 });
  });
});
