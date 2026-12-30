import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';

// Every dashboard "Upgrade to Pro" CTA links to /pro#pricing (#10171). The
// pricing section is React-only markup, absent from the prerendered /pro
// HTML, so the browser's native fragment scroll can run before the target
// exists and leave the buyer at the top of a ~20,000px page. In production a
// click from the dashboard landed at scrollY 0 with #pricing 9,706px below.
//
// This drives the built bundle, like pro-mobile-overflow.spec.ts.

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'https://pro-pricing-anchor.test';
const PRO_INDEX = 'public/pro/index.html';
const FROM_PAGE = '/__from-dashboard.html';

async function serveBuiltPro(page: Page) {
  expect(
    existsSync(resolve(repoRoot, PRO_INDEX)),
    `${PRO_INDEX} is missing. Run \`npm run build:pro\` first.`,
  ).toBe(true);

  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== ORIGIN) return route.abort();
    if (url.pathname === FROM_PAGE) {
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><a id="upgrade" href="/pro#pricing">Upgrade to Pro</a>',
      });
    }
    const pathname = url.pathname === '/pro' ? '/pro/index.html' : url.pathname;
    const path = resolve(repoRoot, 'public', pathname.replace(/^\//, ''));
    if (!existsSync(path)) return route.abort();
    return route.fulfill({ path });
  });
}

async function expectPricingInView(page: Page) {
  const pricing = page.locator('section#pricing');
  await expect(pricing).toBeAttached();
  // Poll: the fix scrolls once the section mounts, which can follow `load`.
  await expect
    .poll(async () => pricing.evaluate((el) => Math.round(el.getBoundingClientRect().top)), {
      message: '#pricing should be scrolled to the top of the viewport',
      timeout: 5_000,
    })
    .toBeLessThanOrEqual(80);
  // Late layout above the section (images, fonts) must not push it away again.
  // Wait for fonts and non-lazy images instead of `networkidle`, which can hang
  // for the full test timeout on background or aborted requests (#12068).
  await page.evaluate(async () => {
    await document.fonts.ready;
    const eagerImages = Array.from(document.images).filter((img) => img.loading !== 'lazy' && !img.complete);
    if (eagerImages.length > 0) {
      await Promise.race([
        Promise.all(
          eagerImages.map(
            (img) =>
              new Promise<void>((resolve) => {
                img.addEventListener('load', () => resolve(), { once: true });
                img.addEventListener('error', () => resolve(), { once: true });
              }),
          ),
        ),
        new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
      ]);
    }
  });
  await page.waitForTimeout(1_000);
  const top = await pricing.evaluate((el) => el.getBoundingClientRect().top);
  expect(top, '#pricing drifted after the page settled').toBeGreaterThanOrEqual(-80);
  expect(top, '#pricing drifted after the page settled').toBeLessThanOrEqual(80);
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`reactivation keeps the requested period at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await serveBuiltPro(page);
    for (const plan of ['pro_monthly', 'api_starter']) {
      await page.goto(`${ORIGIN}/pro?wm_reactivate_plan=${plan}#pricing`);
      await expect(page.locator('#plan-pro [data-price-amount]')).toHaveText('$39.99');
      await expect(page.locator('#plan-pro')).not.toContainText('Save 50%');
    }
    await page.goto(`${ORIGIN}/pro?wm_reactivate_plan=pro_annual#pricing`);
    await expect(page.locator('#plan-pro [data-price-amount]')).toHaveText('$239');
  });

  test(`a shared plan opens for review before sign-in at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await serveBuiltPro(page);
    await page.addInitScript(() => {
      Object.assign(window, {
        Clerk: {
          user: null, load: async () => {}, addListener: () => () => {},
          openSignUp: ({ forceRedirectUrl }: { forceRedirectUrl: string }) => {
            document.body.dataset.signupProduct = new URL(forceRedirectUrl).searchParams.get('wm_checkout_product') ?? '';
          },
        },
        __internal_ClerkUICtor: class {},
      });
    });
    const checkoutRequests: string[] = [];
    page.on('request', req => {
      if (req.method() === 'POST' && req.url().includes('checkout')) checkoutRequests.push(req.url());
    });
    await page.goto(`${ORIGIN}/pro?ref=example&discount=private#pricing`);
    await expect(page.locator('#plan-pro')).toContainText('$19.92/mo');
    await expect(page.locator('#plan-pro')).toContainText('Save 50%');
    for (const key of ['proBusiness', 'api', 'apiBusiness']) {
      await expect(page.locator('#plan-' + key)).toContainText('Save 25%');
    }
    const card = page.locator('#plan-pro');
    const link = card.getByRole('link', { name: 'Copy plan link · Pro', exact: true });
    await expect(link).toHaveAttribute('href', '/pro?billing=annual#plan-pro');
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await link.click();
    await expect(link).toHaveText('Link copied');
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toBe(ORIGIN + '/pro?billing=annual#plan-pro');
    await page.goto(copied);
    await expect(card.getByRole('heading')).toBeInViewport();
    await expect(card).toHaveAttribute('aria-current', 'true');
    await expect(card.locator('[data-price-amount]')).toHaveText('$239');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await card.getByRole('button', { name: 'Get Started' }).click();
    const review = page.getByRole('dialog', { name: 'Continue to checkout' });
    await expect(review).toContainText('Pro · $239/yr USD');
    await review.getByRole('button', { name: 'Cancel' }).click();
    await expect(review).toHaveCount(0);

    // Only the fragment changes. A manual choice on Pro must not override
    // the annual API Starter link opened in the same document.
    await page.locator('#pricing').getByRole('button', { name: 'Monthly' }).click();
    const api = page.locator('#plan-api');
    await expect(api.locator('[data-price-amount]')).toHaveText('$99.99');
    await page.goto(`${ORIGIN}/pro?billing=annual#plan-api`);
    await expect(api.locator('[data-price-amount]')).toHaveText('$899.99');
    await expect(api).toHaveAttribute('aria-current', 'true');
    await expect(card).not.toHaveAttribute('aria-current', 'true');
    await api.getByRole('button', { name: 'Get Started' }).click();
    await expect(review).toContainText('API Starter · $899.99/yr USD');
    await review.getByRole('button', { name: /Create account/ }).click();
    const tiers = JSON.parse(readFileSync(resolve(repoRoot, 'pro-test/src/generated/tiers.json'), 'utf8'));
    const apiTier = tiers.find((tier: { localeKey: string }) => tier.localeKey === 'api');
    await expect(page.locator('body')).toHaveAttribute('data-signup-product', apiTier.annualProductId);
    expect(checkoutRequests).toEqual([]);
  });
}

test.describe('/pro#pricing lands on the pricing section', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('direct load', async ({ page }) => {
    await serveBuiltPro(page);
    await page.goto(`${ORIGIN}/pro#pricing`, { waitUntil: 'load' });
    await expectPricingInView(page);
  });

  test('link click from another page (the dashboard CTA path)', async ({ page }) => {
    await serveBuiltPro(page);
    await page.goto(`${ORIGIN}${FROM_PAGE}`);
    await page.click('#upgrade');
    await page.waitForURL(`${ORIGIN}/pro#pricing`);
    await expectPricingInView(page);
  });

  // The nav's "Free" link and any saved links pointed at #tiers, a Plans
  // section without prices that was removed (audit item 5). The legacy
  // fragment must still land on the price cards, not at the top.
  test('a legacy /pro#tiers link lands on the pricing section', async ({ page }) => {
    await serveBuiltPro(page);
    await page.goto(`${ORIGIN}/pro#tiers`, { waitUntil: 'load' });
    await expectPricingInView(page);
  });

  test('#tiers set after mount (history, same-page link) lands on the pricing section', async ({ page }) => {
    await serveBuiltPro(page);
    await page.goto(`${ORIGIN}/pro`, { waitUntil: 'load' });
    await expect(page.locator('section#pricing')).toBeAttached();
    await page.evaluate(() => { window.location.hash = '#tiers'; });
    await expectPricingInView(page);
  });

  // From the Enterprise view the home page, and its price cards, render only
  // after the hash change, so the scroll has to wait for that render.
  for (const hash of ['#tiers', '#pricing']) {
    test(`${hash} from the Enterprise view lands on the pricing section`, async ({ page }) => {
      await serveBuiltPro(page);
      await page.goto(`${ORIGIN}/pro#enterprise`, { waitUntil: 'load' });
      await expect(page.locator('section#pricing')).toHaveCount(0);
      await page.evaluate((next) => { window.location.hash = next; }, hash);
      await expectPricingInView(page);
    });
  }

  // Pricing now appears once, so this section must keep every plan: the five
  // self-serve cards, then the Enterprise band. External requests are
  // aborted, so it renders the committed catalog.
  test('the pricing section renders every plan', async ({ page }) => {
    const catalog = JSON.parse(readFileSync(resolve(repoRoot, 'pro-test/src/generated/tiers.json'), 'utf8')) as Array<{ name: string }>;
    const names = catalog.map((tier) => tier.name);
    expect(names).toEqual(['Free', 'Pro', 'Pro Business', 'API Starter', 'API Business', 'Enterprise']);
    await serveBuiltPro(page);
    await page.goto(`${ORIGIN}/pro#pricing`, { waitUntil: 'load' });
    const titles = page.locator('section#pricing h3');
    await expect(titles).toHaveText(names);
    for (let i = 0; i < names.length; i += 1) await expect(titles.nth(i)).toBeVisible();
  });

  test('a plain /pro load stays at the top', async ({ page }) => {
    await serveBuiltPro(page);
    await page.goto(`${ORIGIN}/pro`, { waitUntil: 'load' });
    await expect(page.locator('section#pricing')).toBeAttached();
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
  });
});

test.describe('/pro#pricing lands on the pricing section on a phone', () => {
  // isMobile applies the viewport meta tag and mobile scaling, which a
  // resized desktop context never does (see pro-mobile-overflow.spec.ts).
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('link tap from another page', async ({ page }) => {
    await serveBuiltPro(page);
    await page.goto(`${ORIGIN}${FROM_PAGE}`);
    await page.tap('#upgrade');
    await page.waitForURL(`${ORIGIN}/pro#pricing`);
    await expectPricingInView(page);
  });
});
