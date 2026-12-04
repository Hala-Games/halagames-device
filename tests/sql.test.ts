import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { CONFIRM_SQL, DRAFT_WINDOW_MS } from '../lib/logs.js';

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

let db: DatabaseSync;

/** Insert a row with `draft` and an age in ms, exactly as `ingest` would. */
function insert(id: string, draft: number, ageMs: number) {
  db.prepare(
    'INSERT INTO logs (id, r2_key, game_id, level_id, type, draft, created_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(...s(id, `logs/g/d/${id}.txt`, 'g', 'l', 't', draft, NOW - ageMs));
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
