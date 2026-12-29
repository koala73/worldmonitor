import assert from 'node:assert/strict';
import { readFile, stat, readdir } from 'node:fs/promises';
import { describe, it } from 'node:test';

/**
 * Critical-path budget guard for the /pro build (#5396).
 *
 * public/pro is a BUILT artifact since #6898 (the deploy runs `npm run
 * build:pro`), so these checks only run locally after that command: any PR that
 * rebuilds the pro app
 * (a #5374-class change) can silently regress the page's critical path — grow
 * the modulepreloaded chunks, promote the 3MB Clerk bundle to eager, or add
 * render-blocking assets — and the only tripwire would be the weekly DebugBear
 * email, days later and averaged. These checks run at PR time against the
 * artifacts themselves, so the regression is named in CI, not in a report.
 *
 * The checks are pure functions over (html, sizeOf) so the same code that
 * guards the real artifacts is proven to have teeth against bad fixtures
 * below — a guard that cannot fail is not a guard.
 */

import { guardProBuiltOutput, shouldSkipProBuiltOutput } from './_lib/pro-built-output.mjs';

const PRO_DIR = new URL('../public/pro/', import.meta.url);

/** Render-blocking + pre-FCP fetch budget for /pro (entry, modulepreloads,
 *  stylesheets). Current path is ~625 KB (87 entry + 406 preload + 87 sentry
 *  + 45 css); 700 KB leaves growth headroom while catching a chunk-scale
 *  regression. Raising this number is a deliberate perf decision — cite the
 *  lab FCP/LCP impact in the PR that does it (#5396 baselines). */
const CRITICAL_PATH_BUDGET_BYTES = 700 * 1024;

/** Whole-assets cap: catches a Clerk-scale dependency landing back in the
 *  bundle even off the critical path. Current total is ~2.7 MB after moving
 *  Clerk to the Frontend API UMD loader (matching the dashboard). */
const TOTAL_ASSETS_BUDGET_BYTES = 3.5 * 1024 * 1024;

interface CriticalRefs {
  entry: string;
  refs: string[];
}

/** Pure: extract local pre-FCP asset refs (entry script, modulepreloads,
 *  preloads, stylesheets) from the page HTML. External hosts (analytics) and
 *  async/defer scripts are not part of the critical path. */
function parseCriticalRefs(html: string): CriticalRefs {
  const refs = new Set<string>();
  let entry = '';
  for (const tag of html.match(/<(?:script|link)\b[^>]*>/g) ?? []) {
    const srcMatch = tag.match(/\b(?:src|href)="(\/pro\/assets\/[^"]+)"/);
    if (!srcMatch) continue;
    const path = srcMatch[1]!;
    if (/^<script/.test(tag)) {
      if (/\basync\b|\bdefer\b/.test(tag)) continue;
      if (!entry) entry = path;
      refs.add(path);
    } else if (/rel="(?:stylesheet|modulepreload)"/.test(tag)) {
      refs.add(path);
    } else if (/rel="preload"/.test(tag) && /as="(?:style|script|font)"/.test(tag)) {
      refs.add(path);
    }
  }
  return { entry, refs: [...refs] };
}

/** Pure: throws when a Clerk chunk is referenced from the page HTML — the
 *  3MB bundle must never be script-src'd, preloaded, or modulepreloaded. */
function assertClerkNotOnCriticalPath(refs: string[]): void {
  const clerkRef = refs.find((r) => /\/clerk-[^/]*\.js$/.test(r));
  assert.equal(
    clerkRef,
    undefined,
    `Clerk chunk is on the /pro critical path (${clerkRef}): the ~3MB bundle must stay a lazy dynamic import — `
      + 'eager-loading it regressed the lab mobile score to 63 (#5396)',
  );
}

/** Pure: throws when Clerk is bundled instead of loaded from the Frontend API
 *  UMD scripts (`clerk.browser.js` + `ui.browser.js`). */
function assertClerkStaysUmd(entrySource: string, assetNames: string[]): void {
  assert.doesNotMatch(
    entrySource,
    /(?:from\s*"\.\/clerk-|import\s*"\.\/clerk-|import\("\.\/clerk-[^"]+"\))/,
    'entry chunk imports a bundled Clerk chunk — Clerk must load at runtime from the Frontend API UMD scripts (#5396)',
  );
  const bundledClerk = assetNames.find((name) => /^clerk-[^/]*\.js$/.test(name));
  assert.equal(
    bundledClerk,
    undefined,
    `public/pro/assets contains a bundled Clerk chunk (${bundledClerk}) — Clerk must load from the Frontend API UMD scripts instead of shipping ~3MB in public/pro/assets/`,
  );
  assert.match(
    entrySource,
    /\/@clerk\/clerk-js@[^"`'\s]+\/dist\/clerk\.browser\.js/,
    'entry chunk no longer references the Clerk Frontend API UMD script — re-anchor this guard on the new auth load path (#5396)',
  );
  assert.match(
    entrySource,
    /\/@clerk\/ui@[^"`'\s]+\/dist\/ui\.browser\.js/,
    'entry chunk no longer references the @clerk/ui Frontend API UMD script — re-anchor this guard on the new auth load path (#5396)',
  );
}

/** Pure: throws when the summed critical-path bytes exceed the budget. */
function assertCriticalPathBudget(refs: string[], sizeOf: (ref: string) => number): void {
  const total = refs.reduce((sum, r) => sum + sizeOf(r), 0);
  assert.ok(
    total <= CRITICAL_PATH_BUDGET_BYTES,
    `/pro critical path is ${Math.round(total / 1024)} KB (budget ${Math.round(CRITICAL_PATH_BUDGET_BYTES / 1024)} KB): `
      + `${refs.map((r) => `${r.split('/').pop()}=${Math.round(sizeOf(r) / 1024)}KB`).join(', ')} — `
      + 'raising the budget is a deliberate perf decision; cite lab FCP/LCP impact (#5396)',
  );
}

describe('pro critical path budget (#5396)', () => {
  // Real-artifact leg. public/pro/ is built, not committed (#6898), so it skips
  // in a checkout that has not run `npm run build:pro` and FAILS when
  // WM_EXPECT_BUILT_OUTPUT=1 says CI built it. The teeth tests below are pure
  // fixtures and must keep running either way — that is what proves the
  // checkers above can fail at all.
  describe('real /pro artifacts', { skip: shouldSkipProBuiltOutput() }, () => {
    guardProBuiltOutput();

    it('keeps the real /pro page inside the critical-path budget', async () => {
      const html = await readFile(new URL('index.html', PRO_DIR), 'utf8');
      const { entry, refs } = parseCriticalRefs(html);
      assert.ok(entry, 'no entry <script> found in public/pro/index.html — parser or page structure changed');
      assert.ok(refs.length >= 2, `expected entry + preloads/styles on the critical path, found ${refs.length} refs`);

      const sizes = new Map<string, number>();
      for (const ref of refs) {
        const s = await stat(new URL(ref.replace('/pro/', './'), PRO_DIR));
        sizes.set(ref, s.size);
      }
      assertCriticalPathBudget(refs, (r) => sizes.get(r) ?? 0);
      assertClerkNotOnCriticalPath(refs);
    });

    it('loads Clerk from the Frontend API UMD scripts instead of bundling it', async () => {
      const html = await readFile(new URL('index.html', PRO_DIR), 'utf8');
      const { entry } = parseCriticalRefs(html);
      const entrySource = await readFile(new URL(entry.replace('/pro/', './'), PRO_DIR), 'utf8');
      const assetNames = await readdir(new URL('assets/', PRO_DIR));
      assertClerkStaysUmd(entrySource, assetNames);
    });

    it('keeps total /pro assets weight under the cap', async () => {
      const assetsDir = new URL('assets/', PRO_DIR);
      let total = 0;
      for (const name of await readdir(assetsDir)) {
        total += (await stat(new URL(name, assetsDir))).size;
      }
      assert.ok(
        total <= TOTAL_ASSETS_BUDGET_BYTES,
        `public/pro/assets is ${Math.round(total / 1024 / 1024 * 10) / 10} MB (cap ${TOTAL_ASSETS_BUDGET_BYTES / 1024 / 1024} MB) — `
          + 'a new heavyweight dependency landed in the pro bundle (#5396)',
      );
    });
  });

  // Teeth: the same checkers must FAIL on the regressions they claim to catch.
  it('fails when Clerk is modulepreloaded (teeth)', () => {
    const html = '<script type="module" src="/pro/assets/index-abc.js"></script>'
      + '<link rel="modulepreload" href="/pro/assets/clerk-abc.js">';
    const { refs } = parseCriticalRefs(html);
    assert.throws(() => assertClerkNotOnCriticalPath(refs), /critical path/);
  });

  it('fails when Clerk is bundled or loses the Frontend API UMD loader (teeth)', () => {
    const validUmd = 'const a=`${base}/@clerk/clerk-js@6.13.0/dist/clerk.browser.js`;const b=`${base}/@clerk/ui@1.42.4/dist/ui.browser.js`;';
    assert.throws(() => assertClerkStaysUmd('import{Clerk}from"./clerk-abc.js";', []), /bundled Clerk chunk/);
    assert.throws(() => assertClerkStaysUmd('await import("./clerk-abc.js");', []), /bundled Clerk chunk/);
    assert.throws(() => assertClerkStaysUmd(validUmd, ['clerk-abc.js']), /bundled Clerk chunk/);
    assert.throws(() => assertClerkStaysUmd('const x = 1; // no clerk anywhere', []), /Clerk Frontend API UMD script/);
    assertClerkStaysUmd(validUmd, ['index-abc.js', 'sentry-def.js']);
  });

  it('fails when the critical path exceeds the budget (teeth)', () => {
    const refs = ['/pro/assets/index-a.js', '/pro/assets/big-b.js'];
    assert.throws(
      () => assertCriticalPathBudget(refs, () => CRITICAL_PATH_BUDGET_BYTES),
      /budget/,
    );
  });
});
