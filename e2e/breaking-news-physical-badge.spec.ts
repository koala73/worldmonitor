import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

type HarnessWindow = Window & {
  __breakingNewsBannerHarness?: {
    ready: boolean;
    layout: 'overlay' | 'in-flow';
  };
  __revealPanelCount?: number;
};

interface MockAlertSeed {
  readonly id: string;
  readonly headline: string;
  readonly source: string;
  readonly threatLevel: 'critical' | 'high';
  readonly lat?: number;
  readonly lon?: number;
  readonly physicalLookup?: boolean;
}

function buildMockPhysicalPayload(claim: string): Record<string, unknown> {
  if (claim.includes('Bandar Abbas')) {
    return {
      physicalState: 'sensor-corroborated',
      observations: [{ modality: 'thermal', state: 'corroborated' }],
      mediaOrigins: [],
      verdictTrace: { finalState: 'sensor-corroborated' },
      degraded: false,
      caveat: 'Test physical corroboration summary',
      generatedAtMs: Date.UTC(2026, 11, 4, 12, 0, 0),
    };
  }
  if (claim.includes('Tanker blast video')) {
    return {
      physicalState: 'contested-or-recycled',
      observations: [{ modality: 'maritime', state: 'corroborated' }],
      mediaOrigins: [],
      verdictTrace: { finalState: 'contested-or-recycled' },
      degraded: false,
      caveat: 'Test recycled media override summary',
      generatedAtMs: Date.UTC(2026, 11, 4, 12, 0, 0),
    };
  }
  if (claim.includes('refinery yard')) {
    return {
      physicalState: 'observed-quiet',
      observations: [{ modality: 'thermal', state: 'quiet' }],
      mediaOrigins: [],
      verdictTrace: { finalState: 'observed-quiet' },
      degraded: false,
      caveat: 'Test observed quiet summary',
      generatedAtMs: Date.UTC(2026, 11, 4, 12, 0, 0),
    };
  }
  if (claim.includes('airfield radar')) {
    return {
      physicalState: 'media-only-unconfirmed',
      observations: [],
      mediaOrigins: [],
      verdictTrace: { finalState: 'media-only-unconfirmed' },
      degraded: false,
      caveat: 'Test media-only summary',
      generatedAtMs: Date.UTC(2026, 11, 4, 12, 0, 0),
    };
  }
  if (claim.includes('Cloud deck')) {
    return {
      physicalState: 'sensors-blind',
      observations: [{ modality: 'orbital', state: 'blind' }],
      mediaOrigins: [],
      verdictTrace: { finalState: 'sensors-blind' },
      degraded: false,
      caveat: 'Test sensors blind summary',
      generatedAtMs: Date.UTC(2026, 11, 4, 12, 0, 0),
    };
  }
  return {
    physicalState: 'unavailable',
    observations: [],
    mediaOrigins: [],
    verdictTrace: { finalState: 'unavailable' },
    degraded: true,
    caveat: 'Test unavailable summary',
    generatedAtMs: Date.UTC(2026, 11, 4, 12, 0, 0),
  };
}

async function setupBannerHarness(
  page: Page,
  viewport: { width: number; height: number },
  theme: 'dark' | 'light',
): Promise<Array<{ claim?: string; lat?: number; lon?: number }>> {
  const capturedRequests: Array<{ claim?: string; lat?: number; lon?: number }> = [];

  await page.route('**/api/news/v1/verify-claim-physical', async (route) => {
    const body = (route.request().postDataJSON() ?? {}) as {
      claim?: string;
      lat?: number;
      lon?: number;
    };
    capturedRequests.push(body);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(buildMockPhysicalPayload(String(body.claim ?? ''))),
    });
  });

  await page.setViewportSize(viewport);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/tests/breaking-news-banner-harness.html');
  await expect
    .poll(async () => {
      return await page.evaluate(() => {
        const w = window as HarnessWindow;
        return Boolean(w.__breakingNewsBannerHarness?.ready);
      });
    }, { timeout: 45_000 })
    .toBe(true);

  await page.evaluate((nextTheme) => {
    document.documentElement.dataset.theme = nextTheme;
  }, theme);

  // Dismiss initial sample alerts so the banner starts with empty slots before test dispatches.
  const dismissButtons = page.locator('.breaking-news-container .breaking-alert-dismiss');
  while ((await dismissButtons.count()) > 0) {
    await dismissButtons.first().click();
  }
  await expect(page.locator('.breaking-news-container .breaking-alert')).toHaveCount(0);

  return capturedRequests;
}

async function dispatchBreakingAlert(page: Page, alert: MockAlertSeed): Promise<void> {
  await page.evaluate((payload) => {
    document.dispatchEvent(
      new CustomEvent('wm:breaking-news', {
        detail: {
          id: payload.id,
          headline: payload.headline,
          source: payload.source,
          threatLevel: payload.threatLevel,
          timestamp: new Date(Date.UTC(2026, 11, 4, 12, 0, 0)),
          origin: 'rss_alert',
          corroboration: { state: 'corroborated', publishers: 2 },
          ...(payload.lat !== undefined ? { lat: payload.lat } : {}),
          ...(payload.lon !== undefined ? { lon: payload.lon } : {}),
          ...(payload.physicalLookup ? { physicalLookup: true } : {}),
        },
      }),
    );
  }, alert);
}

async function maybeSaveScreenshot(page: Page, filename: string): Promise<void> {
  const outputDir = process.env.WM_PHYSICAL_BADGE_SCREENSHOT_DIR;
  if (!outputDir) return;
  mkdirSync(outputDir, { recursive: true });
  await page.screenshot({
    path: resolve(outputDir, filename),
    fullPage: false,
    animations: 'disabled',
  });
}

test.describe('breaking-news physical corroboration badges (#11766)', () => {
  test('desktop dark renders physical verdict badges, deep links, click isolation, hides unavailable, and passes contrast', async ({
    page,
  }) => {
    const requests = await setupBannerHarness(page, { width: 1280, height: 720 }, 'dark');

    // Critical alerts must be dispatched before high alerts because BreakingNewsBanner evicts high when critical arrives.
    await dispatchBreakingAlert(page, {
      id: 'e2e-corroborated',
      headline: 'Storage depot fire reported near Bandar Abbas',
      source: 'Reuters',
      threatLevel: 'critical',
      lat: 27.18,
      lon: 56.27,
    });
    await dispatchBreakingAlert(page, {
      id: 'e2e-contested',
      headline: 'Tanker blast video circulates online without verified coordinates',
      source: 'Al Jazeera',
      threatLevel: 'critical',
      physicalLookup: true,
    });
    await dispatchBreakingAlert(page, {
      id: 'e2e-quiet',
      headline: 'Thermal pass quiet over refinery yard fire',
      source: 'BBC World',
      threatLevel: 'high',
      lat: 26.56,
      lon: 56.25,
    });

    const banner = page.locator('.breaking-news-container');
    await expect(banner.locator('.breaking-alert')).toHaveCount(3);

    const corroboratedBadge = banner.locator('[data-alert-id="e2e-corroborated"] .physical-corroboration-badge');
    const contestedBadge = banner.locator('[data-alert-id="e2e-contested"] .physical-corroboration-badge');
    const quietBadge = banner.locator('[data-alert-id="e2e-quiet"] .physical-corroboration-badge');

    await expect(corroboratedBadge).toHaveText('Sensor-Corroborated');
    await expect(contestedBadge).toHaveText('Recycled / Contested');
    await expect(quietBadge).toHaveText('Observed Quiet');

    await expect(corroboratedBadge).toHaveAttribute('target', '_blank');
    await expect(corroboratedBadge).toHaveAttribute(
      'href',
      /\/verify\?claim=Storage\+depot\+fire\+reported\+near\+Bandar\+Abbas.*lat=27\.18.*lon=56\.27/,
    );
    await expect(contestedBadge).toHaveAttribute(
      'href',
      '/verify?claim=Tanker+blast+video+circulates+online+without+verified+coordinates&claimed_at=1796385600000',
    );

    const contestedReq = requests.find((r) => String(r.claim).includes('Tanker blast video'));
    expect(contestedReq?.lat).toBeUndefined();
    expect(contestedReq?.lon).toBeUndefined();

    // Prevent navigation in-page to verify badge clicks do not trigger row panel scroll.
    await page.evaluate(() => {
      const w = window as HarnessWindow;
      w.__revealPanelCount = 0;
      window.addEventListener('wm:reveal-panel', () => {
        w.__revealPanelCount = (w.__revealPanelCount ?? 0) + 1;
      });
      for (const anchor of document.querySelectorAll<HTMLAnchorElement>('.physical-corroboration-badge')) {
        anchor.addEventListener('click', (event) => event.preventDefault());
      }
    });

    await corroboratedBadge.click();
    expect(await page.evaluate(() => (window as HarnessWindow).__revealPanelCount)).toBe(0);

    await banner.locator('[data-alert-id="e2e-corroborated"] .breaking-alert-level').click();
    expect(await page.evaluate(() => (window as HarnessWindow).__revealPanelCount)).toBe(1);

    const overflowX = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflowX).toBeLessThanOrEqual(1);

    const accessibility = await new AxeBuilder({ page })
      .include('.breaking-news-container')
      .withRules(['color-contrast'])
      .analyze();
    expect(accessibility.violations).toEqual([]);

    await maybeSaveScreenshot(page, 'breaking-physical-desktop-dark.png');

    // Unavailable responses must finish enrichment without rendering any physical badge.
    await page.locator('.breaking-news-container .breaking-alert-dismiss').first().click();
    await dispatchBreakingAlert(page, {
      id: 'e2e-unavailable',
      headline: 'Feed outage test alert with physicalLookup',
      source: 'Reuters',
      threatLevel: 'critical',
      physicalLookup: true,
    });
    await expect(banner.locator('[data-alert-id="e2e-unavailable"]')).toHaveAttribute(
      'data-physical-enriched',
      'unavailable',
    );
    await expect(
      banner.locator('[data-alert-id="e2e-unavailable"] .physical-corroboration-badge'),
    ).toHaveCount(0);
  });

  test('desktop light passes color-contrast across media-only and blind states without overflow', async ({
    page,
  }) => {
    await setupBannerHarness(page, { width: 1280, height: 720 }, 'light');

    await dispatchBreakingAlert(page, {
      id: 'e2e-light-corroborated',
      headline: 'Storage depot fire reported near Bandar Abbas',
      source: 'Reuters',
      threatLevel: 'critical',
      lat: 27.18,
      lon: 56.27,
    });
    await dispatchBreakingAlert(page, {
      id: 'e2e-light-media-only',
      headline: 'Runway closure report near northern airfield radar',
      source: 'Al Jazeera',
      threatLevel: 'critical',
      physicalLookup: true,
    });
    await dispatchBreakingAlert(page, {
      id: 'e2e-light-blind',
      headline: 'Cloud deck hides perimeter blast zone',
      source: 'BBC World',
      threatLevel: 'high',
      lat: 35.53,
      lon: 35.79,
    });

    const banner = page.locator('.breaking-news-container');
    await expect(
      banner.locator('[data-alert-id="e2e-light-corroborated"] .physical-corroboration-badge'),
    ).toHaveText('Sensor-Corroborated');
    await expect(
      banner.locator('[data-alert-id="e2e-light-media-only"] .physical-corroboration-badge'),
    ).toHaveText('Media-Only (Unconfirmed)');
    await expect(
      banner.locator('[data-alert-id="e2e-light-blind"] .physical-corroboration-badge'),
    ).toHaveText('Sensors Blind');

    const accessibility = await new AxeBuilder({ page })
      .include('.breaking-news-container')
      .withRules(['color-contrast'])
      .analyze();
    expect(accessibility.violations).toEqual([]);

    const overflowX = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflowX).toBeLessThanOrEqual(1);

    await maybeSaveScreenshot(page, 'breaking-physical-desktop-light.png');
  });

  test('mobile dark stacks physical badges cleanly within 390px viewport', async ({ page }) => {
    await setupBannerHarness(page, { width: 390, height: 844 }, 'dark');

    await dispatchBreakingAlert(page, {
      id: 'e2e-mobile-corroborated',
      headline: 'Storage depot fire reported near Bandar Abbas',
      source: 'Reuters',
      threatLevel: 'critical',
      lat: 27.18,
      lon: 56.27,
    });
    await dispatchBreakingAlert(page, {
      id: 'e2e-mobile-contested',
      headline: 'Tanker blast video circulates online without verified coordinates',
      source: 'Al Jazeera',
      threatLevel: 'critical',
      physicalLookup: true,
    });
    await dispatchBreakingAlert(page, {
      id: 'e2e-mobile-quiet',
      headline: 'Thermal pass quiet over refinery yard fire',
      source: 'BBC World',
      threatLevel: 'high',
      lat: 26.56,
      lon: 56.25,
    });

    const banner = page.locator('.breaking-news-container');
    await expect(
      banner.locator('[data-alert-id="e2e-mobile-corroborated"] .physical-corroboration-badge'),
    ).toHaveText('Sensor-Corroborated');
    await expect(
      banner.locator('[data-alert-id="e2e-mobile-contested"] .physical-corroboration-badge'),
    ).toHaveText('Recycled / Contested');
    await expect(
      banner.locator('[data-alert-id="e2e-mobile-quiet"] .physical-corroboration-badge'),
    ).toHaveText('Observed Quiet');

    const overflowX = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflowX).toBeLessThanOrEqual(1);

    for (const badge of await banner.locator('.physical-corroboration-badge').all()) {
      const box = await badge.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    }

    const accessibility = await new AxeBuilder({ page })
      .include('.breaking-news-container')
      .withRules(['color-contrast'])
      .analyze();
    expect(accessibility.violations).toEqual([]);

    await maybeSaveScreenshot(page, 'breaking-physical-mobile-dark.png');
  });
});
