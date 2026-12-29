import { describe, expect, it } from 'vitest';
import { MIN_MARKET_COMPLETION_RATIO } from '../ops/coverage.js';
import {
  completedRetailersStatement,
  finishedRetailerSlugs,
  RESUME_WINDOW_HOURS,
  retailersToScrape,
} from './scrape-resume.js';

// A deploy that lands mid-scrape stops the container (seed-consumer-prices,
// 2026-10-24 02:09Z): retailers that finished keep their terminal run, the
// rest are left at status='running'. The next cron tick of the same day must
// scrape only the retailers that never reached a terminal run.
describe('retailersToScrape', () => {
  const configs = [
    { slug: 'carrefour_ae', enabled: true },
    { slug: 'coles_au', enabled: true },
    { slug: 'kroger_us', enabled: true },
    { slug: 'waitrose_gb', enabled: true },
    { slug: 'old_retailer', enabled: false },
  ];

  it('skips retailers with a completed or partial run in this cycle', () => {
    const done = new Set(['carrefour_ae', 'kroger_us']);
    expect(retailersToScrape(configs, done).map((c) => c.slug)).toEqual(['coles_au', 'waitrose_gb', 'old_retailer']);
  });

  it('scrapes every retailer when nothing has finished yet', () => {
    expect(retailersToScrape(configs, new Set()).map((c) => c.slug)).toEqual(configs.map((c) => c.slug));
  });

  it('keeps disabled retailers so their active flag still syncs to the database', () => {
    const done = new Set(configs.map((c) => c.slug));
    expect(retailersToScrape(configs, done).map((c) => c.slug)).toEqual(['old_retailer']);
  });
});

describe('completedRetailersStatement', () => {
  it('reads only completed and partial runs inside the resume window', () => {
    const { sql, params } = completedRetailersStatement();
    expect(sql).toMatch(/status IN \('completed', 'partial'\)/);
    expect(sql).not.toMatch(/'running'|'failed'/);
    expect(sql).toMatch(/started_at > NOW\(\) - make_interval\(hours => \$1\)/);
    expect(params).toEqual([RESUME_WINDOW_HOURS]);
  });

  // The cycle's ticks run 02:00-05:00 UTC, so a run can start as late as about
  // 05:15. The window must cover the whole same-day cycle and still expire
  // before the next day's 02:00 tick, or a retailer would never scrape again.
  it('spans one cycle and ends before the next one starts', () => {
    expect(RESUME_WINDOW_HOURS).toBeGreaterThanOrEqual(4);
    expect(RESUME_WINDOW_HOURS).toBeLessThan(24 - 3.25);
  });
});

// coles_au, 2026-12-09: the 02:06Z run reached 1 of 12 pages (Firecrawl HTTP 500
// cooldown) and ended 'partial'. 'partial' counted as finished, so the 03:00,
// 04:00 and 05:00 ticks never retried it and AU stayed COVERAGE_DEGRADED until
// the next day. A partial run below the market completion floor is not finished.
describe('finishedRetailerSlugs', () => {
  const run = (slug: string, status: string, attempted: number, succeeded: number) => ({
    slug,
    status,
    pages_attempted: attempted,
    pages_succeeded: succeeded,
  });

  it('treats a completed run as finished', () => {
    expect(finishedRetailerSlugs([run('kroger_us', 'completed', 12, 12)])).toEqual(new Set(['kroger_us']));
  });

  it('treats a partial run at or above the completion floor as finished', () => {
    const atFloor = Math.ceil(12 * MIN_MARKET_COMPLETION_RATIO);
    expect(finishedRetailerSlugs([run('coles_au', 'partial', 12, atFloor)])).toEqual(new Set(['coles_au']));
  });

  it('keeps a partial run below the completion floor eligible for a retry', () => {
    const belowFloor = Math.ceil(12 * MIN_MARKET_COMPLETION_RATIO) - 1;
    expect(finishedRetailerSlugs([run('coles_au', 'partial', 12, 1), run('x', 'partial', 12, belowFloor)])).toEqual(
      new Set(),
    );
  });

  it('lets a later strong run finish a retailer an earlier weak run left open', () => {
    const runs = [run('coles_au', 'partial', 12, 1), run('coles_au', 'partial', 12, 10)];
    expect(finishedRetailerSlugs(runs)).toEqual(new Set(['coles_au']));
  });

  it('never treats a run with no attempted pages as finished unless it completed', () => {
    expect(finishedRetailerSlugs([run('a', 'partial', 0, 0)])).toEqual(new Set());
  });

  it('reads Postgres counts that arrive as strings', () => {
    expect(finishedRetailerSlugs([run('a', 'partial', '12' as unknown as number, '10' as unknown as number)])).toEqual(
      new Set(['a']),
    );
  });
});
