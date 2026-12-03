/** Pure helpers: CSV parsing + keyword matching. Platform-free, so they are unit-testable. */

export const LIST_NAMES = ['flagship', 'expensive', 'bad'] as const;
export type ListName = (typeof LIST_NAMES)[number];
export type Keywords = Record<ListName, string[]>;

export const CSV_URL = 'https://storage.googleapis.com/play_public/supported_devices.csv';
export const CSV_HEADER = ['Retail Branding', 'Marketing Name', 'Device', 'Model'];
/** The real file has ~54k rows. Anything far below that means a truncated/changed source. */
export const MIN_ROWS = 30000;

export const DEFAULT_KEYWORDS: Keywords = {
  flagship: [
    'Galaxy S22', 'Galaxy S23', 'Galaxy S24', 'Galaxy S25', 'Galaxy S26', 'Galaxy S27',
    'Galaxy Fold', 'Galaxy Z Flip*',
    'Xiaomi 15 Ultra', 'Xiaomi 16 Ultra', 'Xiaomi 17 Ultra', 'Xiaomi 18 Ultra',
    'Pixel',
  ],
  expensive: [
    'Galaxy S10', 'Galaxy S11', 'Galaxy S12', 'Galaxy S20', 'Galaxy S21', 'Galaxy S22',
    'Galaxy S23', 'Galaxy S24', 'Galaxy S25', 'Galaxy S26', 'Galaxy S27',
    'Galaxy Note*', 'Galaxy A5', 'Galaxy Tab S*', 'Galaxy Fold', 'Galaxy Z Flip*',
    'Xiaomi 11', 'Xiaomi 13', 'Xiaomi 14', 'Xiaomi 15', 'Xiaomi 16', 'Xiaomi 17', 'Xiaomi 18',
    'Pixel',
    'Find X8', 'Find X9', 'Find X10', 'Find X11', 'Find N2', 'Find N3', 'Find N4',
    'Xperia',
  ],
  bad: ['Galaxy A13', 'Wildfire E3 lite', 'Wildfire E3'],
};

/** Google serves the file as UTF-16LE with a BOM; pick the decoder from the BOM so a
 *  future switch to UTF-8 does not silently produce garbage. */
export function decodeCsv(buf: ArrayBuffer): string {
  const b = new Uint8Array(buf);
  let encoding = 'utf-8';
  let offset = 0;
  if (b[0] === 0xff && b[1] === 0xfe) {
    encoding = 'utf-16le';
    offset = 2;
  } else if (b[0] === 0xfe && b[1] === 0xff) {
    encoding = 'utf-16be';
    offset = 2;
  } else if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) {
    offset = 3;
  }
  return new TextDecoder(encoding).decode(b.subarray(offset));
}

/** RFC4180-ish parser: handles quotes, escaped `""`, commas and newlines inside quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      cell = '';
      rows.push(row);
      row = [];
    } else if (ch !== '\r') cell += ch;
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

/**
 * Does `marketing` match `keyword`?
 *
 * Default: the keyword must end on a boundary — the character right after it must not be a
 * letter or digit. So `Galaxy A5` matches `Galaxy A5 (2016)` and `Galaxy A5(2017)` but not
 * `Galaxy A50`; `Galaxy Fold` matches `Galaxy Fold 5G` but not `Galaxy Folder`. A `+` or `™`
 * right after the keyword still matches (`Galaxy S22+`, `Xperia™ C4`).
 *
 * Trailing `*`: plain substring, for a whole series under one keyword — `Galaxy Tab S*` covers
 * `Galaxy Tab S10 Ultra`, `Xiaomi 17*` covers `Xiaomi 17T Pro`.
 *
 * Both arguments must already be lowercased.
 */
export function matchesKeyword(marketing: string, keyword: string): boolean {
  if (keyword.endsWith('*')) {
    const stem = keyword.slice(0, -1).trimEnd();
    return stem !== '' && marketing.includes(stem);
  }
  let i = marketing.indexOf(keyword);
  while (i >= 0) {
    const next = marketing[i + keyword.length];
    if (next === undefined || !/[a-z0-9]/.test(next)) return true;
    i = marketing.indexOf(keyword, i + 1);
  }
  return false;
}

export type MatchResult = {
  rowCount: number;
  models: Record<ListName, string[]>;
  counts: Record<ListName, number>;
};

/** Marketing Name matches keyword -> collect Model. Case-insensitive, deduped, sorted. */
export function matchModels(rows: string[][], keywords: Keywords): MatchResult {
  const header = rows[0] ?? [];
  if (CSV_HEADER.some((h, i) => header[i] !== h)) {
    throw new Error(`unexpected CSV header: ${JSON.stringify(header)}`);
  }
  const data = rows.slice(1).filter((r) => r.length === 4 && r[3]);
  if (data.length < MIN_ROWS) {
    throw new Error(`CSV too small: ${data.length} rows (< ${MIN_ROWS})`);
  }

  const lowered = LIST_NAMES.map((name) => ({
    name,
    keys: (keywords[name] ?? []).map((k) => k.toLowerCase()).filter(Boolean),
    hits: new Set<string>(),
  }));

  for (const r of data) {
    const mkt = r[1].toLowerCase();
    if (!mkt) continue;
    for (const list of lowered) {
      for (const k of list.keys) {
        if (matchesKeyword(mkt, k)) {
          list.hits.add(r[3]);
          break;
        }
      }
    }
  }

  const models = {} as Record<ListName, string[]>;
  const counts = {} as Record<ListName, number>;
  for (const list of lowered) {
    models[list.name] = [...list.hits].sort();
    counts[list.name] = list.hits.size;
  }
  return { rowCount: data.length, models, counts };
}

/** Per-keyword hit count, so the UI can show keywords that match nothing. */
export function keywordHits(rows: string[][], keys: string[]): Record<string, number> {
  const data = rows.slice(1).filter((r) => r.length === 4 && r[3]);
  const out: Record<string, number> = {};
  for (const k of keys) {
    const needle = k.toLowerCase();
    const seen = new Set<string>();
    for (const r of data) if (matchesKeyword(r[1].toLowerCase(), needle)) seen.add(r[3]);
    out[k] = seen.size;
  }
  return out;
}

export function normalizeKeywords(input: unknown): Keywords {
  const obj = (input ?? {}) as Record<string, unknown>;
  const out = {} as Keywords;
  for (const name of LIST_NAMES) {
    const raw = Array.isArray(obj[name]) ? (obj[name] as unknown[]) : [];
    // preserve original casing, deduped case-insensitively, order kept
    const kept: string[] = [];
    const dedupe = new Set<string>();
    for (const v of raw) {
      if (typeof v !== 'string') continue;
      const s = v.trim();
      if (!s || s.length > 80) continue;
      const key = s.toLowerCase();
      if (dedupe.has(key)) continue;
      dedupe.add(key);
      kept.push(s);
    }
    out[name] = kept;
  }
  return out;
}
