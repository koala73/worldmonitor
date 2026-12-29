import { expect, test, type Page } from '@playwright/test';

import {
  ENERGY_BOOTSTRAP_DATA,
  ENERGY_KEYS,
  requestedKeys,
  seedAnonymousDashboard,
  waitForStartup,
} from './bootstrap-request-budget-fixtures';
import { settleAfterInitialFanout } from './helpers/initial-fanout-settle';
import { INITIAL_PANEL_MOUNT_BUDGET_DESKTOP } from '../src/app/panel-mount-deferral';

const DEMOTED_ON_DEMAND_KEYS = ['flightDelays', 'wsbTickers'] as const;

type BootstrapRequestLog = {
  tier: string[];
  keys: string[];
  counts: Record<string, number>;
};

type EnergyMapHarnessWindow = Window & {
  __mapHarness?: {
    ready: boolean;
    variant: string;
    seedAllDynamicData: () => void;
    setLayersForSnapshot: (enabledLayers: string[]) => void;
    getLayerDataCount: (layerId: string) => number;
  };
};

async function installBootstrapAccounting(page: Page): Promise<BootstrapRequestLog> {
  const log: BootstrapRequestLog = { tier: [], keys: [], counts: {} };

  await page.route('**/api/bootstrap*', async (route) => {
    const url = route.request().url();
    const parsed = new URL(url);
    const tier = parsed.searchParams.get('tier');
    if (tier === 'fast' || tier === 'slow') {
      log.tier.push(`${tier}:${url}`);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ data: {}, missing: [] }),
      });
      return;
    }
    const keys = requestedKeys(url);
    log.keys.push(...keys);
    for (const key of keys) log.counts[key] = (log.counts[key] ?? 0) + 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        data: Object.fromEntries(keys.map((key) => [
          key,
          ENERGY_BOOTSTRAP_DATA[key as (typeof ENERGY_KEYS)[number]] ?? { key, records: [] },
        ])),
        missing: [],
      }),
    });
  });

  return log;
}

async function expectPopulatedEnergyMapLayers(page: Page): Promise<void> {
  await page.goto('/tests/map-harness.html');
  await expect(page.locator('.deckgl-map-wrapper')).toBeVisible();
  await expect.poll(() => page.evaluate(() => {
    const harness = (window as EnergyMapHarnessWindow).__mapHarness;
    return harness?.ready && harness.variant === 'energy';
  }), { timeout: 45_000 }).toBe(true);

  // Energy harness boots with nearly every map layer on. getLayerDataCount()
  // rebuilds the full DeckGL stack on each poll (~60 layers). Under
  // variant-smoke-full CI load that single evaluate can take most of a 20s
  // expect.poll budget (or hang the Playwright protocol) even when counts
  // are already correct — see issue #7249 traces. Narrow to the two layers
  // under contract, matching e2e/map-harness.spec.ts's snapshot pattern.
  await page.evaluate(() => {
    const harness = (window as EnergyMapHarnessWindow).__mapHarness;
    harness?.seedAllDynamicData();
    harness?.setLayersForSnapshot(['pipelines', 'storageFacilities']);
  });

  await expect.poll(async () => {
    return page.evaluate(() => {
      const harness = (window as EnergyMapHarnessWindow).__mapHarness;
      return {
        pipelines: harness?.getLayerDataCount('pipelines-layer') ?? 0,
        storage: harness?.getLayerDataCount('storage-facilities-layer') ?? 0,
      };
    });
  }, { timeout: 30_000 }).toEqual({ pipelines: 2, storage: 1 });
}

test.describe('bootstrap request budget (#7046)', () => {
  for (const variant of ['full', 'happy'] as const) {
    test(`${variant} startup makes no energy registry requests`, async ({ page }) => {
      const log = await installBootstrapAccounting(page);
      await seedAnonymousDashboard(page, variant);
      await waitForStartup(page);

      for (const key of ENERGY_KEYS) {
        expect(log.counts[key] ?? 0, `${key} must stay off ${variant} startup`).toBe(0);
      }
      expect(log.tier.some((entry) => entry.startsWith('fast:'))).toBeTruthy();
    });
  }

  test('full startup also keeps the other demoted keys off the request budget', async ({ page }) => {
    const log = await installBootstrapAccounting(page);
    await seedAnonymousDashboard(page, 'full');
    await waitForStartup(page);

    for (const key of DEMOTED_ON_DEMAND_KEYS) {
      expect(log.keys, `${key} must not be requested on default full startup`).not.toContain(key);
    }
  });

  test('energy startup requests every registry once and renders populated map and panels', async ({ page }) => {
    const log = await installBootstrapAccounting(page);
    await seedAnonymousDashboard(page, 'energy');
    await waitForStartup(page);

    for (const key of ENERGY_KEYS) {
      await expect.poll(() => log.counts[key] ?? 0, {
        message: `${key} should be requested exactly once`,
      }).toBe(1);
    }

    const pipelinePanel = page.locator('[data-panel="pipeline-status"]');
    const storagePanel = page.locator('[data-panel="storage-facility-map"]');
    await pipelinePanel.scrollIntoViewIfNeeded();
    await expect(pipelinePanel.locator('.pp-row')).toHaveCount(2);
    await expect(pipelinePanel).toContainText('Browser Gas Link');
    await expect(pipelinePanel).toContainText('Browser Oil Link');
    await storagePanel.scrollIntoViewIfNeeded();
    await expect(storagePanel.locator('.sf-row')).toHaveCount(1);
    await expect(storagePanel).toContainText('Browser Storage Hub');

    for (const key of ENERGY_KEYS) {
      expect(log.counts[key], `${key} must remain single-flight after panels mount`).toBe(1);
    }

    // The production map does not expose its deck.gl layer data. Reuse the
    // repository's real DeckGL harness to inspect the same store consumers and
    // assert record counts, which is stronger than a toggle-ready CSS class.
    await expectPopulatedEnergyMapLayers(page);
  });
});

// The dashboard scrolls inside `.main-content` below 1440px and inside
// `.panels-grid` from there up. Either one clips a shell before the observer's
// viewport margin applies, so the margin needs a real layout to test.
test.describe('deferred panel lookahead (#13039)', () => {
  for (const { width, height, scroller } of [
    { width: 1280, height: 720, scroller: '.main-content' },
    { width: 1440, height: 900, scroller: '.panels-grid' },
  ]) {
    test(`${width}px: no below-fold mount at start-up, then loads before it is visible`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await installBootstrapAccounting(page);
      await seedAnonymousDashboard(page, 'full');
      await waitForStartup(page);
      await settleAfterInitialFanout(page);

      const next = await page.evaluate((selector) => {
        const root = document.querySelector<HTMLElement>(selector)!;
        const bottom = root.getBoundingClientRect().bottom;
        const below = [...document.querySelectorAll<HTMLElement>('#panelsGrid > .panel-deferred-shell')]
          .map((shell) => ({ key: shell.dataset.panel!, gap: shell.getBoundingClientRect().top - bottom }))
          .filter(({ gap }) => gap > 1)
          .sort((a, b) => a.gap - b.gap);
        const mounted = document.querySelectorAll('#panelsGrid > .panel:not(.panel-deferred-shell, .hidden)').length;
        // Bring the nearest one to 200px below the fold, still out of sight.
        const target = below[0];
        if (target) root.scrollTop = Math.max(1, target.gap - 200);
        return { key: target?.key, mounted };
      }, scroller);
      expect(next.mounted, 'start-up mounts its budget and nothing more').toBe(INITIAL_PANEL_MOUNT_BUDGET_DESKTOP);
      expect(next.key, 'a panel is waiting below the fold').toBeTruthy();

      const panel = page.locator(`#panelsGrid > [data-panel="${next.key}"]`);
      await expect(panel).not.toHaveClass(/panel-deferred-shell/, { timeout: 15_000 });
      const gap = await panel.evaluate((element, selector) => (
        element.getBoundingClientRect().top - document.querySelector(selector)!.getBoundingClientRect().bottom
      ), scroller);
      expect(gap, 'the panel mounted before any of it was on screen').toBeGreaterThan(0);
    });
  }
});

test.describe('panel code that fails to download (#13058)', () => {
  for (const viewport of [{ width: 1280, height: 720 }, { width: 390, height: 844 }]) {
    test(`offline, a panel that never loaded keeps the dashboard and loads later at ${viewport.width}px`, async ({ context, page }) => {
      await page.setViewportSize(viewport);
      await installBootstrapAccounting(page);
      await seedAnonymousDashboard(page, 'full');
      await waitForStartup(page);
      await settleAfterInitialFanout(page);

      let navigations = 0;
      page.on('request', (request) => {
        if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigations += 1;
      });
      await context.setOffline(true);
      const shell = page.locator('#panelsGrid > .panel-deferred-shell:not(.hidden)').last();
      const key = await shell.getAttribute('data-panel');
      await shell.scrollIntoViewIfNeeded();

      const panel = page.locator(`#panelsGrid > [data-panel="${key}"]`);
      const failed = panel.locator('.panel-error-state');
      await expect.poll(async () => {
        if (navigations > 0) return 'page reloaded';
        return await failed.isVisible() ? 'panel waits' : 'panel loading';
      }).toBe('panel waits');

      await context.setOffline(false);
      await expect(panel).not.toHaveClass(/panel-deferred-shell/);
      expect(navigations, 'the page did not reload').toBe(0);
    });
  }
});
