import { handleSchedule } from '@vercel/schedules';
import { refresh } from '../lib/refresh.js';

/** Private: only Vercel's scheduler can invoke this (schedule/v1beta trigger, no route). */
export const POST = handleSchedule(async (metadata) => {
  const run = await refresh('cron');
  console.log(`${metadata.name} ${metadata.executionId}`, JSON.stringify(run));
  // Throw so the run is recorded as failed in Schedules execution history.
  if (!run.ok) throw new Error(`refresh failed: ${run.error}`);
});
