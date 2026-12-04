import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const EVIDENCE_DIR = process.env.WM_11543_EVIDENCE_DIR
  ? resolve(process.env.WM_11543_EVIDENCE_DIR)
  : null;

async function maybeShot(page: Page, filename: string): Promise<void> {
  if (!EVIDENCE_DIR) return;
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  await page.screenshot({ path: resolve(EVIDENCE_DIR, filename) });
}

function sampleNewsItem(title: string, source: string, minutesAgo: number) {
  return {
    title,
    link: `https://example.com/${encodeURIComponent(title.toLowerCase().replace(/[^a-z0-9]+/g, '-'))}`,
    publishedAt: Date.now() - minutesAgo * 60_000,
    source,
    isAlert: minutesAgo < 20,
  };
}

async function stubDashboardTestData(page: Page): Promise<void> {
  await page.route(/^https?:\/\/(?!(127\.0\.0\.1:4173|localhost:4173)(?:\/|$)).*/i, (route) => route.abort('blockedbyclient'));
  await page.route('**/api/news/v1/list-feed-digest*', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      categories: {
        politics: {
          items: [
            sampleNewsItem('UN Security Council convenes emergency maritime corridor briefing', 'BBC World', 12),
            sampleNewsItem('G7 finance ministers coordinate energy reserve guidance ahead of winter', 'Guardian World', 28),
            sampleNewsItem('European defense officials outline joint air-defense procurement schedule', 'France 24', 44),
            sampleNewsItem('Regional ceasefire mediators hold technical talks in Geneva', 'Al Jazeera', 65),
          ],
        },
        us: {
          items: [
            sampleNewsItem('Treasury releases quarterly borrowing outlook alongside inflation update', 'NPR', 18),
            sampleNewsItem('Congressional committee reviews critical minerals supply legislation', 'PBS', 52),
          ],
        },
        europe: {
          items: [
            sampleNewsItem('EU grid operators expand cross-border balancing capacity for Q4', 'Euronews', 24),
            sampleNewsItem('Nordic ministers sign Baltic seabed infrastructure monitoring pact', 'DW', 70),
          ],
        },
        middleeast: {
          items: [
            sampleNewsItem('Red Sea shipping insurers adjust transit risk advisories', 'Al Jazeera', 19),
            sampleNewsItem('Gulf energy producers review export terminal maintenance windows', 'Reuters', 61),
          ],
        },
        asia: {
          items: [
            sampleNewsItem('ASEAN maritime authorities expand joint strait traffic advisories', 'Nikkei Asia', 31),
            sampleNewsItem('Regional semiconductor exporters report steady Q4 fab utilization', 'The Diplomat', 79),
          ],
        },
      },
      generatedAt: Date.now(),
    }),
  }));
  await page.route('**/api/market/v1/list-market-quotes*', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      quotes: [
        { symbol: '^GSPC', name: 'S&P 500', display: 'SPX', price: 6042.5, change: 0.42, sparkline: [6010, 6025, 6042.5] },
        { symbol: '^IXIC', name: 'NASDAQ', display: 'IXIC', price: 19412.8, change: 0.68, sparkline: [19280, 19350, 19412.8] },
        { symbol: '^DJI', name: 'Dow Jones', display: 'DJI', price: 44810.2, change: 0.19, sparkline: [44720, 44780, 44810.2] },
        { symbol: 'CL=F', name: 'WTI Crude', display: 'WTI', price: 71.85, change: -0.54, sparkline: [72.4, 72.1, 71.85] },
        { symbol: 'GC=F', name: 'Gold', display: 'GOLD', price: 2684.4, change: 0.35, sparkline: [2670, 2678, 2684.4] },
      ],
      finnhubSkipped: false,
      skipReason: '',
      rateLimited: false,
    }),
  }));
  await page.route('**/api/market/v1/list-crypto-quotes*', (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      quotes: [
        { symbol: 'BTC', name: 'Bitcoin', price: 96420, change: 1.85, sparkline: [94200, 95400, 96420] },
        { symbol: 'ETH', name: 'Ethereum', price: 3420, change: 1.12, sparkline: [3360, 3390, 3420] },
      ],
    }),
  }));
}

const ACTIVE_VARIANT = process.env.VITE_VARIANT || 'full';

test.describe('first-visit curated full dashboard layout (#11543)', () => {
  test.skip(ACTIVE_VARIANT !== 'full', 'Curated full starter layout applies only to the full variant');

  test('fresh desktop visit renders curated starter panels, 5 map layers, and "+ Add panels (N more)" bar', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript(() => {
      // Simulate a genuine first visit (no saved panels or map layers), dismissing
      // only transient announcement overlays so the starter grid is directly visible.
      localStorage.setItem('worldmonitor-mission-preset-dismissed-v1', '1');
      localStorage.setItem('wm-layer-warning-dismissed', 'true');
      localStorage.setItem('wm-pro-banner-launched-dismissed', String(Date.now()));
    });
    await stubDashboardTestData(page);

    await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('html')).toHaveAttribute('data-wm-event-handlers-ready', 'true', { timeout: 45_000 });

    const visiblePanelKeys = await page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLElement>('#panelsGrid > .panel[data-panel]:not(.hidden)'))
        .map((el) => el.dataset.panel!),
    );
    expect(visiblePanelKeys.length).toBeGreaterThanOrEqual(12);
    expect(visiblePanelKeys.length).toBeLessThanOrEqual(16);
    expect(visiblePanelKeys.slice(0, 4)).toEqual(['politics', 'insights', 'cii', 'markets']);
    expect(visiblePanelKeys.indexOf('politics')).toBeLessThan(visiblePanelKeys.indexOf('live-news'));
    expect(visiblePanelKeys.indexOf('markets')).toBeLessThan(visiblePanelKeys.indexOf('live-news'));
    expect(visiblePanelKeys).not.toContain('live-webcams');
    expect(visiblePanelKeys).not.toContain('military-correlation');
    expect(visiblePanelKeys).not.toContain('cascade');

    // Wait for World News & Markets test data to render before taking the above-the-fold shot.
    await expect(page.locator('#panelsGrid .panel[data-panel="politics"]')).toContainText('UN Security Council', { timeout: 20_000 });
    await expect(page.locator('#panelsGrid .panel[data-panel="markets"]')).toContainText('S&P 500', { timeout: 20_000 });
    await maybeShot(page, 'desktop-fresh-starter-layout.png');

    // Verify only the curated default map layers are active (SVG fallback caps at
    // MAX_SVG_LAYERS=3, WebGL renders all 5; dense icon layers stay off on both).
    const activeLayers = await page.evaluate(() => {
      const checked = Array.from(document.querySelectorAll<HTMLElement>('.layer-toggle.active[data-layer], .layer-toggle[aria-pressed="true"][data-layer]'))
        .map((el) => el.dataset.layer!);
      if (checked.length > 0) return checked.sort();
      const raw = localStorage.getItem('worldmonitor-layers');
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Record<string, boolean>;
      return Object.entries(parsed).filter(([, v]) => v).map(([k]) => k).sort();
    });
    expect(activeLayers).not.toBeNull();
    const curatedSet = new Set(['conflicts', 'hotspots', 'natural', 'sanctions', 'weather']);
    expect(activeLayers!.length).toBeGreaterThanOrEqual(3);
    expect(activeLayers!.length).toBeLessThanOrEqual(5);
    for (const layer of activeLayers!) {
      expect(curatedSet.has(layer), `unexpected default-on layer: ${layer}`).toBe(true);
    }
    for (const denseLayer of ['bases', 'nuclear', 'military', 'waterways', 'outages', 'economic', 'canadaAlerts']) {
      expect(activeLayers).not.toContain(denseLayer);
    }

    // Verify the "+ Add panels (N more)" footer bar at the bottom of #panelsGrid.
    const addBar = page.locator('#panelsGrid > .add-panel-block.add-panel-bar');
    await addBar.scrollIntoViewIfNeeded();
    await expect(addBar).toBeVisible();
    await expect(page.locator('#panelsGrid > .panel[data-panel="live-news"]')).not.toHaveAttribute('data-deferred-panel', 'true', { timeout: 15_000 });
    const hiddenCount = Number(await addBar.getAttribute('data-hidden-panel-count'));
    expect(hiddenCount).toBeGreaterThanOrEqual(70);
    await expect(addBar).toContainText(`Add panels (${hiddenCount} more)`);
    await maybeShot(page, 'desktop-add-panels-bar.png');

    // Clicking the bar opens Settings -> Panels with opt-in categories available.
    await addBar.click();
    await expect(page.locator('#unifiedSettingsModal')).toHaveClass(/active/, { timeout: 15_000 });
    await expect(page.locator('#usPanelCatBar [data-panel-cat="correlation"]')).toBeVisible();
    await expect(page.locator('#usPanelCatBar [data-panel-cat="topical"]')).toBeVisible();
    await expect(page.locator('#usPanelCatBar [data-panel-cat="dataTracking"]')).toBeVisible();
    await maybeShot(page, 'desktop-add-panels-settings.png');
  });

  test('fresh mobile visit renders curated starter layout and "+ Add panels (N more)" bar', async ({ browser }) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      colorScheme: 'dark',
    });
    const page = await context.newPage();
    await page.addInitScript(() => {
      localStorage.setItem('worldmonitor-mission-preset-dismissed-v1', '1');
      localStorage.setItem('wm-layer-warning-dismissed', 'true');
      localStorage.setItem('wm-pro-banner-launched-dismissed', String(Date.now()));
    });
    await stubDashboardTestData(page);

    await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('html')).toHaveAttribute('data-wm-event-handlers-ready', 'true', { timeout: 45_000 });

    const visiblePanelKeys = await page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLElement>('#panelsGrid > .panel[data-panel]:not(.hidden)'))
        .map((el) => el.dataset.panel!),
    );
    expect(visiblePanelKeys.slice(0, 4)).toEqual(['politics', 'insights', 'cii', 'markets']);
    expect(visiblePanelKeys).not.toContain('live-webcams');

    await expect(page.locator('#panelsGrid .panel[data-panel="politics"]')).toContainText('UN Security Council', { timeout: 20_000 });
    await maybeShot(page, 'mobile-fresh-starter-layout.png');

    const addBar = page.locator('#panelsGrid > .add-panel-block.add-panel-bar');
    await page.locator('#main').evaluate((main) => main.scrollTo(0, main.scrollHeight));
    await expect(addBar).toBeVisible();
    const hiddenCount = Number(await addBar.getAttribute('data-hidden-panel-count'));
    expect(hiddenCount).toBeGreaterThanOrEqual(70);
    await expect(addBar).toContainText(`Add panels (${hiddenCount} more)`);
    await maybeShot(page, 'mobile-add-panels-bar.png');

    await context.close();
  });

  test('preserves returning user saved panels and map layers, and resets them only on explicit Reset Layout', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript(() => {
      if (sessionStorage.getItem('__wm11543Seeded')) return;
      sessionStorage.setItem('__wm11543Seeded', '1');
      localStorage.setItem('worldmonitor-variant', 'full');
      localStorage.setItem('worldmonitor-panel-layout-variant', 'full');
      localStorage.setItem('worldmonitor-mission-preset-dismissed-v1', '1');
      localStorage.setItem('wm-layer-warning-dismissed', 'true');
      localStorage.setItem('wm-pro-banner-launched-dismissed', String(Date.now()));
      localStorage.setItem('worldmonitor-panels', JSON.stringify({
        map: { name: 'Global Map', enabled: true, priority: 1 },
        'live-webcams': { name: 'Live Webcams', enabled: true, priority: 1 },
        'military-correlation': { name: 'Force Posture', enabled: true, priority: 2 },
        cascade: { name: 'Infrastructure Cascade', enabled: true, priority: 1 },
        politics: { name: 'World News', enabled: true, priority: 1 },
      }));
      localStorage.setItem('worldmonitor-layers', JSON.stringify({
        conflicts: true,
        hotspots: true,
        bases: true,
        nuclear: true,
        military: true,
        weather: true,
        natural: true,
      }));
    });
    await stubDashboardTestData(page);

    await page.goto('/dashboard?layers=conflicts,hotspots,bases,nuclear,military,weather,natural', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('html')).toHaveAttribute('data-wm-event-handlers-ready', 'true', { timeout: 45_000 });

    // Returning user's saved panels and map layers remain intact.
    const savedState = await page.evaluate(() => ({
      panels: JSON.parse(localStorage.getItem('worldmonitor-panels') || '{}') as Record<string, { enabled?: boolean }>,
      layers: JSON.parse(localStorage.getItem('worldmonitor-layers') || '{}') as Record<string, boolean>,
      visible: Array.from(document.querySelectorAll<HTMLElement>('#panelsGrid > .panel[data-panel]:not(.hidden)'))
        .map((el) => el.dataset.panel!),
    }));
    expect(savedState.panels['live-webcams']?.enabled).toBe(true);
    expect(savedState.panels['military-correlation']?.enabled).toBe(true);
    expect(savedState.panels.cascade?.enabled).toBe(true);
    expect(savedState.visible).toContain('live-webcams');
    expect(savedState.visible).toContain('military-correlation');
    expect(savedState.layers.bases).toBe(true);
    expect(savedState.layers.nuclear).toBe(true);
    expect(savedState.layers.military).toBe(true);

    // Explicit Reset Layout restores the curated starter panels and 5 default layers.
    await page.locator('#panelsGrid > .add-panel-block.add-panel-bar').click();
    await expect(page.locator('#unifiedSettingsModal')).toHaveClass(/active/, { timeout: 15_000 });
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
      page.locator('.panels-reset-layout').click(),
    ]);
    await expect(page.locator('html')).toHaveAttribute('data-wm-event-handlers-ready', 'true', { timeout: 45_000 });

    const resetState = await page.evaluate(() => ({
      panels: JSON.parse(localStorage.getItem('worldmonitor-panels') || '{}') as Record<string, { enabled?: boolean }>,
      layers: JSON.parse(localStorage.getItem('worldmonitor-layers') || '{}') as Record<string, boolean>,
      visible: Array.from(document.querySelectorAll<HTMLElement>('#panelsGrid > .panel[data-panel]:not(.hidden)'))
        .map((el) => el.dataset.panel!),
    }));
    expect(resetState.panels.politics?.enabled).toBe(true);
    expect(resetState.panels['live-webcams']?.enabled).toBe(false);
    expect(resetState.panels['military-correlation']?.enabled).toBe(false);
    expect(resetState.panels.cascade?.enabled).toBe(false);
    expect(resetState.visible.slice(0, 4)).toEqual(['politics', 'insights', 'cii', 'markets']);
    expect(resetState.layers.bases).toBe(false);
    expect(resetState.layers.nuclear).toBe(false);
    expect(resetState.layers.military).toBe(false);
    expect(resetState.layers.conflicts).toBe(true);
    expect(resetState.layers.hotspots).toBe(true);
    const reloadedLayersParam = (new URL(page.url()).searchParams.get('layers') ?? '').split(',').filter(Boolean);
    expect(reloadedLayersParam).not.toContain('bases');
    expect(reloadedLayersParam).not.toContain('nuclear');
    expect(reloadedLayersParam).not.toContain('military');
  });
});
