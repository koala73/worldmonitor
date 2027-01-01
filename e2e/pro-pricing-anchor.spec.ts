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
    const pathname = url.pathname === '/' ? '/pro/welcome.html' : url.pathname === '/pro' ? '/pro/index.html' : url.pathname;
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

test('an unavailable chat bundle still lets a buyer reach pricing', async ({ page }) => {
  await serveBuiltPro(page);
  let requests = 0;
  await page.route('**/PricingConversation-*.js', route => {
    requests++;
    return route.abort();
  });
  await page.goto(ORIGIN + '/pro');
  const launcher = page.getByRole('button', { name: 'Ask about pricing' });
  await expect(launcher).toBeVisible();
  expect(requests).toBe(0);
  await launcher.click();
  const dialog = page.getByRole('dialog', { name: 'Pricing assistant' });
  await dialog.getByRole('link', { name: 'Compare plans' }).click({ timeout: 5000 });
  await expect(dialog).toBeHidden();
  await expect(page.locator('#pricing')).toBeInViewport();
});

test('pricing chat keeps the selected plan across a general billing question', async ({ page }) => {
  await serveBuiltPro(page);
  await page.goto(ORIGIN + '/pro#pricing');
  await page.getByRole('button', { name: 'Ask about pricing' }).click();
  const chat = page.getByRole('dialog', { name: 'Pricing assistant' });
  const input = chat.getByRole('textbox');
  for (const question of ['Pro Business pricing?', 'Can I cancel?', 'And annually?']) {
    await input.fill(question);
    await input.press('Enter');
  }
  await expect(chat.getByRole('log')).toContainText('Cancel anytime');
  await expect(chat.getByRole('link').last()).toHaveAttribute('href', '/pro?billing=annual&review=proBusiness');
});

test('pricing chat leaves the rightmost checkout button clickable on a small laptop', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await serveBuiltPro(page);
  await page.goto(ORIGIN + '/pro#pricing');
  await expectPricingInView(page);
  const checkout = page.locator('#plan-apiBusiness button');
  await expect(checkout).toBeInViewport();
  expect(await checkout.evaluate(button => {
    const rect = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  })).toBe(true);
});

for (const [path, width] of [['/', 390], ['/pro#pricing', 1440]] as const) {
  test(`public pricing chat on ${path} answers before sign-in`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await serveBuiltPro(page);
    const requests: string[] = [];
    page.on('request', request => {
      // The welcome page sends its own session beacon during hydration.
      const url = new URL(request.url());
      if (url.href.includes('buyer-test') || request.postData()?.includes('buyer-test')
        || (request.method() === 'POST' && url.pathname !== '/api/wm-session')) requests.push(url.href);
    });
    await page.goto(ORIGIN + path);
    const launcher = page.getByRole('button', { name: 'Ask about pricing' });
    await launcher.click({ timeout: 6000 });
    const chat = page.getByRole('dialog', { name: 'Pricing assistant' });
    const input = chat.getByRole('textbox');
    await expect(input).toBeFocused();
    await chat.getByRole('button', { name: 'What does Pro cost?' }).click();
    await expect(chat.getByRole('log')).toContainText('$39.99');
    await input.fill('And annually? buyer-test');
    await input.press('Enter');
    await expect(chat.getByRole('log')).toContainText('$239.00/year');
    const annual = chat.getByRole('link', { name: 'Review Pro annually' }).last();
    await expect(annual).toHaveAttribute('href', '/pro?billing=annual&review=pro');
    await expect(annual).toBeInViewport();
    expect(await chat.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.keyboard.press('Escape');
    await expect(launcher).toBeFocused();
    expect(requests).toEqual([]);
    await launcher.click();
    await annual.click();
    await expect(page).toHaveURL(ORIGIN + '/pro?billing=annual&review=pro');
    await expect(chat).toBeHidden();
    await expect(page.getByRole('heading', { name: 'Review your plan' })).toBeInViewport();
  });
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
    await expect(link).toHaveAttribute('href', '/pro?billing=annual&review=pro');
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await link.click();
    await expect(link).toHaveText('Link copied');
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toBe(ORIGIN + '/pro?billing=annual&review=pro');
    await page.goto(copied);
    const order = page.getByRole('main');
    await expect(order.getByRole('heading', { name: 'Review your plan' })).toBeVisible();
    await expect(page.locator('#pricing')).toHaveCount(0);
    await expect(order).toContainText('Personal license');
    await expect(order).toContainText('$239');
    await expect(order.locator('[data-checkout-consent] a')).toHaveCount(2);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(order.getByRole('button', { name: 'Continue to checkout' })).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await order.getByRole('button', { name: 'Continue to checkout' }).click();
    const review = page.getByRole('dialog', { name: 'Continue to checkout' });
    await expect(review).toContainText('Pro · $239/yr USD');
    await review.getByRole('button', { name: 'Cancel' }).click();
    await expect(review).toHaveCount(0);

    await order.getByRole('radio', { name: /Monthly/ }).check();
    await expect(page).toHaveURL(ORIGIN + '/pro?billing=monthly&review=pro');
    await order.getByRole('button', { name: 'Continue to checkout' }).click();
    await expect(review).toContainText('Pro · $39.99/mo USD');
    await review.getByRole('button', { name: /Create account/ }).click();
    const catalog = JSON.parse(readFileSync(resolve(repoRoot, 'pro-test/src/generated/tiers.json'), 'utf8'));
    const pro = catalog.find((tier: { localeKey: string }) => tier.localeKey === 'pro');
    await expect(page.locator('body')).toHaveAttribute('data-signup-product', pro.monthlyProductId);
    await page.goto(copied);
    await page.getByRole('link', { name: 'Compare plans' }).click();
    await expect(page).toHaveURL(ORIGIN + '/pro?billing=annual#plan-pro');
    await expect(card.getByRole('heading')).toBeInViewport();
    await expect(card).toHaveAttribute('aria-current', 'true');
    await expect(card.locator('[data-price-amount]')).toHaveText('$239');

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
    const apiTier = catalog.find((tier: { localeKey: string }) => tier.localeKey === 'api');
    await expect(page.locator('body')).toHaveAttribute('data-signup-product', apiTier.annualProductId);
    expect(checkoutRequests).toEqual([]);
  });
}

test('a checkout retry keeps the mission after a signed-out return clears the URL', async ({ page }) => {
  await serveBuiltPro(page);
  await page.addInitScript(() => {
    Object.assign(window, {
      Clerk: {
        user: null, load: async () => {}, addListener: () => () => {},
        openSignUp: ({ forceRedirectUrl }: { forceRedirectUrl: string }) => {
          document.body.dataset.retryUrl = forceRedirectUrl;
        },
      },
      __internal_ClerkUICtor: class {},
    });
  });
  await page.goto(ORIGIN + '/pro?wm_checkout_product=pro_monthly&wm_checkout_mission=crisis-desk&wm_checkout_panel=cii#pricing');
  await expect(page).toHaveURL(ORIGIN + '/pro#pricing');
  await page.locator('#plan-pro').getByRole('button', { name: 'Get Started' }).click();
  await page.getByRole('dialog').getByRole('button', { name: /Create account/ }).click();
  await expect(page.locator('body')).toHaveAttribute('data-retry-url', /wm_checkout_mission=crisis-desk/);
  await expect(page.locator('body')).toHaveAttribute('data-retry-url', /wm_checkout_panel=cii/);
});

test('a review visit keeps its plan and attribution through compare and sign-in', async ({ page }) => {
  await serveBuiltPro(page);
  await page.addInitScript(() => {
    Object.assign(window, {
      Clerk: {
        user: null, load: async () => {}, addListener: () => () => {},
        openSignUp: ({ forceRedirectUrl }: { forceRedirectUrl: string }) => {
          document.body.dataset.returnUrl = forceRedirectUrl;
        },
      },
      __internal_ClerkUICtor: class {},
    });
  });
  const visit = {
    ref: 'partner1', utm_campaign: 'mcp-paid-funnel', wm_checkout_mission: 'crisis-desk', wm_checkout_panel: 'cii',
    wm_checkout_handoff: 'desktop', wm_checkout_account: 'unknown',
  };
  const oneUse = { wm_checkout_product: 'other', wm_checkout_discount: 'PASTED', wm_checkout_ref: 'pasted' };
  await page.goto(`${ORIGIN}/pro?${new URLSearchParams({ billing: 'annual', review: 'pro', ...visit, ...oneUse })}`);

  const compare = new URL((await page.getByRole('link', { name: 'Compare plans' }).getAttribute('href'))!, ORIGIN);
  expect(Object.fromEntries(compare.searchParams)).toEqual({ billing: 'annual', ...visit });
  expect(compare.hash).toBe('#plan-pro');

  // The chosen period must be outlined; /pro's inline critical CSS outranks plain border utilities.
  const option = (name: RegExp) => page.locator('label', { has: page.getByRole('radio', { name }) });
  const green = 'rgb(74, 222, 128)';
  await expect(option(/Annual/)).toHaveCSS('border-top-color', green);
  await expect(option(/Monthly/)).not.toHaveCSS('border-top-color', green);

  await page.getByRole('button', { name: 'Continue to checkout' }).click();
  await page.getByRole('dialog').getByRole('button', { name: /Create account/ }).click();
  await expect(page.locator('body')).toHaveAttribute('data-return-url', /wm_checkout_product=/);
  const returnUrl = new URL((await page.locator('body').getAttribute('data-return-url'))!);
  const catalog = JSON.parse(readFileSync(resolve(repoRoot, 'pro-test/src/generated/tiers.json'), 'utf8'));
  const pro = catalog.find((tier: { localeKey: string }) => tier.localeKey === 'pro');
  expect(Object.fromEntries(returnUrl.searchParams)).toMatchObject({
    ...visit, wm_checkout_product: pro.annualProductId, wm_checkout_ref: visit.ref,
  });
  expect(returnUrl.searchParams.has('review')).toBe(false);
  expect(returnUrl.searchParams.has('wm_checkout_discount')).toBe(false);

  // Clerk came back without a session, so checkout cannot resume. The buyer must see the plan to retry.
  await page.goto(returnUrl.href);
  const card = page.locator('#plan-pro');
  await expect(card.getByRole('heading')).toBeInViewport();
  await expect(card.locator('[data-price-amount]')).toHaveText('$239');
});

test('review keeps the live catalog and locale when billing changes', async ({ page }) => {
  await serveBuiltPro(page);
  const tiers = JSON.parse(readFileSync(resolve(repoRoot, 'pro-test/src/generated/tiers.json'), 'utf8'));
  const tier = tiers.find((item: { localeKey: string }) => item.localeKey === 'proBusiness');
  let loads = 0;
  await page.route('**/product-catalog', route => {
    loads++;
    return route.fulfill({ json: { tiers: [{ ...tier, monthlyPrice: 52, annualPrice: 512 }] } });
  });
  await page.goto(ORIGIN + '/pro?billing=annual&review=proBusiness&lang=fr');
  await expect(page.getByRole('heading', { name: 'Vérifiez votre forfait' })).toBeVisible();
  await expect(page.getByRole('main')).toContainText('$512');
  const initialLoads = loads;
  await page.getByRole('radio', { name: /52/ }).check();
  await expect(page).toHaveURL(ORIGIN + '/pro?billing=monthly&review=proBusiness&lang=fr');
  expect(loads).toBe(initialLoads);
  await page.getByRole('link', { name: 'Comparer les forfaits' }).click();
  await expect(page).toHaveURL(ORIGIN + '/pro?billing=monthly&lang=fr#plan-proBusiness');
  await expect(page.locator('#pricing')).toContainText('Combien coûte World Monitor');
  await page.route('**/product-catalog', route => route.fulfill({ json: { tiers: [{ ...tier, annualProductId: null }] } }));
  await page.goto(ORIGIN + '/pro?billing=annual&review=proBusiness&lang=fr&wm_checkout_product=other');
  await expect(page.getByRole('link', { name: 'Comparer les forfaits' })).toHaveAttribute('href', '/pro?lang=fr#pricing');
  await expect(page.getByRole('button')).toHaveCount(0);
  await page.route('**/product-catalog', route => route.fulfill({ json: { tiers: [] } }));
  await page.goto(ORIGIN + '/pro?billing=monthly&review=pro');
  await expect(page.getByRole('link', { name: 'Compare plans' })).toHaveAttribute('href', '/pro#pricing');
  await expect(page.getByRole('button')).toHaveCount(0);
});

test('review rejects ambiguous or unavailable plans and never resumes a pasted checkout', async ({ page }) => {
  await serveBuiltPro(page);
  await page.addInitScript(() => {
    Object.assign(window, {
      Clerk: { user: null, load: async () => { document.body.dataset.auth = 'started'; } },
      __internal_ClerkUICtor: class {},
    });
  });
  for (const query of ['review=free&billing=monthly', 'review=enterprise&billing=annual',
    'review=pro&review=api&billing=annual', 'review=pro&billing=monthly&billing=annual',
    'review=api', 'review=unknown&billing=annual']) {
    await page.goto(ORIGIN + '/pro?' + query);
    await expect(page.getByRole('link', { name: 'Compare plans' })).toHaveAttribute('href', '/pro#pricing');
    await expect(page.getByRole('button', { name: 'Continue to checkout' })).toHaveCount(0);
  }
  await page.goto(ORIGIN + '/pro?billing=annual&review=api&price=1&wm_checkout_product=other');
  await expect(page.getByRole('main')).toContainText('API Starter');
  await expect(page.getByRole('main')).toContainText('$899.99');
  await expect(page.locator('body')).not.toHaveAttribute('data-auth', 'started');
});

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
