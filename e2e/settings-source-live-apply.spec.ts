import { expect, test, type Page } from '@playwright/test';
import { attachBrowserLossDiagnostics, pageBrowserLossEvents } from './browser-loss-diagnostics';
import { acceptTesterKeySession } from './helpers/accept-tester-key-session';
import { POST_FANOUT_QUIET_MS, settleAfterInitialFanout } from './helpers/initial-fanout-settle';
import {
  LOAD_ALL_DATA_END_MARK,
  LOAD_ALL_DATA_START_MARK,
  REPEAT_FAN_OUT_DRAIN_TIMEOUT_MS,
} from './helpers/load-all-data-fan-out';
import { evidenceScreenshot } from './evidence-screenshot';

/**
 * Settings → SOURCES must reach the live dashboard when the modal closes (#6380).
 *
 * `toggleSource` / `setSourcesEnabled` (src/app/event-handlers.ts) mutate
 * `ctx.disabledSources` and persist it, and DataLoader does read that set — but
 * only at fetch time. Nothing subscribed to the write, so the new source
 * selection first took effect at RefreshScheduler's `news` tick
 * (`REFRESH_INTERVALS.feeds`, 20 minutes) or on the next reload. To the user
 * that reads as "I changed a setting and nothing happened".
 *
 * The digest request is the observable: `loadNews()` calls `tryFetchDigest()`
 * every run, so one extra `list-feed-digest` after the modal closes means the
 * news load re-ran, and zero means it did not.
 *
 * The second assertion is the other half, and the reason this was not folded
 * into #6379: news request volume is budgeted (#5376,
 * e2e/dashboard-news-request-budget.spec.ts). A refetch per click while the user
 * works through the source grid would trade a 20-minute delay for a request
 * storm. Several toggles in one settings session must still cost exactly one
 * news load.
 */

const DIGEST_GLOB = '**/api/news/v1/list-feed-digest*';

/** How many sources to toggle in the storm test. */
const TOGGLE_COUNT = 3;

type DigestLog = { urls: string[] };

type FanOutCounts = { start: number; end: number };
type FanOutCountsWindow = Window & { __wmFanOutCounts?: FanOutCounts };

/**
 * Count every loadAllData() fan-out the page starts and drains.
 *
 * data-loader marks each pass with `wm:data:load-all-start` / `-end`, but only
 * while the LCP debug recorder is on, and that recorder keeps just the last
 * 120 marks, so counting names in it can go backwards in a long session. This
 * counts the marks as they are made instead, so the numbers only ever grow.
 */
async function installFanOutCounter(page: Page): Promise<void> {
  await page.addInitScript(({ startMark, endMark }) => {
    localStorage.setItem('wm_lcp_debug', '1');
    const counts: FanOutCounts = { start: 0, end: 0 };
    (window as FanOutCountsWindow).__wmFanOutCounts = counts;
    const mark = performance.mark.bind(performance);
    performance.mark = ((name: string, options?: PerformanceMarkOptions) => {
      if (name === startMark) counts.start += 1;
      else if (name === endMark) counts.end += 1;
      return mark(name, options);
    }) as typeof performance.mark;
  }, { startMark: LOAD_ALL_DATA_START_MARK, endMark: LOAD_ALL_DATA_END_MARK });
}

function readFanOutCounts(page: Page): Promise<FanOutCounts> {
  return page.evaluate(() => ({ ...(window as FanOutCountsWindow).__wmFanOutCounts! }));
}

/**
 * Close Settings and return how many fan-outs the close itself started.
 *
 * The close button runs close() -> teardownSettings() ->
 * notifySourceSelectionChanged() -> onSourcesChanged -> loadAllData(), and
 * loadAllData() makes its start mark before its first await. So any fan-out
 * the close causes has started by the time click() returns. Counting before and
 * after inside one evaluate means nothing else can run in between, and no
 * waiting window is needed to see whether the close asked for a load.
 */
function closeSettingsCountingFanOuts(page: Page): Promise<number> {
  return page.evaluate(() => {
    const counts = (window as FanOutCountsWindow).__wmFanOutCounts!;
    const before = counts.start;
    document.querySelector<HTMLElement>('.unified-settings-close')!.click();
    return counts.start - before;
  });
}

/**
 * Serve a healthy two-category digest and count every request for it.
 *
 * Item-bearing buckets are unnecessary — this spec measures request accounting,
 * not rendering — but the digest must carry at least one category: `tryFetchDigest`
 * treats a 200 with zero categories as an outage (#5877), which would leave the
 * load unlanded and `loadedNewsSignature` null, and a null signature re-arms the
 * news gate on every trigger. The "exactly one extra request" assertion would
 * then be measuring a broken gate rather than this fix.
 */
async function installDigestAccounting(page: Page): Promise<DigestLog> {
  const log: DigestLog = { urls: [] };

  // Catch-all first: later-registered routes win in Playwright, so the digest
  // handler below still sees its own traffic.
  const localOrigin = new URL(test.info().project.use.baseURL as string).origin;
  await page.route((url) => /^https?:$/.test(url.protocol) && url.origin !== localOrigin, (route) => {
    return route.abort('blockedbyclient');
  });

  await page.route(DIGEST_GLOB, async (route) => {
    log.urls.push(route.request().url());
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        categories: {
          politics: { items: [] },
          intel: { items: [] },
        },
        feedStatuses: {},
        generatedAt: new Date(0).toISOString(),
      }),
    });
  });

  return log;
}

/** Seed a Full Pro profile once, so reload checks retain the source choices made by the test. */
async function seedProFullVariant(page: Page, returningProfile = false, locale = 'en'): Promise<void> {
  await page.addInitScript(({ returning, language }) => {
    // Seed once per tab: addInitScript re-runs on every navigation, and a
    // re-seed would wipe the source preferences this spec sets from the UI.
    if (sessionStorage.getItem('__settings_source_live_apply_seeded__')) return;
    localStorage.clear();
    sessionStorage.clear();
    sessionStorage.setItem('__settings_source_live_apply_seeded__', '1');
    localStorage.setItem('worldmonitor-variant', 'full');
    localStorage.setItem('wm-locale-explicit', language);
    // Pro so boot leaves the source selection alone. A free profile runs
    // reconcileSourceLimitForTier (App.ts), which auto-disables sources down to
    // FREE_MAX_SOURCES (80) — the full variant ships well over that — and
    // persists the result to `disabledFeeds`. That is a source-set mutation this
    // spec did not make, arriving on the same clock as the one it measures.
    localStorage.setItem('wm-pro-key', 'e2e-source-live-apply');
    // Overlays that would otherwise steal the click target.
    localStorage.setItem('wm-layer-warning-dismissed', 'true');
    localStorage.setItem('wm-pro-banner-launched-dismissed', String(Date.now()));
    localStorage.setItem('worldmonitor-mission-preset-dismissed-v1', '1');
    if (returning) {
      localStorage.setItem('worldmonitor-sources-reduction-v3', 'done');
      localStorage.setItem('worldmonitor-disabled-feeds', '["user-choice"]');
    }
  }, { returning: returningProfile, language: locale });
  await acceptTesterKeySession(page);
}

/** Boot with a healthy digest and the Settings handlers attached. */
async function bootSourceSettings(page: Page): Promise<DigestLog> {
  const log = await installDigestAccounting(page);

  // Capture terminal signals during boot; normal teardown must remain silent.
  const lossWatch = attachBrowserLossDiagnostics(
    pageBrowserLossEvents(page),
    'settings-source-live-apply bootSourceSettings',
  );
  try {
    const firstDigest = page.waitForRequest(DIGEST_GLOB);
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => document.documentElement.dataset.wmEventHandlersReady === 'true',
    );
    await firstDigest;
  } finally {
    lossWatch.dispose();
  }

  return log;
}

/** A quiet baseline lets the request-budget test attribute later loads to the modal. */
async function bootUntilNewsSettles(page: Page): Promise<DigestLog> {
  const log = await bootSourceSettings(page);
  await settleAfterInitialFanout(page);
  expect(
    log.urls.length,
    `the news gate must be quiet before Settings is opened, or an extra digest afterwards ` +
      `proves nothing (requests so far: ${log.urls.length})`,
  ).toBe(1);

  return log;
}

/** Open Settings and switch to the SOURCES tab. */
async function openSourcesTab(page: Page): Promise<void> {
  const settingsBtn = page.locator('#unifiedSettingsBtn');
  await expect(settingsBtn).toBeVisible({ timeout: 60_000 });
  await settingsBtn.click();
  await page.locator('[data-settings-nav="sources"]').click();
  await expect(page.locator('#usSourceToggles .source-toggle-item').first()).toBeVisible({
    timeout: 15_000,
  });
}

/**
 * Disable the first `count` currently-enabled sources, one click each.
 *
 * Names are read up front and each click re-selects by `data-source`, because
 * every toggle re-renders the whole grid — an index-based locator would go
 * stale between clicks.
 */
async function disableFirstSources(page: Page, count: number): Promise<string[]> {
  const names = await page
    .locator('#usSourceToggles .source-toggle-item.active')
    .evaluateAll((items, wanted) => items
      .slice(0, wanted as number)
      .map((item) => (item as HTMLElement).dataset.source ?? ''), count);

  expect(
    names.filter(Boolean).length,
    `the sources grid must offer at least ${count} enabled sources to turn off`,
  ).toBe(count);

  for (const name of names) {
    const toggle = page.locator(`#usSourceToggles .source-toggle-item[data-source="${name}"]`);
    await expect(toggle).toHaveClass(/\bactive\b/);
    await toggle.click();
    await expect(toggle).not.toHaveClass(/\bactive\b/);
  }

  return names;
}

test.describe('settings source live apply (#6380)', () => {
  test('cloud source choices apply over pending migrations and session toggles', async ({ page }, testInfo) => {
    await seedProFullVariant(page, true);
    await page.addInitScript(() => {
      localStorage.setItem('worldmonitor-disabled-feeds', '["BBC World"]');
      for (const key of [
        'worldmonitor-frontline-europe-enable-v1', 'worldmonitor-strategic-defaults-enable-v1',
        'worldmonitor-regional-feed-rollout-reconcile-v1', 'worldmonitor-canada-arctic-optin-v1',
        'worldmonitor-canada-depth-optin-v1', 'worldmonitor-crisis-desk-optin-v1',
        'worldmonitor-curated-regional-optin-v1', 'worldmonitor-german-rss-sources-v1',
      ]) localStorage.setItem(key, 'done');
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key: string, value: string) {
        if (this === localStorage && !sessionStorage.getItem('__source_writes_allowed__') && (
          key === 'worldmonitor-disabled-feeds' || key === 'worldmonitor-free-tier-source-ownership'
          || key === 'worldmonitor-country-coverage-optin-v1' || key === 'worldmonitor-brazil-optin-v1'
        )) throw new DOMException('Test preference quota', 'QuotaExceededError');
        original.call(this, key, value);
      };
    });
    await bootSourceSettings(page);
    await openSourcesTab(page);
    const source = (name: string) => page.locator(`#usSourceToggles .source-toggle-item[data-source="${name}"]`);
    const showSource = async (name: string) => {
      await page.locator('.sources-search input').fill(name);
      await expect(source(name)).toBeVisible();
      return source(name);
    };
    await expect(await showSource('BBC World')).not.toHaveClass(/\bactive\b/);
    await evidenceScreenshot(page, { path: testInfo.outputPath('pending-before-cloud.png') });
    await expect(await showSource('Guardian Brazil')).not.toHaveClass(/\bactive\b/);
    await source('Guardian Brazil').click();
    await expect(source('Guardian Brazil')).toHaveClass(/\bactive\b/);
    await showSource('BBC World');

    // Emulate the existing cloud-applied boundary: a new snapshot landed, but
    // subsequent preference and migration-marker writes still fail.
    await source('BBC World').focus();
    await page.evaluate(() => {
      sessionStorage.setItem('__source_writes_allowed__', '1');
      localStorage.setItem('worldmonitor-disabled-feeds', '["CNN World", "Guardian Brazil"]');
      sessionStorage.removeItem('__source_writes_allowed__');
      window.dispatchEvent(new CustomEvent('wm:cloud-prefs-applied', {
        detail: { keys: ['worldmonitor-disabled-feeds'], syncVersion: 10 },
      }));
    });
    await expect(source('BBC World')).toHaveClass(/\bactive\b/);
    await expect(source('BBC World')).toBeFocused();
    await evidenceScreenshot(page, { path: testInfo.outputPath('pending-after-cloud.png') });
    await expect(await showSource('CNN World')).not.toHaveClass(/\bactive\b/);
    await expect(await showSource('Guardian Brazil')).toHaveClass(/\bactive\b/);
    await expect(await showSource('Brazil Reports')).not.toHaveClass(/\bactive\b/);
    expect(await page.evaluate(() => localStorage.getItem('worldmonitor-country-coverage-optin-v1'))).toBeNull();

    await page.evaluate(() => sessionStorage.setItem('__source_writes_allowed__', '1'));
    await source('Brazil Reports').click();
    await expect(source('Brazil Reports')).toHaveClass(/\bactive\b/);
    const saved = await page.evaluate(() => ({
      disabled: JSON.parse(localStorage.getItem('worldmonitor-disabled-feeds') ?? '[]') as string[],
      country: localStorage.getItem('worldmonitor-country-coverage-optin-v1'),
      brazil: localStorage.getItem('worldmonitor-brazil-optin-v1'),
    }));
    expect(saved.disabled).toContain('CNN World');
    expect(saved.disabled).not.toContain('BBC World');
    expect(saved.disabled).not.toContain('Guardian Brazil');
    expect(saved.disabled).not.toContain('Brazil Reports');
    expect(saved.country).toBe('done');
    expect(saved.brazil).toBe('done');
    await evidenceScreenshot(page, { path: testInfo.outputPath('storage-recovered.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(source('Brazil Reports')).toBeVisible();
    await evidenceScreenshot(page, { path: testInfo.outputPath('storage-recovered-mobile.png') });
  });

  for (const preference of ['missing', 'empty', 'write-failure'] as const) {
    test(`German RSS startup handles ${preference} preferences without losing opt-in rules`, async ({ page }) => {
      await seedProFullVariant(page, true);
      await page.addInitScript((mode) => {
        if (!sessionStorage.getItem('__german_rss_missing_seeded__')) {
          localStorage.removeItem('worldmonitor-disabled-feeds');
          if (mode === 'empty') localStorage.setItem('worldmonitor-disabled-feeds', '[]');
          for (const key of [
            'worldmonitor-frontline-europe-enable-v1',
            'worldmonitor-strategic-defaults-enable-v1',
            'worldmonitor-regional-feed-rollout-reconcile-v1',
            'worldmonitor-canada-arctic-optin-v1',
            'worldmonitor-canada-depth-optin-v1',
            'worldmonitor-crisis-desk-optin-v1',
            'worldmonitor-curated-regional-optin-v1',
          ]) localStorage.setItem(key, 'done');
          sessionStorage.setItem('__german_rss_missing_seeded__', '1');
        }
        if (mode === 'write-failure' && !sessionStorage.getItem('__german_rss_allow_writes__')) {
          const original = Storage.prototype.setItem;
          Storage.prototype.setItem = function (key: string, value: string) {
            if (this === localStorage && key === 'worldmonitor-disabled-feeds') {
              throw new DOMException('Test preference quota', 'QuotaExceededError');
            }
            original.call(this, key, value);
          };
        }
      }, preference);
      await bootSourceSettings(page);
      if (preference === 'write-failure') {
        expect(await page.evaluate(() => localStorage.getItem('worldmonitor-german-rss-sources-v1'))).toBeNull();
        await page.evaluate(() => sessionStorage.setItem('__german_rss_allow_writes__', '1'));
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForFunction(() => document.documentElement.dataset.wmEventHandlersReady === 'true');
      }
      expect(await page.evaluate(() => localStorage.getItem('worldmonitor-german-rss-sources-v1'))).toBe('done');
      const disabled = await page.evaluate(() => JSON.parse(localStorage.getItem('worldmonitor-disabled-feeds') ?? 'null') as string[] | null);
      expect(disabled).not.toBeNull();
      if (preference === 'empty') expect(disabled).toEqual([]);
      else for (const name of ['Deutschlandfunk', 'ZDFheute']) expect(disabled).toContain(name);
      await openSourcesTab(page);
      for (const name of ['Deutschlandfunk', 'ZDFheute']) {
        await page.locator('.sources-search input').fill(name);
        const toggle = page.locator(`#usSourceToggles .source-toggle-item[data-source="${name}"]`);
        if (preference === 'empty') await expect(toggle).toHaveClass(/\bactive\b/);
        else await expect(toggle).not.toHaveClass(/\bactive\b/);
      }
    });
  }
  // The en run also carries the curated-regional checks (formerly their own
  // test, "new curated regional sources stay opt-in for a returning Pro profile
  // and retain a later choice"): both seeded the same returning Pro en profile
  // and both proved a choice survives one reload, so they share the boot and
  // the reload instead of paying for two of each.
  const CURATED_REGIONAL_TITLE =
    'new curated regional sources stay opt-in for a returning Pro profile and retain a later choice';
  for (const locale of ['en', 'de']) {
    test(`German RSS sources default correctly in ${locale} and retain explicit choices`, async ({ page }, testInfo) => {
      const withRegional = locale === 'en';
      await seedProFullVariant(page, true, locale);
      await bootSourceSettings(page);
      await openSourcesTab(page);
      const pacific = page.locator('#usSourceToggles .source-toggle-item[data-source="Guardian Pacific"]');
      if (withRegional) {
        await test.step(`${CURATED_REGIONAL_TITLE}: defaults and choice`, async () => {
          for (const name of ['Guardian Africa', 'France 24 Africa', 'Guardian Caribbean', 'Guardian Pacific', 'France 24 Asia Pacific']) {
            await expect(page.locator(`#usSourceToggles .source-toggle-item[data-source="${name}"]`)).not.toHaveClass(/\bactive\b/);
          }
          await pacific.click();
          await expect(pacific).toHaveClass(/\bactive\b/);
        });
      }
      const source = page.locator('#usSourceToggles .source-toggle-item[data-source="Deutschlandfunk"]');
      const zdf = page.locator('#usSourceToggles .source-toggle-item[data-source="ZDFheute"]');
      const initiallyEnabled = locale === 'de';
      const capture = async (name: string) => {
        const path = testInfo.outputPath(`${locale}-${name}.png`);
        await evidenceScreenshot(page, { path }, { testInfo, name: `${locale} ${name}` });
      };
      await test.step(`German RSS sources default correctly in ${locale}: defaults and choice`, async () => {
        await page.locator('.sources-search input').fill('Deutschlandfunk');
        if (initiallyEnabled) await expect(source).toHaveClass(/\bactive\b/);
        else await expect(source).not.toHaveClass(/\bactive\b/);
        await capture('desktop-default');
        await source.click();
        await page.locator('.sources-search input').fill('ZDFheute');
        if (initiallyEnabled) await expect(zdf).toHaveClass(/\bactive\b/);
        else await expect(zdf).not.toHaveClass(/\bactive\b/);
        await zdf.click();
      });
      await page.locator('.unified-settings-close').click();
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => document.documentElement.dataset.wmEventHandlersReady === 'true');
      await openSourcesTab(page);
      if (withRegional) {
        await test.step(`${CURATED_REGIONAL_TITLE}: retained after reload`, async () => {
          await expect(pacific).toHaveClass(/\bactive\b/);
          const disabled = await page.evaluate(() => JSON.parse(localStorage.getItem('worldmonitor-disabled-feeds') ?? '[]') as string[]);
          expect(disabled).toContain('user-choice');
          expect(disabled).not.toContain('Guardian Pacific');
          expect(disabled).toContain('France 24 Asia Pacific');
          await page.locator('.sources-search input').fill('Guardian');
          const screenshotPath = testInfo.outputPath('regional-source-choice.png');
          await evidenceScreenshot(page, { path: screenshotPath }, { testInfo, name: 'Regional source choice after reload' });
        });
      }
      await test.step(`German RSS sources in ${locale} retain explicit choices after reload`, async () => {
        for (const name of ['Deutschlandfunk', 'ZDFheute']) {
          await page.locator('.sources-search input').fill(name);
          const item = page.locator(`#usSourceToggles .source-toggle-item[data-source="${name}"]`);
          if (initiallyEnabled) await expect(item).not.toHaveClass(/\bactive\b/);
          else await expect(item).toHaveClass(/\bactive\b/);
        }
        const disabled = await page.evaluate(() => JSON.parse(localStorage.getItem('worldmonitor-disabled-feeds') ?? '[]') as string[]);
        expect(disabled).toContain('user-choice');
        for (const name of ['Deutschlandfunk', 'ZDFheute']) expect(disabled.includes(name)).toBe(initiallyEnabled);
        await capture('desktop-saved-choice');
        await page.setViewportSize({ width: 390, height: 844 });
        await expect(zdf).toBeVisible();
        await capture('mobile-saved-choice');
      });
    });
  }

  test('closing Settings reloads news once only when sources changed', async ({ page }) => {
    await seedProFullVariant(page);
    await installFanOutCounter(page);
    const log = await bootUntilNewsSettles(page);
    // #6724: snapshot the count AFTER the boot check passes, so a late boot
    // digest is never charged to the toggle assertion below.
    const baseline = log.urls.length;
    // The zero-fan-out assertion below means nothing if the counter never
    // moves, so prove it saw the boot fan-out first.
    const bootFanOuts = await readFanOutCounts(page);
    expect(bootFanOuts.start, 'the fan-out counter must have seen the boot loadAllData()').toBeGreaterThan(0);

    await openSourcesTab(page);
    // A delayed load from this close would still be caught: it adds a digest
    // that the exactly-one assertion at the end of this test counts.
    expect(
      await closeSettingsCountingFanOuts(page),
      'an unchanged source selection has the same news work-list, so closing Settings must not start a load',
    ).toBe(0);
    expect(
      log.urls.length - baseline,
      `an unchanged source selection has the same news work-list, so closing Settings must ` +
        `not spend a digest request (requests since baseline: ${log.urls.length - baseline})`,
    ).toBe(0);

    await openSourcesTab(page);
    const disabled = await disableFirstSources(page, TOGGLE_COUNT);

    // Clicking inside the modal must not refetch — the overlay covers the
    // dashboard, so a per-click load is pure request spend the user cannot see.
    // #6724: a late boot digest that lands after the boot settle window but
    // before this assertion was charged to the toggle. Snapshot the count
    // after the boot check passes, then assert the delta across the modal
    // interaction — a straggler that predates the modal cannot inflate it.
    expect(
      log.urls.length - baseline,
      `toggling ${TOGGLE_COUNT} sources inside the open modal must not issue a news load ` +
        `(requests since boot settle: ${log.urls.length - baseline}, baseline: ${baseline})`,
    ).toBe(0);

    const secondDigest = page.waitForRequest(DIGEST_GLOB, { timeout: 30_000 });
    expect(
      await closeSettingsCountingFanOuts(page),
      `closing Settings after disabling ${TOGGLE_COUNT} sources must start exactly one load`,
    ).toBe(1);

    // No reload between the close click and this request.
    await secondDigest;

    // ...and exactly one, not one per toggle. Let every fan-out started so far
    // drain (a rerun queued inside the drain loop finishes before its end mark),
    // then give a later trigger the same quiet window the boot check used, so a
    // delayed storm cannot slip past after the first arrival.
    // #6724: same baseline-delta pattern as the toggle assertion above.
    await page.waitForFunction(() => {
      const counts = (window as FanOutCountsWindow).__wmFanOutCounts!;
      return counts.end >= counts.start;
    }, undefined, { timeout: REPEAT_FAN_OUT_DRAIN_TIMEOUT_MS });
    await page.waitForTimeout(POST_FANOUT_QUIET_MS);
    expect(
      log.urls.length - baseline,
      `disabling ${disabled.length} sources (${disabled.join(', ')}) must cost exactly one ` +
        `extra news load, not one per click (requests since baseline: ${log.urls.length - baseline})`,
    ).toBe(1);
  });
});
