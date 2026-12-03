import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { batch, query } from '../lib/d1.js';

const sent: { url: string; body: { sql?: string; params?: unknown[]; batch?: unknown[] } }[] = [];

function stubFetch(status: number, payload: unknown, text?: string) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { body: string }) => {
      sent.push({ url, body: JSON.parse(init.body) });
      return new Response(text ?? JSON.stringify(payload), { status });
    }),
  );
}

const ok = (results: unknown[]) => ({ success: true, result: [{ results, success: true }] });

beforeEach(() => {
  sent.length = 0;
  process.env.R2_ACCOUNT_ID = 'acct';
  process.env.D1_DATABASE_ID = 'dbid';
  process.env.CLOUDFLARE_API_TOKEN = 'tok';
});

afterEach(() => vi.unstubAllGlobals());

describe('query', () => {
  it('posts to the documented D1 endpoint', async () => {
    stubFetch(200, ok([{ n: 1 }]));
    const res = await query('SELECT 1');
    expect(sent[0].url).toBe(
      'https://api.cloudflare.com/client/v4/accounts/acct/d1/database/dbid/query',
    );
    expect(res.results).toEqual([{ n: 1 }]);
  });

  it('sends every param as a string, because the API documents array-of-string', async () => {
    stubFetch(200, ok([]));
    await query('INSERT INTO logs VALUES (?,?,?)', ['id', 1700000000000, null]);
    expect(sent[0].body.params).toEqual(['id', '1700000000000', null]);
  });

  it('throws on an HTTP error, a success:false envelope, and a non-JSON body', async () => {
    stubFetch(403, { success: false, errors: [{ code: 10000, message: 'Authentication error' }] });
    await expect(query('SELECT 1')).rejects.toThrow('10000 Authentication error');

    stubFetch(200, { success: false, errors: [{ code: 7500, message: 'no such table: logs' }] });
    await expect(query('SELECT 1')).rejects.toThrow('no such table: logs');

    stubFetch(200, { success: true, result: [{ results: [], success: false }] });
    await expect(query('SELECT 1')).rejects.toThrow('statement failed');

    stubFetch(502, null, '<html>bad gateway</html>');
    await expect(query('SELECT 1')).rejects.toThrow('D1 HTTP 502');
  });

  it('throws a named error when an env var is missing', async () => {
    delete process.env.D1_DATABASE_ID;
    stubFetch(200, ok([]));
    await expect(query('SELECT 1')).rejects.toThrow('missing env D1_DATABASE_ID');
  });
});

describe('batch', () => {
  it('sends one request holding every statement, params stringified', async () => {
    stubFetch(200, {
      success: true,
      result: [
        { results: [{ n: 2 }], success: true },
        { results: [{ id: 'a' }], success: true },
      ],
    });
    const out = await batch([
      { sql: 'SELECT COUNT(*) AS n FROM logs' },
      { sql: 'SELECT id FROM logs LIMIT ? OFFSET ?', params: [20, 0] },
    ]);
    expect(sent).toHaveLength(1);
    expect(sent[0].body.batch).toEqual([
      { sql: 'SELECT COUNT(*) AS n FROM logs', params: [] },
      { sql: 'SELECT id FROM logs LIMIT ? OFFSET ?', params: ['20', '0'] },
    ]);
    expect(out[0].results).toEqual([{ n: 2 }]);
    expect(out[1].results).toEqual([{ id: 'a' }]);
  });
});
