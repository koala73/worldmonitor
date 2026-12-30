import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

// At 1440x900 the API Business price broke inside the number ("$2699.9" over
// "9 /yr"), its monthly "/mo" dropped to its own line, Enterprise's
// "tailored to you" left "you" alone, and the MOST POPULAR pill wrapped
// (#11560 finding 1). Every price must stay whole, with its suffix on the
// same line, in every pricing layout.
//
// This drives the built bundle, like pro-pricing-anchor.spec.ts.

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'https://pro-pricing-price-fit.test';
const PRO_INDEX = 'public/pro/index.html';
const VIEWPORTS = [
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1024, height: 768 },
  { width: 1280, height: 800 },
  { width: 1440, height: 900 },
  { width: 1920, height: 1080 },
];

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

async function priceWrapProblems(page: Page): Promise<string[]> {
  return page.locator('#pricing').evaluate((section) => {
    const problems: string[] = [];
    const textLineCount = (el: Element) => {
      const tops = new Set<number>();
      for (const node of el.childNodes) {
        if (node.nodeType !== Node.TEXT_NODE || !node.textContent?.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const rect of range.getClientRects()) tops.add(Math.round(rect.top));
      }
      return tops.size;
    };
    for (const card of section.querySelectorAll<HTMLElement>('[id^="plan-"]')) {
      const amount = card.querySelector('[data-price-amount]');
      const suffix = amount?.nextElementSibling;
      if (!amount || !suffix) {
        problems.push(`${card.id}: price not found`);
        continue;
      }
      const amountBox = amount.getBoundingClientRect();
      if (amount.getClientRects().length > 1) problems.push(`${card.id}: "${amount.textContent}" breaks across lines`);
      if (suffix.getClientRects().length > 1) problems.push(`${card.id}: "${suffix.textContent}" breaks across lines`);
      if (suffix.getBoundingClientRect().top >= amountBox.bottom - 2) {
        problems.push(`${card.id}: "${suffix.textContent}" drops below "${amount.textContent}"`);
      }
      if (suffix.getBoundingClientRect().right > card.getBoundingClientRect().right) problems.push(`${card.id}: price overflows the card`);
      const pill = card.querySelector('[data-most-popular]');
      if (pill && textLineCount(pill) > 1) problems.push(`${card.id}: "${pill.textContent}" pill wraps`);
    }
    return problems;
  });
}

for (const viewport of VIEWPORTS) {
  test.describe(`/pro#pricing prices at ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    test('each price, suffix and the MOST POPULAR pill stay on one line', async ({ page }) => {
      await serveBuiltPro(page);
      await page.goto(`${ORIGIN}/pro#pricing`, { waitUntil: 'load' });
      await page.waitForLoadState('networkidle');
      await page.locator('#pricing button', { hasText: /^annual/i }).click();
      await expect(page.locator('#plan-apiBusiness [data-price-amount]')).toHaveText('$2699.99');
      expect(await priceWrapProblems(page), 'annual billing').toEqual([]);

      await page.locator('#pricing button', { hasText: /^monthly$/i }).click();
      await expect(page.locator('#plan-apiBusiness [data-price-amount]')).toHaveText('$299.99');
      expect(await priceWrapProblems(page), 'monthly billing').toEqual([]);
    });
  });
}
