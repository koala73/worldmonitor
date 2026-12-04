import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

// /pro and the Enterprise view (/pro#enterprise-contact) share one prerendered
// index.html, so its unlayered hero critical CSS stays in force after React
// swaps to the Enterprise page. Keyed on `main>section:first-child`, it took
// the Enterprise hero's content column out of flow and clipped the subtitle
// and CTA below the section's overflow:hidden edge (#11560, finding 2).
//
// This drives the built bundle, like pro-pricing-anchor.spec.ts.

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'https://pro-enterprise-hero.test';
const PRO_INDEX = 'public/pro/index.html';

async function serveBuiltPro(page: Page) {
  expect(
    existsSync(resolve(repoRoot, PRO_INDEX)),
    `${PRO_INDEX} is missing. Run \`npm run build:pro\` first.`,
  ).toBe(true);

  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    const pathname = url.pathname === '/pro' ? '/pro/index.html' : url.pathname;
    const path = resolve(repoRoot, 'public', pathname.replace(/^\//, ''));
    if (!existsSync(path)) return route.abort();
    return route.fulfill({ path });
  });
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`Enterprise hero shows its whole subtitle and CTA at ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await serveBuiltPro(page);
    await page.goto(`${ORIGIN}/pro#enterprise-contact`);

    const hero = page.locator('main > section').first();
    const subtitle = hero.locator('h2 + p');
    const cta = hero.locator('[data-umami-event-target="pro-enterprise-hero-talk"]');
    await expect(subtitle).toBeVisible();
    await expect(cta).toBeVisible();

    const box = (selector: string) => page.evaluate((sel) => {
      const { top, bottom } = document.querySelector(sel)!.getBoundingClientRect();
      return { top, bottom };
    }, selector);
    const section = await box('main > section');
    for (const sel of ['main > section h2 + p', 'main > section [data-umami-event-target="pro-enterprise-hero-talk"]']) {
      const inner = await box(sel);
      expect(inner.bottom, `${sel} must end inside the hero section`).toBeLessThanOrEqual(section.bottom);
      expect(inner.top, `${sel} must start inside the hero section`).toBeGreaterThanOrEqual(section.top);
    }
  });
}
