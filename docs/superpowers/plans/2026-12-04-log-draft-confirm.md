# Log draft + confirm Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a game client ingest a log as a draft and, within 5 minutes, either delete it or confirm it; a draft nobody answers becomes official on its own.

**Architecture:** Two columns (`draft`, `confirmed_at`) plus `created_at` carry everything; the four states are derived at read time, so no background job is needed. The 5-minute window lives inside the `WHERE` of the confirm statements, so expiry and confirm cannot race.

**Tech Stack:** TypeScript on Vercel Functions (Node.js), Cloudflare D1 over its REST API, Cloudflare R2 over the S3 API, vitest, `node:sqlite` for the SQL-semantics test.

**Spec:** `docs/superpowers/specs/2026-12-04-log-draft-confirm-design.md`

## Global Constraints

- `DRAFT_WINDOW_MS = 5 * 60 * 1000`. The window is enforced in SQL, never by comparing timestamps in application code.
- `draft INTEGER NOT NULL DEFAULT 0` means "was submitted as a draft" and never changes after the insert. `confirmed_at INTEGER` is nullable, epoch ms, set only by `keep`.
- Existing rows must read as `official`: `draft = 0`, `confirmed_at = NULL`.
- `draft` is optional on ingest. A client that never sends it keeps working unchanged.
- `delete` removes the D1 row only. The R2 object is left to the 14-day lifecycle rule.
- No background job, no cron, no queue. Hobby plan cannot run a 5-minute schedule.
- `lib/d1.ts` sends every bound param as a string (`asStrings`). Every new statement must be correct under SQLite's column affinity.
- Nothing is logged that could carry a credential: `lib/auth.ts` `logFailure` already handles failure logging, and no task may log headers or request bodies.
- Confirm is authenticated with `x-api-key` (`ingestAuthorized`), not Basic.
- No new dependency.

## Review Focus

1. **String-bound params in the window comparison.** `created_at >= ?` receives a stringified number; if SQLite compared it as text the window would be wrong for every row. Pinned by a `node:sqlite` test in Task 2.
2. **`confirm` on a log that was never a draft must not delete it.** A buggy client sending `{"action":"delete"}` with an official log's id would otherwise destroy real data. Expected: `409 not a draft`, row untouched. Task 2.
3. **Confirming twice must not re-stamp `confirmed_at`.** The second call is expected to be `409 already confirmed`, with the original timestamp intact. Task 2.
4. **Rows written before the migration must read as `official`, not `unanswered`.** `draft = 0` with a `NULL` `confirmed_at` is the shape of every existing row. Task 1.
5. **`draft` sent as the string `"1"`.** A client serializing loosely must get `400`, not a silent coercion in either direction. Task 1.

---

### Task 1: `draft` on ingest, `state` on every read

**Files:**
- Modify: `schema.sql`
- Modify: `lib/logs.ts`
- Modify: `api/logs.ts:13-18` (the `ingest` call)
- Modify: `tests/logs.test.ts`
- Modify: `README.md`

**Interfaces:**
- Consumes: `query`/`batch` from `lib/d1.js`; `BadRequest`, `UUID_RE`, `validField` already in `lib/logs.ts`.
- Produces:
  ```ts
  export const DRAFT_WINDOW_MS = 5 * 60 * 1000;
  export type LogState = 'official' | 'confirmed' | 'pending' | 'unanswered';
  export function logState(
    r: Pick<LogRow, 'draft' | 'confirmed_at' | 'created_at'>,
    now: number,
  ): LogState;
  // LogRow gains:    draft: number; confirmed_at: number | null;
  // LogMeta gains:    state: LogState; confirmMsLeft?: number;
  // ingest input gains: draft?: unknown
  // detail signature becomes: detail(id: string, now?: number)
  ```

- [ ] **Step 1: Write the failing tests**

In `tests/logs.test.ts`. The existing `objects`/`rows`/`statements` fakes and the `post`/`get` helpers are already in the file; reuse them. Add `draft: 0, confirmed_at: null` to every existing row fixture so they keep reading as `official`.

```ts
describe('draft on ingest', () => {
  it('defaults to 0, so a client that never sends it is unchanged', async () => {
    const res = await post({ content: 'x', gameId: 'g', levelId: 'l', type: 't' });
    expect(res.status).toBe(201);
    expect((await res.json()).state).toBe('official');
    expect(statements[0].sql).toContain('draft');
    expect(statements[0].params).toContain(0);
  });

  it.each([[1, 1], [true, 1], [0, 0], [false, 0]])('accepts %o as %i', async (sent, stored) => {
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
    const meta = await res.json();
    expect(meta.state).toBe('pending');
    expect(meta.confirmMsLeft).toBeGreaterThan(4 * 60 * 1000);
  });
});

describe('logState', () => {
  const NOW = 1_764_800_000_000;
  const row = (draft: number, confirmed_at: number | null, ageMs: number) =>
    ({ draft, confirmed_at, created_at: NOW - ageMs });

  it.each([
    ['official   (never a draft)',        row(0, null, 0),          'official'],
    ['official   (pre-migration row)',    row(0, null, 99 * 60_000), 'official'],
    ['confirmed  (client said keep)',     row(1, NOW, 60_000),      'confirmed'],
    ['pending    (inside the window)',    row(1, null, 60_000),     'pending'],
    ['unanswered (window elapsed)',       row(1, null, 6 * 60_000), 'unanswered'],
  ])('%s', (_label, r, want) => expect(logState(r, NOW)).toBe(want));

  it('treats the boundary as elapsed', () => {
    expect(logState(row(1, null, DRAFT_WINDOW_MS), NOW)).toBe('unanswered');
    expect(logState(row(1, null, DRAFT_WINDOW_MS - 1), NOW)).toBe('pending');
  });
});
```

Add to the existing `listing` and `detail` describes:

```ts
it('selects the draft columns and reports a state per row', async () => {
  rows = [{ id: 'a', r2_key: 'k', game_id: 'g', level_id: 'l', type: 't',
             draft: 1, confirmed_at: null, created_at: Date.now() }];
  const out = await (await get()).json();
  expect(sql()).toContain('draft');
  expect(sql()).toContain('confirmed_at');
  expect(out.items[0].state).toBe('pending');
});
```

And one regression test in the raw-route describe, because an unconfirmed draft is exactly the log a crashed client needs:

```ts
it('serves a draft body too — a crashed client never confirms', async () => {
  const created = await post({ content: 'blob', gameId: 'g', levelId: 'l', type: 't', draft: 1 });
  const meta = await created.json();
  rows = [{ r2_key: meta.r2Key }];
  expect((await RAW_GET(new Request(`https://x/api/logs-raw?id=${meta.id}`))).status).toBe(200);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run tests/logs.test.ts`
Expected: FAIL — `logState` is not exported, `state` is undefined on the response.

- [ ] **Step 3: Add the columns to `schema.sql`**

Two `ALTER`-equivalent columns inside the existing `CREATE TABLE logs`, in this order so `COLS` matches: after `type`, before `created_at`. Keep the file's convention of no `;` inside a comment — a naive statement splitter breaks on it. No new index: the draft state is displayed, never filtered.

- [ ] **Step 4: Implement the derivation and the write path in `lib/logs.ts`**

- `DRAFT_WINDOW_MS`, `LogState`, and `logState` per the Interfaces block. Compare `confirmed_at != null` (loose), so a column missing from a REST row is treated as unset rather than confirmed.
- `LogRow` and `COLS` gain `draft, confirmed_at`; `COLS` order must match `LogRow`.
- `toMeta(r: LogRow, now: number)` returns `state`, and `confirmMsLeft` only when the state is `pending`.
- `validDraft(value: unknown): 0 | 1` — accepts `undefined`, `null`, `0`, `false` as `0` and `1`, `true` as `1`; anything else throws `new BadRequest("draft must be 1, true, 0 or false")`. Validate it alongside the other fields in `ingest`, before the R2 write, so a bad request writes nothing.
- `ingest` takes `draft?: unknown`, binds it as the sixth column, and returns the state.
- `list` passes its existing `now` to `toMeta`; `detail(id, now = Date.now())` does the same.

- [ ] **Step 5: Pass `draft` through the endpoint**

In `api/logs.ts`, add `draft: body.draft` to the `ingest` call. Nothing else changes.

- [ ] **Step 6: Run the tests to verify they pass**

Run: `npx tsc --noEmit && npx vitest run`
Expected: TypeScript clean, every test passing.

- [ ] **Step 7: Document it**

In `README.md`: add `draft` to the ingest field table (optional, `1`/`true`/`0`/`false`, default `0`), add the four-state table from the spec, and state that a draft client must keep the `id` from the `201` and so cannot be fire-and-forget. Update the test count on the `## Test` line.

- [ ] **Step 8: Commit**

```bash
git add schema.sql lib/logs.ts api/logs.ts tests/logs.test.ts README.md
git commit -m "Accept draft on log ingest and report a derived state"
```

---

### Task 2: the confirm endpoint

**Files:**
- Modify: `lib/logs.ts`
- Create: `api/logs-confirm.ts`
- Modify: `vercel.json` (`rewrites`)
- Modify: `tests/logs.test.ts`
- Create: `tests/sql.test.ts`
- Modify: `README.md`

**Interfaces:**
- Consumes: `DRAFT_WINDOW_MS`, `UUID_RE`, `BadRequest` from Task 1; `json`, `ingestAuthorized` from `lib/auth.js`.
- Produces:
  ```ts
  export type ConfirmAction = 'keep' | 'delete';
  export async function confirm(
    id: string,
    action: unknown,
    now?: number,
  ): Promise<{ ok: true; action: ConfirmAction } | { ok: false; status: 404 | 409; error: string }>;
  // api/logs-confirm.ts exports POST only.
  ```

- [ ] **Step 1: Write the failing tests**

Two edits to the top of `tests/logs.test.ts` first. The D1 fake hardcodes `meta: { changes: 7 }`; make it a module-level `let changes = 7;`, reset in `beforeEach`, and returned as `meta: { changes }` — `7` stays the default so the existing `prune` test is untouched. And add the endpoint import beside the two already there:

```ts
const { POST: CONFIRM_POST } = await import('../api/logs-confirm.js');
```

```ts
describe('confirm', () => {
  const ID = '11111111-2222-4333-8444-555555555555';
  const confirmReq = (id: string, body: unknown, headers = { 'x-api-key': KEY }) =>
    CONFIRM_POST(new Request(`https://x/api/logs-confirm?id=${id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }));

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
    ['unknown id',       [],                                                    404, 'not found'],
    ['not a draft',      [{ draft: 0, confirmed_at: null, created_at: 0 }],      409, 'not a draft'],
    ['already confirmed',[{ draft: 1, confirmed_at: 5, created_at: 0 }],         409, 'already confirmed'],
    ['window closed',    [{ draft: 1, confirmed_at: null, created_at: 0 }],      409, 'confirm window closed'],
  ])('explains why it did nothing: %s', async (_label, diagnosis, status, error) => {
    changes = 0;
    rows = diagnosis as Record<string, unknown>[];
    const res = await confirmReq(ID, { action: 'delete' });
    expect(res.status).toBe(status);
    expect((await res.json()).error).toBe(error);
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
```

New `tests/sql.test.ts` — the window rides on SQLite affinity with string-bound params, so prove it against a real engine rather than the fake:

```ts
import { DatabaseSync } from 'node:sqlite';
// Build the logs table from schema.sql, insert with String(...) params as lib/d1.ts does.
it('enforces the window even though every param is bound as a string', () => { /* fresh → 1, stale → 0 */ });
it('refuses a second keep, so confirmed_at is never re-stamped', () => { /* second run → 0 */ });
it('stores string-bound numbers with integer affinity', () => { /* typeof(created_at) === 'integer' */ });
it('leaves an official row alone when delete names it', () => { /* draft = 0 → changes 0, row still there */ });
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `npx vitest run tests/logs.test.ts tests/sql.test.ts`
Expected: FAIL — `api/logs-confirm.js` does not resolve, `confirm` is not exported.

- [ ] **Step 3: Implement `confirm` in `lib/logs.ts`**

Signature per the Interfaces block. In order: reject an action that is neither `'keep'` nor `'delete'` with `BadRequest`; return `{ok: false, status: 404, error: 'not found'}` for an id failing `UUID_RE`; run the one statement for the action with `cutoff = now - DRAFT_WINDOW_MS`; return `{ok: true, action}` when `meta.changes` is above zero.

Only when `changes` is zero, run `SELECT draft, confirmed_at, created_at FROM logs WHERE id = ?` and map it to the four outcomes in the Review Focus and test table above, in that order — missing row, `draft = 0`, `confirmed_at` set, otherwise the window.

```sql
UPDATE logs SET confirmed_at = ?
 WHERE id = ? AND draft = 1 AND confirmed_at IS NULL AND created_at >= ?;
DELETE FROM logs
 WHERE id = ? AND draft = 1 AND confirmed_at IS NULL AND created_at >= ?;
```

- [ ] **Step 4: Implement `api/logs-confirm.ts`**

`export async function POST(req: Request)`, modelled on `api/logs.ts`'s POST: `ingestAuthorized` or `401`; unparseable body or `400 invalid json`; read `id` from `new URL(req.url).searchParams`; call `confirm`; `BadRequest` becomes `400`, any other throw becomes `502`, so the client never receives Vercel's HTML error page. No CORS headers — unlike `api/logs-raw.ts` this is called by the game process, not by a browser on another origin.

- [ ] **Step 5: Add the rewrite**

In `vercel.json`, `/api/logs/:id/confirm` → `/api/logs-confirm?id=:id`, placed **before** the `/api/logs/:id` rule.

- [ ] **Step 6: Run the tests to verify they pass**

Run: `npx tsc --noEmit && npx vitest run`
Expected: TypeScript clean, every test passing.

- [ ] **Step 7: Document it**

In `README.md`: add `POST /api/logs/:id/confirm` to the endpoint table (auth `x-api-key`), and a short section with the request shape, the two actions, the four error cases with their codes, and the note that `delete` drops the D1 row while the R2 body waits for the lifecycle rule. Update the test count.

- [ ] **Step 8: Commit**

```bash
git add lib/logs.ts api/logs-confirm.ts vercel.json tests/logs.test.ts tests/sql.test.ts README.md
git commit -m "Add POST /api/logs/:id/confirm for keep and delete"
```

---

### Task 3: the status column in the Logs tab

**Files:**
- Modify: `lib/ui.ts`
- Modify: `tests/ui.test.ts`

**Interfaces:**
- Consumes: `state` and `confirmMsLeft` on each listing item, from Task 1.
- Produces: nothing other tasks use.

- [ ] **Step 1: Write the failing test**

`tests/ui.test.ts` compiles the embedded `<script>` with `new Function` — a stray backtick in the template literal kills the whole page without tsc noticing. Extend it to also assert the new pieces are present:

```ts
it('renders a state label for each of the three non-official states', () => {
  for (const needle of ['stateLabel', 'unanswered', 'pending', 'confirmed']) {
    expect(ADMIN_HTML).toContain(needle);
  }
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run tests/ui.test.ts`
Expected: FAIL — `stateLabel` is not in the document.

- [ ] **Step 3: Implement the column**

In `lib/ui.ts`:
- A sixth `<th>trạng thái</th>` in the logs table header, and `td.colSpan` raised from `5` to `6` in both the empty-state and error-state blocks.
- `function stateLabel(item)` next to `fmtTime`, returning `''` for `official`, `'⏳ draft (còn Np)'` for `pending` using `confirmMsLeft` rounded up to whole minutes, `'⚠ client không trả lời'` for `unanswered`, and `'✓ client xác nhận giữ'` for `confirmed`. `official` stays blank so the common case adds no noise.
- Append its cell in the existing row loop, before the action cell. No timer: the label is computed when the page loads, and `Tải lại` refreshes it.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `npx tsc --noEmit && npx vitest run`
Expected: TypeScript clean, every test passing.

- [ ] **Step 5: Commit**

```bash
git add lib/ui.ts tests/ui.test.ts
git commit -m "Show the draft state of each log in the admin table"
```

---

## After the last task

The live database needs the two columns before the deploy can serve a read, because `COLS` selects them. Hand this to the user — do not run it:

```bash
npx wrangler d1 execute halagames-logs --remote \
  --command "ALTER TABLE logs ADD COLUMN draft INTEGER NOT NULL DEFAULT 0;"
npx wrangler d1 execute halagames-logs --remote \
  --command "ALTER TABLE logs ADD COLUMN confirmed_at INTEGER;"
```

Order matters: apply the migration **before** pushing, because a push to `main` is a production deploy and the new `SELECT` fails against the old table.
