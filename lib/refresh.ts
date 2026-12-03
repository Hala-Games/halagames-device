import {
  CSV_URL,
  DEFAULT_KEYWORDS,
  decodeCsv,
  matchModels,
  normalizeKeywords,
  parseCsv,
  type Keywords,
  type ListName,
} from './match.js';
import { DEVICES_KEY, KEYWORDS_KEY, LAST_RUN_KEY, readJson, writeJson } from './store.js';

export type LastRun = {
  startedAt: string;
  finishedAt: string;
  ok: boolean;
  trigger: string;
  error?: string;
  rowCount?: number;
  counts?: Record<ListName, number>;
  durationMs: number;
};

export async function getKeywords(): Promise<Keywords> {
  const stored = await readJson<unknown>(KEYWORDS_KEY);
  // Seed defaults only when the object is absent, so emptying a list does not resurrect them.
  if (stored === null) return structuredClone(DEFAULT_KEYWORDS);
  return normalizeKeywords(stored);
}

export const getLastRun = () => readJson<LastRun>(LAST_RUN_KEY);

export const saveKeywords = (keywords: Keywords) => writeJson(KEYWORDS_KEY, keywords);

/** Fetch -> parse -> match -> write devices.json. Leaves the previous devices.json
 *  untouched if anything fails, so a bad source cannot wipe a good list. */
export async function refresh(trigger: string, known?: Keywords): Promise<LastRun> {
  const t0 = Date.now();
  const startedAt = new Date().toISOString();
  let ok = false;
  let error: string | undefined;
  let rowCount: number | undefined;
  let counts: Record<ListName, number> | undefined;

  try {
    const keywords = known ?? (await getKeywords());
    const res = await fetch(CSV_URL, { cache: 'no-store' });
    if (!res.ok) throw new Error(`source HTTP ${res.status}`);
    const parsed = matchModels(parseCsv(decodeCsv(await res.arrayBuffer())), keywords);
    rowCount = parsed.rowCount;
    counts = parsed.counts;

    await writeJson(DEVICES_KEY, {
      generatedAt: new Date().toISOString(),
      trigger,
      source: CSV_URL,
      csvRows: parsed.rowCount,
      counts: parsed.counts,
      keywords,
      ...parsed.models,
    });
    ok = true;
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  const run: LastRun = {
    startedAt,
    finishedAt: new Date().toISOString(),
    ok,
    trigger,
    error,
    rowCount,
    counts,
    durationMs: Date.now() - t0,
  };
  // Best effort: a failed run must still be visible, but a broken R2 write must not
  // mask the original error.
  await writeJson(LAST_RUN_KEY, run).catch(() => {});
  return run;
}
