import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseBudgetLabEffectiveTariffHtml, toIsoDate, htmlToPlainText, BUDGET_LAB_TARIFFS_URL } from '../scripts/_trade-parse-utils.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');

const protoSrc = readFileSync(join(root, 'proto/worldmonitor/trade/v1/get_tariff_trends.proto'), 'utf-8');
const tradeDataProtoSrc = readFileSync(join(root, 'proto/worldmonitor/trade/v1/trade_data.proto'), 'utf-8');
const seedSrc = readFileSync(join(root, 'scripts/seed-supply-chain-trade.mjs'), 'utf-8');
const healthSrc = readFileSync(join(root, 'api/health.js'), 'utf-8');
const panelSrc = readFileSync(join(root, 'src/components/TradePolicyPanel.ts'), 'utf-8');
const serviceSrc = readFileSync(join(root, 'src/services/trade/index.ts'), 'utf-8');
const clientGeneratedSrc = readFileSync(join(root, 'src/generated/client/worldmonitor/trade/v1/service_client.ts'), 'utf-8');
const serverGeneratedSrc = readFileSync(join(root, 'src/generated/server/worldmonitor/trade/v1/service_server.ts'), 'utf-8');

// The proto/generated-type block that used to sit here pinned field numbers and
// optional-property declarations that tsc already enforces, and the panel block
// below pinned i18n key names present in the markup. What remains is executable:
// the HTML parser, the date helper, and the freshness-budget relationship that
// is derived from both the seeder and the health config.

describe('FRED effective tariff rate seed integration', () => {
  it('uses FRED customs duties and imports of goods series', () => {
    assert.match(seedSrc, /B235RC1Q027SBEA/);
    assert.match(seedSrc, /A255RC1Q027SBEA/);
  });

  it('attaches the effective tariff snapshot only to the US tariff payload', () => {
    assert.match(seedSrc, /reporter === '840' && usEffectiveTariffRate/);
  });

  it('keeps restrictions snapshot labeled as WTO MFN baseline data', () => {
    assert.match(seedSrc, /measureType: 'WTO MFN Baseline'/);
    assert.match(seedSrc, /description: `WTO MFN baseline: \$\{value\.toFixed\(1\)\}%`/);
  });
});

describe('tariffTrendsUs health-check is meta-only and sits inside TARIFF_TTL', () => {
  // #6316 moved tariffTrendsUs off the single US years=10 data key onto the
  // fleet seed-meta record (same shape as tradeFlows). A meta-only probe
  // watches a 7-day meta TTL, so maxStaleMin MUST sit inside the data TTL
  // (24h since #4873) — otherwise health stays green while every data key
  // has already expired.
  // Prior to that change maxStaleMin was 540 (outside the old single-key
  // budget) and created an 8h–15h silent EMPTY window; see the 2026-04-27
  // incident notes that originally locked this suite.

  function extractSeconds(varName) {
    // Prefer export const / const forms.
    const re = new RegExp(`(?:export\\s+)?const\\s+${varName}\\s*=\\s*(\\d+)`, 'm');
    const m = seedSrc.match(re);
    if (!m) throw new Error(`could not find ${varName} in seed src`);
    return parseInt(m[1], 10);
  }

  function extractMaxStaleMin(name) {
    const re = new RegExp(`^\\s*${name}:\\s*\\{[^}]*?maxStaleMin:\\s*(\\d+)`, 'ms');
    const m = healthSrc.match(re);
    if (!m) throw new Error(`could not find ${name}.maxStaleMin in health src`);
    return parseInt(m[1], 10);
  }

  function extractMetaKey(name) {
    const re = new RegExp(`${name}:\\s*\\{[^}]*?key:\\s*'([^']+)'`, 'ms');
    const m = healthSrc.match(re);
    if (!m) throw new Error(`could not find ${name}.key in health src`);
    return m[1];
  }

  it('every supply-chain-trade data TTL retains the 24h buffer through three missed 6h ticks', () => {
    for (const name of ['SHIPPING_TTL', 'TRADE_TTL', 'TARIFF_TTL']) {
      assert.equal(extractSeconds(name), 86400, `${name} must retain the 24h buffer`);
    }
  });

  it('tariffTrendsUs probes the fleet seed-meta key, not a single data key', () => {
    assert.equal(extractMetaKey('tariffTrendsUs'), 'seed-meta:trade:tariffs');
    assert.match(healthSrc, /tariffTrendsUs:\s*'seed-meta:trade:tariffs'/);
  });

  it('health budgets cover three missed 6h ticks plus 1h grace, inside the 24h data TTL', () => {
    for (const name of ['shippingRates', 'tradeFlows', 'tariffTrendsUs']) {
      assert.equal(extractMaxStaleMin(name), 1140);
    }
    const publisherBudget = seedSrc.match(/runSeed\('supply_chain', 'shipping'[\s\S]*?maxStaleMin:\s*(\d+)/);
    assert.ok(publisherBudget, 'shipping publisher must declare its freshness budget');
    assert.equal(Number(publisherBudget[1]), extractMaxStaleMin('shippingRates'));
  });

  it('maxStaleMin <= TARIFF_TTL_min (no silent green after data keys expire)', () => {
    const ttlMin = extractSeconds('TARIFF_TTL') / 60;
    const maxStale = extractMaxStaleMin('tariffTrendsUs');
    assert.ok(
      maxStale <= ttlMin,
      `meta-only maxStaleMin (${maxStale}) must be <= TARIFF_TTL_min (${ttlMin}); ` +
      `a budget past the data TTL stays green while every tariff key has expired.`,
    );
  });

  it('maxStaleMin >= 360 (the 6h cron) so a healthy fleet is not false-STALE', () => {
    const maxStale = extractMaxStaleMin('tariffTrendsUs');
    assert.ok(
      maxStale >= 360,
      `maxStaleMin (${maxStale}) must cover the 6h cron cadence`,
    );
  });
});

describe('parseBudgetLabEffectiveTariffHtml — pattern 1 (rate reaching … in period)', () => {
  it('parses tariff rate, observation period, and updated date', () => {
    const html = `
      <html><body>
        <div>Updated: March 2, 2026</div>
        <p>U.S. consumers face tariff changes, raising the effective tariff rate reaching 9.9% in December 2025.</p>
      </body></html>
    `;
    assert.deepEqual(parseBudgetLabEffectiveTariffHtml(html), {
      sourceName: 'Yale Budget Lab',
      sourceUrl: BUDGET_LAB_TARIFFS_URL,
      observationPeriod: 'December 2025',
      updatedAt: '2026-03-02',
      tariffRate: 9.9,
    });
  });

  it('rounds to 2 decimal places', () => {
    const html = '<p>effective tariff rate reaching 12.345% in January 2026</p>';
    assert.equal(parseBudgetLabEffectiveTariffHtml(html)?.tariffRate, 12.35);
  });
});

describe('parseBudgetLabEffectiveTariffHtml — pattern 2 (average effective … to X% … in period)', () => {
  it('parses rate and period via "average effective tariff rate … to X% … in" phrasing', () => {
    const html = `
      <html><body>
        <div>Updated: January 15, 2026</div>
        <p>Our estimates show the average effective U.S. tariff rate has risen to 18.5% in February 2026 from pre-tariff levels.</p>
      </body></html>
    `;
    const result = parseBudgetLabEffectiveTariffHtml(html);
    assert.ok(result, 'expected a non-null result for pattern 2');
    assert.equal(result.tariffRate, 18.5);
    assert.equal(result.observationPeriod, 'February 2026');
    assert.equal(result.updatedAt, '2026-01-15');
  });
});

describe('parseBudgetLabEffectiveTariffHtml — pattern 3 (rate without period)', () => {
  it('parses rate when observation period is absent, leaving observationPeriod empty', () => {
    const html = '<p>The average effective tariff rate has climbed to 22.1%.</p>';
    const result = parseBudgetLabEffectiveTariffHtml(html);
    assert.ok(result, 'expected a non-null result for pattern 3');
    assert.equal(result.tariffRate, 22.1);
    assert.equal(result.observationPeriod, '');
  });
});

describe('parseBudgetLabEffectiveTariffHtml — edge cases', () => {
  it('returns null when page contains no recognizable rate', () => {
    assert.equal(parseBudgetLabEffectiveTariffHtml('<html><body><p>No tariff data here.</p></body></html>'), null);
  });

  it('strips HTML tags before matching', () => {
    const html = '<p>effective tariff rate reaching <strong>7.5%</strong> in <em>March 2026</em></p>';
    const result = parseBudgetLabEffectiveTariffHtml(html);
    assert.ok(result);
    assert.equal(result.tariffRate, 7.5);
  });
});

describe('toIsoDate helper', () => {
  it('converts "March 2, 2026" to 2026-03-02', () => {
    assert.equal(toIsoDate('March 2, 2026'), '2026-03-02');
  });

  it('passes through an already-ISO date unchanged', () => {
    assert.equal(toIsoDate('2026-01-15'), '2026-01-15');
  });

  it('returns empty string for unparseable input', () => {
    assert.equal(toIsoDate('not a date'), '');
    assert.equal(toIsoDate(''), '');
  });

  it('returns empty string for a day the month does not have', () => {
    assert.equal(toIsoDate('February 29, 2024'), '2024-02-29');
    for (const value of ['2026-02-30', '2026-04-31T00:00:00Z', 'February 30, 2026', 'April 31, 2026']) {
      assert.equal(toIsoDate(value), '', value);
    }
  });
});
