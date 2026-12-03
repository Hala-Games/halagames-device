/** Cloudflare D1 over its REST API.
 *  POST /accounts/{account_id}/d1/database/{database_id}/query
 *  Needs an API token with the D1 Write permission — the R2 S3 access keys do NOT work here. */

const API = 'https://api.cloudflare.com/client/v4';

export type Statement = { sql: string; params?: (string | number | null)[] };

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`missing env ${name}`);
  return value;
}

type QueryResult<T> = { results: T[]; success: boolean; meta?: { changes?: number } };
type Envelope<T> = {
  success: boolean;
  result?: QueryResult<T>[];
  errors?: { code: number; message: string }[];
};

/** The REST API documents `params` as an array of strings. SQLite applies the target
 *  column's affinity when comparing, so a stringified number binds correctly against
 *  an INTEGER column, and `LIMIT '20'` is accepted. Verified against node:sqlite. */
const asStrings = (params: (string | number | null)[]) =>
  params.map((p) => (p === null ? null : String(p)));

async function send<T>(body: unknown): Promise<QueryResult<T>[]> {
  const url = `${API}/accounts/${env('R2_ACCOUNT_ID')}/d1/database/${env('D1_DATABASE_ID')}/query`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env('CLOUDFLARE_API_TOKEN')}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  // Read as text first: an error response is not always JSON (502 from an edge, for one).
  const text = await res.text();
  let data: Envelope<T>;
  try {
    data = JSON.parse(text) as Envelope<T>;
  } catch {
    throw new Error(`D1 HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (!res.ok || !data.success) {
    const why = data.errors?.map((e) => `${e.code} ${e.message}`).join('; ') || `HTTP ${res.status}`;
    throw new Error(`D1 error: ${why}`);
  }
  const result = data.result ?? [];
  const failed = result.find((r) => r.success === false);
  if (failed) throw new Error('D1 error: statement failed');
  return result;
}

/** One statement. Returns its rows. */
export async function query<T = Record<string, unknown>>(
  sql: string,
  params: (string | number | null)[] = [],
): Promise<QueryResult<T>> {
  const [first] = await send<T>({ sql, params: asStrings(params) });
  return first ?? { results: [], success: true };
}

/** Several statements in one HTTP round trip. Results come back in order.
 *  D1 batches are not a transaction — a later failure does not roll back an earlier statement. */
export async function batch<T = Record<string, unknown>>(
  statements: Statement[],
): Promise<QueryResult<T>[]> {
  return send<T>({
    batch: statements.map((s) => ({ sql: s.sql, params: asStrings(s.params ?? []) })),
  });
}
