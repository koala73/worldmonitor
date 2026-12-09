import { MIN_MARKET_COMPLETION_RATIO } from '../ops/coverage.js';

// The daily scrape runs on several cron ticks (02:00-05:00 UTC). A tick only
// scrapes the retailers that have no terminal run in this cycle, so a deploy
// that stops the container mid-scrape costs one tick, not the day's data.
// 20h covers every tick of one cycle and expires before the next day's 02:00.
export const RESUME_WINDOW_HOURS = 20;

export interface ResumeRunRow {
  slug: string;
  status: string;
  pages_attempted: number | string | null;
  pages_succeeded: number | string | null;
}

export function completedRetailersStatement(windowHours = RESUME_WINDOW_HOURS) {
  return {
    sql: `SELECT r.slug, sr.status, sr.pages_attempted, sr.pages_succeeded
     FROM scrape_runs sr
     JOIN retailers r ON r.id = sr.retailer_id
     WHERE sr.status IN ('completed', 'partial')
       AND sr.started_at > NOW() - make_interval(hours => $1)`,
    params: [windowHours],
  };
}

// A 'partial' run that kept under half its pages is not a finished retailer:
// coles_au reached 1 of 12 on 2026-12-09 (a Firecrawl HTTP 500 cooldown), the
// 03:00-05:00 ticks skipped it, and AU stayed COVERAGE_DEGRADED until the next
// day. Below the market completion floor the later ticks of the cycle retry it,
// at most one run per tick. Postgres returns counts as strings for bigint.
export function finishedRetailerSlugs(rows: readonly ResumeRunRow[]): Set<string> {
  const finished = new Set<string>();
  for (const row of rows) {
    if (row.status === 'completed') {
      finished.add(row.slug);
      continue;
    }
    const attempted = Number(row.pages_attempted ?? 0);
    const succeeded = Number(row.pages_succeeded ?? 0);
    if (row.status === 'partial' && attempted > 0 && succeeded / attempted >= MIN_MARKET_COMPLETION_RATIO) {
      finished.add(row.slug);
    }
  }
  return finished;
}

// Disabled retailers stay in the list: scrapeRetailer syncs their active flag
// to the database before returning.
export function retailersToScrape<T extends { slug: string; enabled: boolean }>(
  configs: T[],
  completedSlugs: ReadonlySet<string>,
): T[] {
  return configs.filter((config) => !config.enabled || !completedSlugs.has(config.slug));
}
