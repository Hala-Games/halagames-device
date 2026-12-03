import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CSV_HEADER, MIN_ROWS } from '../lib/match.js';

/** In-memory stand-in for R2, so the handlers run without credentials. */
const store = new Map<string, unknown>();

vi.mock('../lib/store.js', () => ({
  KEYWORDS_KEY: 'keywords.json',
  DEVICES_KEY: 'devices.json',
  LAST_RUN_KEY: 'last-run.json',
  readJson: async (key: string) => (store.has(key) ? store.get(key) : null),
  writeJson: async (key: string, value: unknown) => void store.set(key, value),
  getObject: async (key: string) =>
    store.has(key) ? { body: new ReadableStream(), etag: '"x"', length: 1 } : null,
}));

const { GET, POST } = await import('../api/admin.js');

const PASSWORD = 'secret-pw';
const basic = (pw: string) => `Basic ${Buffer.from(`admin:${pw}`).toString('base64')}`;

function csvFixture(extra: string[]): ArrayBuffer {
  const filler = Array.from(
    { length: MIN_ROWS },
    (_, i) => `"","Filler ${i}","dev${i}","MODEL-${i}"`,
  );
  const text = [CSV_HEADER.join(','), ...filler, ...extra].join('\r\n') + '\r\n';
  const out = new Uint8Array(2 + text.length * 2);
  out[0] = 0xff;
  out[1] = 0xfe;
  for (let i = 0; i < text.length; i++) {
    out[2 + i * 2] = text.charCodeAt(i) & 0xff;
    out[3 + i * 2] = text.charCodeAt(i) >> 8;
  }
  return out.buffer;
}

const CSV = csvFixture([
  '"samsung","Galaxy S22 Ultra","b0q","SM-S908E"',
  '"samsung","Galaxy A03","a03","SM-A035F"',
]);

const post = (body: unknown, opts: { auth?: string; contentType?: string } = {}) =>
  POST(
    new Request('https://x/api/admin', {
      method: 'POST',
      headers: {
        ...(opts.auth === undefined ? { authorization: basic(PASSWORD) } : opts.auth ? { authorization: opts.auth } : {}),
        'content-type': opts.contentType ?? 'application/json',
      },
      body: JSON.stringify(body),
    }),
  );

beforeEach(() => {
  store.clear();
  process.env.ADMIN_PASSWORD = PASSWORD;
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(CSV, { status: 200 })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('auth', () => {
  it('rejects a missing, wrong, or malformed Authorization header', async () => {
    const paths = [
      new Request('https://x/'),
      new Request('https://x/', { headers: { authorization: basic('wrong') } }),
      new Request('https://x/', { headers: { authorization: 'Basic %%%' } }),
      new Request('https://x/', { headers: { authorization: 'Bearer token' } }),
      new Request('https://x/', {
        headers: { authorization: `Basic ${Buffer.from('nocolon').toString('base64')}` },
      }),
    ];
    for (const req of paths) {
      const res = await GET(req);
      expect(res.status).toBe(401);
      expect(res.headers.get('WWW-Authenticate')).toContain('Basic');
    }
  });

  it('rejects everything when ADMIN_PASSWORD is unset', async () => {
    delete process.env.ADMIN_PASSWORD;
    expect((await GET(new Request('https://x/', { headers: { authorization: basic('') } }))).status).toBe(401);
  });

  it('serves the admin page with the right password', async () => {
    const res = await GET(new Request('https://x/', { headers: { authorization: basic(PASSWORD) } }));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
  });
});

describe('POST validation', () => {
  it('rejects a form content-type with 415', async () => {
    const res = await post({ action: 'run' }, { contentType: 'application/x-www-form-urlencoded' });
    expect(res.status).toBe(415);
  });

  it.each([
    [{ action: 'add', list: 'nope', keyword: 'x' }, 400],
    [{ action: 'nope', list: 'bad', keyword: 'x' }, 400],
    [{ action: 'add', list: 'bad', keyword: '   ' }, 400],
    [{ action: 'add', list: 'bad', keyword: 'x'.repeat(81) }, 400],
  ])('rejects %j', async (body, status) => {
    expect((await post(body)).status).toBe(status);
  });
});

describe('keyword edits', () => {
  it('builds devices.json from the edited list on a first add to an empty store', async () => {
    const res = await post({ action: 'add', list: 'bad', keyword: 'Galaxy A03' });
    expect(res.status).toBe(200);
    const data = (await res.json()) as { keywords: Record<string, string[]>; lastRun: { ok: boolean } };
    expect(data.keywords.bad).toContain('Galaxy A03');
    expect(data.lastRun.ok).toBe(true);

    const devices = store.get('devices.json') as { bad: string[]; keywords: Record<string, string[]> };
    expect(devices.bad).toContain('SM-A035F'); // matched by the keyword just added
    expect(devices.keywords.bad).toContain('Galaxy A03');
    expect(store.get('keywords.json')).toEqual(data.keywords);
  });

  it('delete removes the keyword and rebuilds without it', async () => {
    await post({ action: 'add', list: 'bad', keyword: 'Galaxy A03' });
    const res = await post({ action: 'delete', list: 'bad', keyword: 'galaxy a03' }); // case-insensitive
    const data = (await res.json()) as { keywords: Record<string, string[]> };
    expect(data.keywords.bad).not.toContain('Galaxy A03');
    expect((store.get('devices.json') as { bad: string[] }).bad).not.toContain('SM-A035F');
  });
});

describe('refresh failures', () => {
  it('leaves devices.json untouched and records ok:false when the source fails', async () => {
    await post({ action: 'run' }); // seed a good devices.json
    const good = store.get('devices.json');
    expect(good).toBeDefined();

    vi.stubGlobal('fetch', vi.fn(async () => new Response('nope', { status: 503 })));
    const res = await post({ action: 'run' });
    const { lastRun } = (await res.json()) as { lastRun: { ok: boolean; error: string } };
    expect(lastRun.ok).toBe(false);
    expect(lastRun.error).toContain('503');
    expect(store.get('devices.json')).toBe(good); // same object, never rewritten
    expect(store.get('last-run.json')).toMatchObject({ ok: false });
  });

  it('leaves devices.json untouched when the CSV header changes', async () => {
    await post({ action: 'run' });
    const good = store.get('devices.json');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(csvFixture([]).slice(0, 2), { status: 200 })));
    const res = await post({ action: 'run' });
    const { lastRun } = (await res.json()) as { lastRun: { ok: boolean } };
    expect(lastRun.ok).toBe(false);
    expect(store.get('devices.json')).toBe(good);
  });
});

describe('state and preview', () => {
  it('returns defaults and the last run', async () => {
    await post({ action: 'run' });
    const res = await GET(
      new Request('https://x/api/admin?action=state', { headers: { authorization: basic(PASSWORD) } }),
    );
    const data = (await res.json()) as { keywords: Record<string, string[]>; lastRun: { ok: boolean } };
    expect(data.keywords.flagship.length).toBeGreaterThan(0);
    expect(data.lastRun.ok).toBe(true);
  });

  it('counts hits per keyword', async () => {
    const res = await GET(
      new Request('https://x/api/admin?action=preview', { headers: { authorization: basic(PASSWORD) } }),
    );
    const { hits } = (await res.json()) as { hits: Record<string, number> };
    expect(hits['Galaxy S22']).toBe(1);
    expect(hits['Galaxy S27']).toBe(0);
  });
});
