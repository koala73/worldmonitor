import { expect, test, type Page } from '@playwright/test';
import { evidenceScreenshot } from './evidence-screenshot';

const PRESET_KEY = 'worldmonitor-mission-preset-v1';
const DISMISSED_KEY = 'worldmonitor-mission-preset-dismissed-v1';
const STORAGE_READ_TIMEOUT_MS = 1_500;
const STORAGE_READ_TIMEOUT = '__wm_storage_read_timeout__';
const ACTIVE_VARIANT = process.env.VITE_VARIANT || 'full';
// Signed-out/free visitors do not see focus-locked protective-travel on full (#11542);
// finance adds nq-day-trader (9), all other variants offer 8.
const MISSION_CARD_COUNT = ACTIVE_VARIANT === 'finance' ? 9 : 8;
const DEFAULT_TRADE_ROUTES = ACTIVE_VARIANT === 'finance' || ACTIVE_VARIANT === 'energy' || ACTIVE_VARIANT === 'commodity';
const DEFAULT_FIRST_PANEL = ACTIVE_VARIANT === 'full' ? 'politics' : 'live-news';

async function installLocalOnlyNetwork(page: Page): Promise<void> {
  await page.route(/^https?:\/\/(?!(127\.0\.0\.1:4173|localhost:4173)(?:\/|$)).*/i, (route) => {
    return route.abort('blockedbyclient');
  });
}

async function readLocalStorage(page: Page, key: string): Promise<string | null> {
  const origin = new URL(page.url()).origin;
  const read = async (): Promise<string | null> => {
    const session = await page.context().newCDPSession(page);
    try {
      await session.send('DOMStorage.enable');
      const result = await session.send('DOMStorage.getDOMStorageItems', {
        storageId: { securityOrigin: origin, isLocalStorage: true },
      });
      const entries = result.entries as Array<[string, string]>;
      return entries.find(([name]) => name === key)?.[1] ?? null;
    } finally {
      await session.detach().catch(() => {});
    }
  };

  return await Promise.race([
    read(),
    new Promise<string>((resolve) => setTimeout(() => resolve(STORAGE_READ_TIMEOUT), STORAGE_READ_TIMEOUT_MS)),
  ]);
}

async function readJsonLocalStorage<T>(page: Page, key: string): Promise<T | null> {
  const value = await readLocalStorage(page, key);
  if (value === STORAGE_READ_TIMEOUT) return null;
  return value ? JSON.parse(value) as T : null;
}

async function seedFreshVariant(page: Page): Promise<void> {
  const variant = process.env.VITE_VARIANT || 'full';
  await page.addInitScript((selectedVariant) => {
    if (sessionStorage.getItem('__mission_presets_e2e_init__')) return;
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem('worldmonitor-variant', selectedVariant);
    sessionStorage.setItem('__mission_presets_e2e_init__', '1');
  }, variant);
}

async function openMissionPopover(page: Page): Promise<void> {
  const popover = page.locator('.mission-preset-popover');
  if (!(await popover.isVisible().catch(() => false))) {
    await page.locator('#missionPresetBtn').click({ force: true });
  }
  await expect(popover).toBeVisible({ timeout: 1_500 }).catch(async () => {
    await page.locator('#missionPresetBtn').click({ force: true });
  });
  await expect(popover).toBeVisible();
}

type IdleHoldWindow = typeof window & { __wmFlushIdle?: () => number };

/**
 * Queue every `requestIdleCallback` for the life of the page. Nothing runs until
 * `releaseIdleCallbacks` flushes the queue, so a test decides where the first
 * idle period lands relative to its own actions, and no callback can slip out
 * later through the native scheduler.
 */
async function holdIdleCallbacks(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const held: Array<() => void> = [];
    window.requestIdleCallback = ((cb: IdleRequestCallback) => {
      held.push(() => cb({ didTimeout: true, timeRemaining: () => 0 }));
      return 0;
    }) as typeof window.requestIdleCallback;
    (window as IdleHoldWindow).__wmFlushIdle = () => {
      const batch = held.splice(0);
      for (const run of batch) run();
      return batch.length;
    };
  });
}

/**
 * Flush the held idle callbacks once the Mission prompt's is among them.
 *
 * `scheduleAfterFirstPaint` queues it two animation frames after `load`, so
 * wait for `load` and then three frames: the page's two-frame chain started no
 * later than ours and has queued by the time ours ends. Then wait two more
 * frames for anything the callbacks mount.
 */
async function releaseIdleCallbacks(page: Page): Promise<void> {
  await page.waitForLoadState('load');
  await page.evaluate(() => new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
  const flushed = await page.evaluate(() => (window as IdleHoldWindow).__wmFlushIdle?.() ?? 0);
  expect(flushed, 'the Mission prompt callback must be queued before the release').toBeGreaterThan(0);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function waitForEventHandlers(page: Page): Promise<void> {
  await page.waitForFunction(() => document.documentElement.dataset.wmEventHandlersReady === 'true');
}

async function setupMissionPage(
  page: Page,
  viewport: { width: number; height: number },
  path = '/',
): Promise<void> {
  await page.setViewportSize(viewport);
  await seedFreshVariant(page);
  await installLocalOnlyNetwork(page);

  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await waitForEventHandlers(page);
}

async function waitForMobileMenuSettled(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const menu = document.getElementById('mobileMenu');
    return !!menu && menu.classList.contains('open') && Math.round(menu.getBoundingClientRect().left) >= 0;
  });
}

async function ensureMissionCardVisible(page: Page, missionId: string): Promise<void> {
  const card = page.locator(`[data-mission-id="${missionId}"]`);
  if (!(await card.isVisible().catch(() => false))) {
    const moreToggle = page.locator('[data-mission-more-toggle]');
    if (await moreToggle.isVisible().catch(() => false)) {
      await moreToggle.click();
    }
  }
  await expect(card).toBeVisible();
}

async function applyMission(page: Page, missionId: string, label: string): Promise<void> {
  await openMissionPopover(page);
  await ensureMissionCardVisible(page, missionId);
  await page.locator(`[data-mission-id="${missionId}"]`).click();
  await expect.poll(() => readLocalStorage(page, PRESET_KEY)).toBe(missionId);
  await expect(page.locator('#missionPresetBtn')).toContainText(label);
}

async function scrollPanelsDown(page: Page): Promise<void> {
  await page.evaluate(() => { document.getElementById('panelsGrid')!.scrollTop = 2500; });
  await expect.poll(() => page.evaluate(() => document.getElementById('panelsGrid')!.scrollTop)).toBeGreaterThan(0);
}

async function scrollMobilePanelsDown(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => {
    const main = document.getElementById('main')!;
    main.scrollTop = 3000;
    return main.scrollTop;
  }), { timeout: 30_000 }).toBeGreaterThan(1000);
}

/** On mobile the new layout's first panel must sit just under the sticky category bar, not under it or far below. */
async function expectMobilePanelsFromTop(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => {
    const first = document.querySelector<HTMLElement>('#panelsGrid > [data-panel]:not(.hidden):not(.mobile-cat-hidden)');
    const bar = document.querySelector<HTMLElement>('.mobile-panel-nav');
    if (!first || !bar) return `first ${Boolean(first)}, bar ${Boolean(bar)}`;
    const gap = Math.round(first.getBoundingClientRect().top - bar.getBoundingClientRect().bottom);
    return gap >= 0 && gap <= 24 ? 'top' : `${first.dataset.panel} ${gap}px below the bar`;
  })).toBe('top');
}

/** A new layout must start at its first panel, not at the old scroll position. */
async function expectPanelsFromTop(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => {
    const grid = document.getElementById('panelsGrid')!;
    const first = grid.querySelector<HTMLElement>(':scope > .panel:not(.hidden)');
    if (!first) return 'no visible panel';
    const top = first.getBoundingClientRect().top - grid.getBoundingClientRect().top;
    // Its top edge must be inside the visible grid; the whole panel need not fit.
    return grid.scrollTop === 0 && top >= 0 && top < grid.clientHeight ? 'top' : `scrollTop ${Math.round(grid.scrollTop)}, ${first.dataset.panel} at ${Math.round(top)}px`;
  })).toBe('top');
}

async function expectFreeMissionPanelLimit(page: Page): Promise<void> {
  const settings = await readJsonLocalStorage<Record<string, { enabled: boolean; premium?: 'locked' | 'enhanced' }>>(page, 'worldmonitor-panels');
  expect(settings).not.toBeNull();
  const counted = Object.entries(settings!).filter(([key, config]) =>
    config.enabled && key !== 'map' && !key.startsWith('cw-') && config.premium !== 'locked');
  expect(counted.length).toBeLessThanOrEqual(40);
  expect(settings!.map?.enabled).toBe(true);
  const disabledKeys = Object.entries(settings!).filter(([, config]) => !config.enabled).map(([key]) => key);
  await expect.poll(() => page.locator('.panel[data-panel]:visible').evaluateAll((panels, disabled) =>
    panels.filter((panel) => disabled.includes(panel.getAttribute('data-panel') ?? '')).length,
  disabledKeys)).toBe(0);
}

test.describe('mission presets', () => {
  test('desktop first-run mission can apply and persist across reload', async ({ page }) => {
    test.setTimeout(150_000);
    await setupMissionPage(page, { width: 1440, height: 900 });

    await expect(page.locator('#missionPresetBtn')).toBeVisible({ timeout: 30_000 });
    await openMissionPopover(page);

    await expect(page.locator('.mission-preset-popover')).toContainText('What do you want to watch?');
    await expect(page.locator('[data-mission-id="protective-travel"]')).toHaveCount(0);
    await expect(page.locator('.mission-preset-card')).toHaveCount(MISSION_CARD_COUNT);
    if (ACTIVE_VARIANT === 'finance') {
      await expect(page.locator('[data-mission-id="nq-day-trader"]')).toContainText('NQ Day Trader');
    } else {
      await expect(page.locator('[data-mission-id="nq-day-trader"]')).toHaveCount(0);
    }
    await applyMission(page, 'supply-chain-risk', 'Supply');

    await expect(page.locator('.panel[data-panel="supply-chain"]:not(.hidden)')).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(() => readJsonLocalStorage<string[]>(page, 'panel-order').then((order) => order?.[0]))
      .toBe('supply-chain');
    await expect
      .poll(() => readJsonLocalStorage<Record<string, boolean>>(page, 'worldmonitor-layers').then((layers) => layers?.tradeRoutes))
      .toBe(true);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForEventHandlers(page);
    await expect(page.locator('#missionPresetBtn')).toContainText('Supply', { timeout: 30_000 });
    await expect.poll(() => readLocalStorage(page, PRESET_KEY)).toBe('supply-chain-risk');
    await expect(page.locator('.panel[data-panel="supply-chain"]:not(.hidden)')).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(() => readJsonLocalStorage<string[]>(page, 'panel-order').then((order) => order?.[0]))
      .toBe('supply-chain');
    await expect
      .poll(() => readJsonLocalStorage<Record<string, boolean>>(page, 'worldmonitor-layers').then((layers) => layers?.tradeRoutes))
      .toBe(true);
  });

  test('first-run prompt does not open over a modal the user already opened', async ({ page }) => {
    // The prompt auto-opens on the first idle period after paint. On a slow
    // machine that idle period can land after the user has opened a modal; the
    // prompt then took focus and swallowed that modal's Escape, so the modal
    // could not be closed from the keyboard (the WebMCP settings smoke failed
    // that way on a CI runner). Hold idle callbacks to force that ordering.
    test.setTimeout(150_000);
    await holdIdleCallbacks(page);
    await setupMissionPage(page, { width: 1440, height: 900 });
    await expect(page.locator('#missionPresetBtn')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('.mission-preset-popover')).toHaveCount(0);

    await page.keyboard.press('Control+k');
    await expect(page.locator('.search-overlay')).toBeVisible();

    await releaseIdleCallbacks(page);
    await expect(page.locator('.mission-preset-popover')).toHaveCount(0);

    await page.keyboard.press('Escape');
    await expect(page.locator('.search-overlay')).toBeHidden();
  });

  test('first-run prompt still auto-opens on a late idle period when no modal is open', async ({ page }) => {
    // Positive control for the test above: the same held-then-released idle
    // period must still open the prompt, or that test proves nothing.
    test.setTimeout(150_000);
    await holdIdleCallbacks(page);
    await setupMissionPage(page, { width: 1440, height: 900 });
    await expect(page.locator('#missionPresetBtn')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('.mission-preset-popover')).toHaveCount(0);

    await releaseIdleCallbacks(page);
    await expect(page.locator('.mission-preset-popover')).toBeVisible();
  });

  test('desktop mission can apply and reset to default state', async ({ page }, testInfo) => {
    test.setTimeout(150_000);
    await setupMissionPage(page, { width: 1440, height: 900 });

    await expect(page.locator('#missionPresetBtn')).toBeVisible({ timeout: 30_000 });
    await scrollPanelsDown(page);
    await applyMission(page, 'macro-market-watch', 'Stocks');
    await expect(page.locator('.panel[data-panel="markets"]:not(.hidden)')).toBeVisible({ timeout: 30_000 });
    await expectPanelsFromTop(page);
    await expect(page.locator('#regionSelect')).toHaveValue('america');
    await expect
      .poll(() => readJsonLocalStorage<string[]>(page, 'panel-order').then((order) => order?.[0]))
      .toBe('markets');
    await expect
      .poll(() => readJsonLocalStorage<Record<string, boolean>>(page, 'worldmonitor-layers').then((layers) => layers?.tradeRoutes))
      .toBe(true);

    await scrollPanelsDown(page);
    await openMissionPopover(page);
    await page.locator('[data-mission-reset]').click();
    await expect.poll(() => readLocalStorage(page, PRESET_KEY)).toBeNull();
    await expect(page.locator('#missionPresetBtn')).toContainText('Mission');
    await expect(page.locator('#regionSelect')).toHaveValue('global');
    await expectPanelsFromTop(page);
    await expectFreeMissionPanelLimit(page);
    await expect
      .poll(() => readJsonLocalStorage<string[]>(page, 'panel-order').then((order) => order?.[0]))
      .toBe(DEFAULT_FIRST_PANEL);
    await expect
      .poll(() => readJsonLocalStorage<Record<string, boolean>>(page, 'worldmonitor-layers').then((layers) => layers?.tradeRoutes ?? false))
      .toBe(DEFAULT_TRADE_ROUTES);
    await evidenceScreenshot(page, { path: testInfo.outputPath('desktop-mission-reset-capped.png') });
  });

  test('mobile mission picker stays in viewport and applies from the mobile menu', async ({ page }, testInfo) => {
    await setupMissionPage(page, { width: 390, height: 844 });
    const moreTab = page.locator('[data-mobile-tab="more"]');
    await expect(moreTab).toBeVisible({ timeout: 30_000 });
    await scrollMobilePanelsDown(page);
    await moreTab.click();
    await expect(page.locator('#mobileMenu')).toHaveClass(/open/);
    await waitForMobileMenuSettled(page);
    const mobileMission = page.locator('#mobileMenuMission');
    await expect(mobileMission).toBeVisible();
    const missionBox = await mobileMission.boundingBox();
    expect(missionBox).not.toBeNull();
    expect(missionBox!.x).toBeGreaterThanOrEqual(0);
    expect(missionBox!.y).toBeGreaterThanOrEqual(0);
    expect(missionBox!.x + missionBox!.width).toBeLessThanOrEqual(390);
    expect(missionBox!.y + missionBox!.height).toBeLessThanOrEqual(844);
    await mobileMission.click();

    const popover = page.locator('.mission-preset-popover');
    await expect(popover).toBeVisible();
    await expect(page.locator('.mission-preset-card')).toHaveCount(MISSION_CARD_COUNT);
    const box = await popover.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    expect(box!.y + box!.height).toBeLessThanOrEqual(844);

    await page.locator('[data-mission-id="energy-security"]').click();
    await expect.poll(() => readLocalStorage(page, PRESET_KEY)).toBe('energy-security');
    await expectMobilePanelsFromTop(page);
    await expect
      .poll(() => readJsonLocalStorage<Record<string, boolean>>(page, 'worldmonitor-layers').then((layers) => layers?.pipelines ?? false))
      .toBe(true);
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1))
      .toBe(true);

    await moreTab.click();
    await page.locator('#mobileMenuMission').click();
    await page.locator('[data-mission-reset]').click();
    await expect.poll(() => readLocalStorage(page, PRESET_KEY)).toBeNull();
    await expectFreeMissionPanelLimit(page);
    await page.waitForFunction(() => {
      const menu = document.getElementById('mobileMenu');
      return !menu || menu.getBoundingClientRect().right <= 0;
    });
    await evidenceScreenshot(page, { path: testInfo.outputPath('mobile-mission-reset-capped.png') });
  });

  test('UTM arrival auto-opens plain-language prompt, outside click does not permanently dismiss, and explicit Keep default view persists', async ({ page }, testInfo) => {
    test.setTimeout(150_000);
    await holdIdleCallbacks(page);
    await setupMissionPage(page, { width: 1440, height: 900 }, '/?utm_source=newsletter&lang=en');
    await expect(page.locator('#missionPresetBtn')).toBeVisible({ timeout: 30_000 });

    await releaseIdleCallbacks(page);
    const popover = page.locator('.mission-preset-popover');
    await expect(popover).toBeVisible();
    await expect(popover).toContainText('What do you want to watch?');
    await expect(popover.locator('[data-mission-id="osint-newsroom"]')).toContainText('Breaking World News');
    await expect(popover.locator('[data-mission-id="macro-market-watch"]')).toContainText('Markets & Macro');
    await expect(popover.locator('[data-mission-id="crisis-desk"]')).toContainText('Crisis & Security');
    await expect(popover.locator('[data-mission-id="country-watcher"]')).toContainText('Track a Country');
    await expect(popover.locator('[data-mission-more-list]')).toBeHidden();
    await evidenceScreenshot(page, { path: testInfo.outputPath('desktop-first-visit-prompt.png') });

    // Accidental outside click closes popover without permanently suppressing auto-open.
    await page.mouse.click(1200, 300);
    await expect(popover).toHaveCount(0);
    await expect.poll(() => readLocalStorage(page, DISMISSED_KEY)).toBeNull();
    await expect(page.locator('#missionPresetBtn')).toHaveClass(/mission-preset-button--suggested/);

    // Explicit "Keep default view" persists dismissal.
    await page.locator('#missionPresetBtn').click();
    await expect(popover).toBeVisible();
    await popover.locator('[data-mission-keep-default]').click();
    await expect(popover).toHaveCount(0);
    await expect.poll(() => readLocalStorage(page, DISMISSED_KEY)).toBe('1');
  });

  test('mobile first-visit auto-opens a non-blocking bottom sheet with 1-tap quick country jump', async ({ page }, testInfo) => {
    test.setTimeout(150_000);
    await holdIdleCallbacks(page);
    await setupMissionPage(page, { width: 390, height: 844 }, '/?utm_source=social');
    await expect(page.locator('#mobileTabBar')).toBeVisible({ timeout: 30_000 });

    await releaseIdleCallbacks(page);
    const popover = page.locator('.mission-preset-popover');
    await expect(popover).toBeVisible();
    await expect(popover).toHaveClass(/mission-preset-popover--mobile-auto/);
    await expect(popover).toContainText('What do you want to watch?');

    const sheetBox = await popover.boundingBox();
    const tabBox = await page.locator('#mobileTabBar').boundingBox();
    const zoomBox = await page.locator('#mapSection [data-action="zoom-in"]').boundingBox();
    const layersBox = await page.locator('#mapSection .layer-toggles-toggle, #mapSection button:has-text("Layers")').first().boundingBox();
    expect(sheetBox).not.toBeNull();
    expect(tabBox).not.toBeNull();
    expect(sheetBox!.x).toBeGreaterThanOrEqual(0);
    expect(sheetBox!.x + sheetBox!.width).toBeLessThanOrEqual(390);
    expect(sheetBox!.y + sheetBox!.height).toBeLessThanOrEqual(tabBox!.y + 2);
    if (zoomBox) {
      expect(sheetBox!.y).toBeGreaterThanOrEqual(zoomBox.y + zoomBox.height - 2);
    }
    if (layersBox) {
      expect(sheetBox!.y).toBeGreaterThanOrEqual(layersBox.y + layersBox.height - 2);
    }
    await evidenceScreenshot(page, { path: testInfo.outputPath('mobile-first-visit-prompt.png') });

    // Short landscape viewport (740x390) keeps right-aligned map controls unobstructed.
    await page.setViewportSize({ width: 740, height: 390 });
    const landscapeSheet = await popover.boundingBox();
    const landscapeTab = await page.locator('#mobileTabBar').boundingBox();
    const landscapeControls = await page.locator('#mapSection .map-controls').first().boundingBox();
    expect(landscapeSheet).not.toBeNull();
    expect(landscapeTab).not.toBeNull();
    expect(landscapeSheet!.y + landscapeSheet!.height).toBeLessThanOrEqual(landscapeTab!.y + 2);
    if (landscapeControls) {
      const overlapsControls =
        landscapeSheet!.x < landscapeControls.x + landscapeControls.width - 2 &&
        landscapeSheet!.x + landscapeSheet!.width > landscapeControls.x + 2 &&
        landscapeSheet!.y < landscapeControls.y + landscapeControls.height - 2 &&
        landscapeSheet!.y + landscapeSheet!.height > landscapeControls.y + 2;
      expect(overlapsControls).toBe(false);
    }

    // Restore portrait viewport for the 1-tap quick country jump check.
    await page.setViewportSize({ width: 390, height: 844 });

    // One-tap quick country jump opens Country Brief without needing Pro Business focus.
    await popover.locator('[data-mission-country="UA"]').click();
    await expect(popover).toHaveCount(0);
    await expect(page.locator('#country-deep-dive-panel')).toBeVisible({ timeout: 20_000 });
  });
});
