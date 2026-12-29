import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import {
  COMMODITY_SPARKLINE_DASHBOARD_POINTS,
  capCommoditySparklines,
} from '../scripts/_commodity-sparkline-dashboard.mjs';
import { sanitizeBootstrapValue as publisherSanitize } from '../scripts/_bootstrap-public-payload.mjs';
import { sanitizeBootstrapValue as edgeSanitize } from '../api/_bootstrap-public-payload.js';
import { sparklineSpanLabel } from '../src/utils/sparkline-span.ts';

const FIVE_MIN = 300;
const START = Date.UTC(2026, 11, 4, 12, 0, 0);

function quote(points: number, extra: Record<string, unknown> = {}) {
  return {
    symbol: 'GC=F',
    name: 'Gold',
    display: 'GOLD',
    price: points,
    change: 0.4,
    sparkline: Array.from({ length: points }, (_, i) => i + 1),
    sparklineIntervalSeconds: FIVE_MIN,
    sparklineStartAt: START,
    ...extra,
  };
}

// Time of point i on the client's even axis.
const timeOf = (q: { sparklineStartAt: number; sparklineIntervalSeconds: number }, i: number) => (
  q.sparklineStartAt + i * q.sparklineIntervalSeconds * 1000
);

describe('commodity sparkline dashboard cap', () => {
  it('keeps a full trading day as 96 points on an exact 15-minute axis ending at the latest close', () => {
    const full = quote(288);
    const [capped] = capCommoditySparklines({ quotes: [full] }).quotes;

    assert.equal(COMMODITY_SPARKLINE_DASHBOARD_POINTS, 96);
    assert.equal(capped.sparkline.length, 96);
    assert.equal(capped.sparklineIntervalSeconds, 900);
    assert.equal(capped.sparkline.at(-1), 288, 'the latest close is kept, matching the quote price');
    // Every kept value sits at the same wall-clock time it had before.
    capped.sparkline.forEach((value: number, i: number) => {
      assert.equal(timeOf(capped, i), timeOf(full, value - 1));
    });
  });

  it('keeps the 24h label of a full day and names the first drawn point of a partial session', () => {
    const since = (when: string) => `since ${when}`;
    const now = START + 288 * FIVE_MIN * 1000;
    const label = (q: Parameters<typeof sparklineSpanLabel>[0]) => sparklineSpanLabel(q, { now, locale: 'en-US', since });

    const [fullDay] = capCommoditySparklines({ quotes: [quote(288)] }).quotes;
    assert.equal(label(fullDay), label(quote(288)));
    assert.equal(label(fullDay), '24h');

    // 150 bars at a factor of 2 keep the odd indices so the latest close
    // survives; the first drawn point is the second bar, 5 minutes later.
    const [partial] = capCommoditySparklines({ quotes: [quote(150)] }).quotes;
    assert.equal(partial.sparkline.length, 75);
    assert.equal(partial.sparklineStartAt, START + FIVE_MIN * 1000);
    assert.equal(label(partial), 'since Fri 12:05 UTC');
  });

  it('keeps a partial session partial when the cap would round its span up to a full day', () => {
    const since = (when: string) => `since ${when}`;
    for (const points of [286, 287]) {
      const now = START + 288 * FIVE_MIN * 1000;
      const label = (q: Parameters<typeof sparklineSpanLabel>[0]) => sparklineSpanLabel(q, { now, locale: 'en-US', since });
      const original = quote(points);
      const [capped] = capCommoditySparklines({ quotes: [original] }).quotes;
      assert.match(label(original), /^since /, `${points} bars are a partial session`);
      assert.match(label(capped), /^since /, `${points} bars stay a partial session after the cap`);
      assert.ok(
        capped.sparkline.length * capped.sparklineIntervalSeconds <= points * FIVE_MIN,
        `${points} bars: the capped series never claims more time than the source covers`,
      );
      assert.equal(capped.sparkline.at(-1), points, 'the latest close is kept');
      capped.sparkline.forEach((value: number, i: number) => {
        assert.equal(timeOf(capped, i), timeOf(original, value - 1));
      });
    }
  });

  it('returns short series, unlabelled series and the payload itself untouched when nothing exceeds the cap', () => {
    const short = quote(96);
    const payload = { quotes: [short, quote(0)] };
    assert.equal(capCommoditySparklines(payload), payload);

    const unlabelled = { symbol: 'X', sparkline: Array.from({ length: 200 }, (_, i) => i) };
    const [capped] = capCommoditySparklines({ quotes: [unlabelled] }).quotes;
    // A factor of 3 keeps indices 4, 7, ... 199: index 1 has only two bars behind it.
    assert.equal(capped.sparkline.length, 66);
    assert.equal(capped.sparkline.at(-1), 199);
    assert.equal('sparklineIntervalSeconds' in capped, false);
    assert.equal('sparklineStartAt' in capped, false);
  });

  it('does not mutate the seed payload', () => {
    const payload = { quotes: [quote(288)] };
    const before = structuredClone(payload);
    capCommoditySparklines(payload);
    assert.deepEqual(payload, before);
  });

  it('is applied by every bootstrap transport, and the Edge mirror matches the scripts source', () => {
    const payload = { quotes: [quote(288)] };
    assert.equal(publisherSanitize('commodityQuotes', payload).quotes[0].sparkline.length, 96);
    assert.equal(edgeSanitize('commodityQuotes', payload).quotes[0].sparkline.length, 96);

    const scriptsHelper = readFileSync(new URL('../scripts/_commodity-sparkline-dashboard.mjs', import.meta.url), 'utf8');
    const edgeHelper = readFileSync(new URL('../api/_commodity-sparkline-dashboard.js', import.meta.url), 'utf8');
    assert.equal(edgeHelper, scriptsHelper, 'Edge helper mirror must match the scripts-packaged source');
  });
});
