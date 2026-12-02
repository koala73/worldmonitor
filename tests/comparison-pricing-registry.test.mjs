// Comparison and blog prices have to match one registry. World Monitor amounts
// have to match shared/product-facts.generated.json. A competitor amount has to
// be one that its registry entry cites, and every entry needs a source URL and
// a verifiedAt date.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  COMPARISON_HUB_MATRIX_ROWS,
  COMPARISON_PAGES,
} from '../scripts/build-comparison-pages.mjs';
import { COMPARE_HUB_NARRATIVE, COMPARISON_NARRATIVES } from '../scripts/comparison-page-narratives.mjs';
import { SHORTLIST_PAGE_SEEDS } from '../scripts/comparison-shortlist.mjs';
import {
  COMPETITOR_PRICING,
  STALE_PRICING_PATTERNS,
  WORLD_MONITOR_PRICING_SOURCE,
  matrixPricingViolations,
  prosePricingViolations,
} from '../scripts/comparison-pricing-registry.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function filesUnder(relativePath) {
  const absolute = join(repoRoot, relativePath);
  if (!statSync(absolute).isDirectory()) return [relativePath];
  return readdirSync(absolute)
    .filter((name) => name.endsWith('.md'))
    .map((name) => join(relativePath, name));
}

function collectStrings(value, out) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectStrings(item, out);
  }
}

function proseFields() {
  const fields = [];
  const addJoined = (label, value) => {
    const parts = [];
    collectStrings(value, parts);
    if (parts.length) fields.push([label, parts.join('\n')]);
  };
  const addValue = (label, value) => {
    if (typeof value === 'string') {
      fields.push([label, value]);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        if (Array.isArray(item) && item.length >= 4) {
          fields.push([`${label}[${index}]`, `${item[1]}\n${item[2]}`]);
          fields.push([`${label}[${index}]:title`, String(item[0])]);
          fields.push([`${label}[${index}]:other`, String(item[3])]);
        } else if (Array.isArray(item)) addJoined(`${label}[${index}]`, item);
        else addValue(`${label}[${index}]`, item);
      });
      return;
    }
    if (value && typeof value === 'object') {
      if (typeof value.name === 'string') {
        addJoined(`${label}:${value.name}`, value);
        return;
      }
      for (const [key, item] of Object.entries(value)) addValue(`${label}.${key}`, item);
    }
  };
  for (const row of COMPARISON_HUB_MATRIX_ROWS) addJoined(`hub:${row[0]}`, row);
  for (const page of COMPARISON_PAGES) {
    addValue(page.slug, {
      summary: page.summary,
      metaDescription: page.metaDescription,
      concessionIntro: page.concessionIntro,
      whyWeWin: page.whyWeWin,
      concessions: page.concessions,
      faqs: page.faqs,
    });
    for (const row of page.matrixRows) addJoined(`${page.slug}:${row[0]}`, row);
  }
  addValue('hub-narrative', COMPARE_HUB_NARRATIVE);
  for (const [slug, narrative] of Object.entries(COMPARISON_NARRATIVES)) addValue(slug, narrative);
  for (const seed of SHORTLIST_PAGE_SEEDS) {
    const { entries, ...rest } = seed;
    addValue(seed.slug, rest);
    for (const entry of entries) {
      addJoined(`${seed.slug}:${entry.name}`, {
        name: entry.name,
        bestFor: entry.bestFor,
        paragraphs: entry.paragraphs,
        bestSuitedFor: entry.bestSuitedFor,
        pros: entry.pros,
        cons: entry.cons,
        skipIf: entry.skipIf,
        price: entry.pricing.cell,
        freeTier: entry.pricing.freeTier,
      });
    }
  }
  for (const relativePath of [
    'blog-site/src/content/blog/free-vs-paid-real-time-intelligence-dashboards.md',
    'blog-site/src/content/blog/worldmonitor-vs-traditional-intelligence-tools.md',
    ...filesUnder('blog-site/src/content/guides/vs'),
    ...filesUnder('blog-site/src/content/guides/alternatives'),
    ...filesUnder('blog-site/src/content/guides/best'),
  ]) {
    const text = readFileSync(join(repoRoot, relativePath), 'utf8');
    text.split(/\n\s*\n/).forEach((paragraph, index) => fields.push([`${relativePath}#${index}`, paragraph]));
  }
  return fields;
}

describe('comparison pricing registry', () => {
  it('gives every competitor a source URL and a verified date', () => {
    assert.ok(COMPETITOR_PRICING.length >= 30, 'the registry should cover the comparison set');
    const ids = new Set();
    for (const item of COMPETITOR_PRICING) {
      assert.ok(!ids.has(item.id), `duplicate id ${item.id}`);
      ids.add(item.id);
      assert.match(item.sourceUrl, /^https:\/\//, item.id);
      assert.match(item.verifiedAt, /^\d{4}-\d{2}-\d{2}$/, item.id);
      assert.ok(item.names.length > 0, item.id);
    }
  });

  it('rejects an unreadable price spelling in a matrix cell', () => {
    const violations = matrixPricingViolations([['World Monitor', 'Pro USD 1.99/month']]);
    assert.ok(violations.length > 0);
    assert.deepEqual(matrixPricingViolations([['World Monitor', 'Pro $39.99/month']]), []);
  });

  it('keeps matrix price cells on the registry or the product catalog', () => {
    const rows = [
      ...COMPARISON_HUB_MATRIX_ROWS,
      ...COMPARISON_PAGES.flatMap((page) => page.matrixRows),
    ];
    assert.deepEqual(matrixPricingViolations(rows), []);
  });

  it('keeps comparison prose on the registry and the product catalog', () => {
    const violations = [];
    for (const [label, text] of proseFields()) {
      violations.push(...prosePricingViolations(label, text));
      for (const pattern of STALE_PRICING_PATTERNS) {
        pattern.re.lastIndex = 0;
        if (pattern.re.test(text)) violations.push(`${label}: ${pattern.label}`);
      }
    }
    assert.deepEqual(violations, []);
  });

  it('rejects a competitor price that disagrees with the registry', () => {
    const wrong = prosePricingViolations('fixture', 'OrreryX costs $1.99/month.');
    assert.ok(wrong.some((line) => line.includes('$1.99')));
    assert.deepEqual(
      prosePricingViolations('fixture', 'OrreryX Analyst is $14.99/month; $1.99/month buys The World Now Pro.'),
      [],
    );
    const reversed = prosePricingViolations('fixture', 'The World Now Pro costs $1.99/month; $1.99/month buys OrreryX Analyst.');
    assert.ok(reversed.some((line) => line.includes('OrreryX')));
    const borrowed = prosePricingViolations('fixture', 'Liveuamap PRO is $7/month; $7/month is the monthly price for OrreryX Analyst.');
    assert.ok(borrowed.some((line) => line.includes('OrreryX')));
    const otherVendor = prosePricingViolations('fixture', 'OrreryX Analyst is available. Its monthly price is £135,000. Recorded Future is another option.');
    assert.ok(otherVendor.some((line) => line.includes('£135,000')));
    assert.deepEqual(prosePricingViolations('fixture', 'OrreryX Analyst is $14.99/month.'), []);
    const catalogOnCompetitor = prosePricingViolations('fixture', 'OrreryX Analyst costs $39.99/month.');
    assert.ok(catalogOnCompetitor.some((line) => line.includes('$39.99')));
    const dataminr = prosePricingViolations('fixture', 'Dataminr Pro is $39.99/month.');
    assert.ok(dataminr.some((line) => line.includes('$39.99')));
    const sentinel = prosePricingViolations('fixture', 'Sentinel (Axonia) Pro costs $99.99/month.');
    assert.ok(sentinel.some((line) => line.includes('$99.99')));
    const swapped = prosePricingViolations('fixture', 'OrreryX costs $7/month, unlike Liveuamap API Pro at $150/month.');
    assert.ok(swapped.some((line) => line.includes('$7')));
    assert.deepEqual(prosePricingViolations('fixture', 'Liveuamap PRO is $7/month and API Pro is $150/month.'), []);
  });

  it('rejects a World Monitor price that disagrees with the catalog', () => {
    const wrong = prosePricingViolations('fixture', 'World Monitor Pro is $1.99/month.');
    assert.ok(wrong.some((line) => line.includes('$1.99')));
    assert.deepEqual(
      prosePricingViolations('fixture', 'World Monitor Pro is $39.99/month.'),
      [],
    );
    assert.equal(WORLD_MONITOR_PRICING_SOURCE, 'shared/product-facts.generated.json');
  });
});
