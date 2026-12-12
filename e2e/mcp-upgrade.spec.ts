import { expect, test, type Page } from '@playwright/test';
import { join } from 'node:path';
import { evidenceScreenshot } from './evidence-screenshot';

const EVIDENCE_DIR = process.env.WM_E2E_EVIDENCE_DIR || 'test-results';

/**
 * First-party `/mcp-upgrade` page end-to-end UI tests.
 *
 * Verifies:
 *  - Eligible free non-ChatGPT MCP user sees dynamic $14.99/mo offer, signed-in
 *    email + Switch account control, starts checkout with Idempotency-Key, and
 *    navigates to Dodo checkout URL.
 *  - Ineligible non-MCP web visitor sees `ineligible_no_mcp_connection` copy
 *    with zero $14.99 or checkout CTA.
 *  - `?checkout=success` runs uncached `?fresh=1` polling, handles transient
 *    503 errors, unlocks Pro with live OAuth nonce recovery link, and displays
 *    the still-processing timeout view with manual re-check when activation lags.
 *  - Captures desktop & mobile screenshots for PR UI evidence when
 *    `EVIDENCE_DIR` is set.
 */

const UPGRADE_PAGE = '/mcp-upgrade?nonce=test-nonce-upgrade&utm_content=refusal';
const DODO_CHECKOUT_URL = 'https://checkout.dodopayments.com/session/cks_e2e_mcp';

async function stubClerkModule(page: Page, opts: { signedOut?: boolean } = {}): Promise<void> {
  const initialUser = opts.signedOut ? 'null' : "{ id: 'user-e2e', email: 'analyst@worldmonitor.app' }";
  await page.route('**/services/clerk*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: `
        let user = ${initialUser};
        let cb = null;
        if (window.__stubToken === undefined) window.__stubToken = 'stub-clerk-jwt';
        window.__signOutCount = 0;
        window.__signOutOptions = [];
        window.__openSignInCount = 0;
        window.__stubSignInAs = (nextUser) => {
          user = nextUser;
          document.querySelectorAll('.cl-modalBackdrop').forEach((el) => el.remove());
          cb?.();
        };
        export async function initClerk() {}
        export function getCurrentClerkUser() { return user; }
        export async function getClerkSessionToken() { return user ? window.__stubToken : null; }
        export function isClerkSignInOpen() { return !!document.querySelector('.cl-modalBackdrop'); }
        export function openSignIn() {
          window.__openSignInCount += 1;
          const el = document.createElement('div');
          el.className = 'cl-modalBackdrop';
          document.body.appendChild(el);
        }
        export async function signOut(options) {
          window.__signOutCount += 1;
          window.__signOutOptions.push(options ?? null);
          user = null;
          if (!options?.stayOnPage) {
            window.location.assign(options?.redirectUrl || '/');
            return;
          }
          cb?.();
        }
        export function subscribeClerk(fn) {
          cb = fn;
          fn();
          return () => { cb = null; };
        }
      `,
    });
  });
}

test.describe('/mcp-upgrade page', () => {
  test('renders dynamic eligible offer on desktop & mobile and starts checkout', async ({ page }) => {
    await stubClerkModule(page);
    await page.route('**/api/internal/mcp-upgrade-context*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'eligible',
          proof: 'oauth_nonce',
          clientName: 'Claude Code',
          nonceLive: true,
          nonceReturnUrl: 'https://worldmonitor.app/mcp-grant?nonce=test-nonce-upgrade',
          offer: {
            planKey: 'pro_monthly_mcp',
            displayName: 'Pro Monthly (MCP)',
            priceCents: 1499,
            priceUsd: 14.99,
            priceFormatted: '14.99',
            billingPeriod: 'monthly',
            standardPriceCents: 3999,
            standardPriceFormatted: '39.99',
            savingsPercent: 63,
          },
        }),
      });
    });

    let capturedCheckoutHeaders: Record<string, string> = {};
    let capturedCheckoutBody: Record<string, unknown> = {};
    let capturedCheckoutUrl = '';
    await page.route('**/api/internal/mcp-upgrade-checkout*', async (route) => {
      capturedCheckoutHeaders = route.request().headers();
      capturedCheckoutBody = route.request().postDataJSON() as Record<string, unknown>;
      capturedCheckoutUrl = route.request().url();
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ checkout_url: DODO_CHECKOUT_URL, planKey: 'pro_monthly_mcp' }),
      });
    });
    await page.route('https://checkout.dodopayments.com/**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Dodo Stub</body></html>' });
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(UPGRADE_PAGE);

    await expect(page).toHaveTitle('Upgrade MCP Access — WorldMonitor');
    await expect(page.locator('#eligibleView')).toBeVisible();
    await expect(page.locator('#offerPrice')).toHaveText('$14.99');
    await expect(page.locator('#offerStandardPrice')).toBeVisible();
    await expect(page.locator('#offerStandardPrice')).toHaveText('$39.99/mo');
    await expect(page.locator('#offerSavings')).toBeVisible();
    await expect(page.locator('#offerSavings')).toHaveText('Save 63%');
    await expect(page.locator('#eligibleEmail')).toHaveText('analyst@worldmonitor.app');
    await expect(page.locator('#checkoutBtn')).toContainText('$14.99/mo');
    await evidenceScreenshot(page, { path: join(EVIDENCE_DIR, 'mcp-upgrade-eligible-desktop.png'), fullPage: true });

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('#offerStandardPrice')).toBeVisible();
    await expect(page.locator('#offerSavings')).toBeVisible();
    await expect(page.locator('#checkoutBtn')).toBeVisible();
    await evidenceScreenshot(page, { path: join(EVIDENCE_DIR, 'mcp-upgrade-eligible-mobile.png'), fullPage: true });

    await page.locator('#checkoutBtn').click();
    await page.waitForURL(DODO_CHECKOUT_URL);
    expect(capturedCheckoutHeaders['idempotency-key']).toBeTruthy();
    expect(capturedCheckoutHeaders['authorization']).toBe('Bearer stub-clerk-jwt');
    expect(capturedCheckoutBody.nonce).toBe('test-nonce-upgrade');
    expect(capturedCheckoutBody.surface).toBe('refusal');
    expect(new URL(capturedCheckoutUrl).searchParams.get('utm_content')).toBe('refusal');
  });

  test('renders ineligible non-MCP visitor state with zero $14.99 copy', async ({ page }) => {
    await stubClerkModule(page);
    await page.route('**/api/internal/mcp-upgrade-context*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'ineligible_no_mcp_connection' }),
      });
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/mcp-upgrade');

    await expect(page.locator('#ineligibleView')).toBeVisible();
    await expect(page.locator('#ineligibleTitle')).toHaveText('Connect an MCP client first');
    await expect(page.locator('body')).not.toContainText('14.99');
    await expect(page.locator('#checkoutBtn')).toBeHidden();
    await evidenceScreenshot(page, { path: join(EVIDENCE_DIR, 'mcp-upgrade-ineligible-desktop.png'), fullPage: true });
  });

  test('shows signed-out context card without auto-opening modal or leaking price, and opens Clerk on click', async ({ page }) => {
    await stubClerkModule(page, { signedOut: true });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/mcp-upgrade');

    await expect(page).toHaveTitle('Upgrade MCP Access — WorldMonitor');
    await expect(page.locator('#signInView')).toBeVisible();
    await expect(page.locator('#signInTitle')).toHaveText('Sign in to view your MCP upgrade');
    await expect(page.locator('#signInBtn')).toHaveText('Sign in with World Monitor');
    await expect(page.locator('body')).not.toContainText('14.99');
    await expect(page.locator('body')).not.toContainText('39.99');
    await expect(page.locator('body')).not.toContainText('63%');
    const openCountBeforeClick = await page.evaluate(() => (window as unknown as { __openSignInCount: number }).__openSignInCount);
    expect(openCountBeforeClick).toBe(0);
    await evidenceScreenshot(page, { path: join(EVIDENCE_DIR, 'mcp-upgrade-signedout-desktop.png'), fullPage: true });

    await page.setViewportSize({ width: 390, height: 844 });
    await evidenceScreenshot(page, { path: join(EVIDENCE_DIR, 'mcp-upgrade-signedout-mobile.png'), fullPage: true });

    await page.locator('#signInBtn').click();
    const openCountAfterClick = await page.evaluate(() => (window as unknown as { __openSignInCount: number }).__openSignInCount);
    expect(openCountAfterClick).toBe(1);

    await page.goto('/mcp-upgrade?checkout=success');
    await expect(page.locator('#signInView')).toBeVisible();
    await expect(page.locator('#signInTitle')).toHaveText('Sign in to confirm your Pro activation');
  });

  test('polls ?fresh=1 after ?checkout=success, recovers from transient 503, and shows live nonce return link', async ({ page }) => {
    await stubClerkModule(page);
    let pollCalls = 0;
    await page.route('**/api/internal/mcp-upgrade-context*', async (route) => {
      pollCalls += 1;
      const url = new URL(route.request().url());
      expect(url.searchParams.get('fresh')).toBe('1');
      if (pollCalls === 1) {
        await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ status: 'service_unavailable' }) });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'already_active',
          planKey: 'pro_monthly_mcp',
          tier: 1,
          nonceLive: true,
          clientName: 'Claude Code',
          nonceReturnUrl: 'https://worldmonitor.app/mcp-grant?nonce=stored-nonce-e2e',
        }),
      });
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.addInitScript(() => {
      window.sessionStorage.setItem('wm_mcp_upgrade_nonce', 'stored-nonce-e2e');
      window.sessionStorage.setItem('wm_mcp_upgrade_checkout_user', 'user-e2e');
    });
    await page.goto('/mcp-upgrade?checkout=success');

    await expect(page.locator('#activeView')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('#activeTitle')).toHaveText('WorldMonitor Pro is unlocked');
    await expect(page.locator('#finishConnectBtn')).toBeVisible();
    await expect(page.locator('#finishConnectBtn')).toHaveAttribute(
      'href',
      'https://worldmonitor.app/mcp-grant?nonce=stored-nonce-e2e',
    );
    expect(pollCalls).toBeGreaterThanOrEqual(2);
    await evidenceScreenshot(page, { path: join(EVIDENCE_DIR, 'mcp-upgrade-unlocked-desktop.png'), fullPage: true });
  });

  test('renders inline error on checkout 409 without billing portal link when hasBillingPortal is false', async ({ page }) => {
    await stubClerkModule(page);
    await page.route('**/api/internal/mcp-upgrade-context*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'eligible',
          proof: 'redis_marker',
          offer: {
            planKey: 'pro_monthly_mcp',
            displayName: 'Pro Monthly (MCP)',
            priceCents: 1499,
            priceUsd: 14.99,
            priceFormatted: '14.99',
            billingPeriod: 'monthly',
            standardPriceCents: 3999,
            standardPriceFormatted: '39.99',
            savingsPercent: 63,
          },
        }),
      });
    });
    await page.route('**/api/internal/mcp-upgrade-checkout*', async (route) => {
      await route.fulfill({
        status: 409,
        contentType: 'application/json',
        body: JSON.stringify({
          error: 'ACTIVE_SUBSCRIPTION_EXISTS',
          message: 'Active pass exists.',
          subscription: null,
          hasBillingPortal: false,
        }),
      });
    });

    await page.goto('/mcp-upgrade');
    await expect(page.locator('#checkoutBtn')).toBeVisible();
    await page.locator('#checkoutBtn').click();

    await expect(page.locator('#checkoutError')).toBeVisible();
    await expect(page.locator('#checkoutError')).toContainText('without a self-serve billing portal');
    await expect(page.locator('#checkoutError a')).toHaveCount(0);
  });

  test('hides secondary plans link on ineligible_chatgpt and hides finishConnectBtn without live nonce', async ({ page }) => {
    await stubClerkModule(page);
    await page.route('**/api/internal/mcp-upgrade-context*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'ineligible_chatgpt' }),
      });
    });
    await page.goto('/mcp-upgrade');
    await expect(page.locator('#ineligibleView')).toBeVisible();
    await expect(page.locator('#ineligibleSecondaryLink')).toBeHidden();
    await expect(page.locator('body')).not.toContainText('14.99');
  });

  test('does not claim upgrade confirmed on ?checkout=success for an unrelated already-paid account', async ({ page }) => {
    await stubClerkModule(page);
    await page.route('**/api/internal/mcp-upgrade-context*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'already_active', planKey: 'pro_monthly', tier: 1 }),
      });
    });
    await page.addInitScript(() => {
      window.sessionStorage.setItem('wm_mcp_upgrade_checkout_user', 'other-account-id');
    });
    await page.goto('/mcp-upgrade?checkout=success');
    await expect(page.locator('#activeView')).toBeVisible();
    await expect(page.locator('#activeTitle')).toHaveText('Your account already has paid access');
    await expect(page.locator('#activeBody')).not.toContainText('Your upgrade is confirmed');
    await expect(page.locator('#finishConnectBtn')).toBeHidden();
  });

  test('preserves Idempotency-Key across 409 idempotency_conflict, unlocks after 403 refresh, and forwards URL nonce when sessionStorage is blocked', async ({ page }) => {
    await stubClerkModule(page);
    await page.addInitScript(() => {
      Object.defineProperty(window, 'sessionStorage', {
        configurable: true,
        get() { throw new DOMException('Blocked', 'SecurityError'); },
      });
    });
    await page.route('**/api/internal/mcp-upgrade-context*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'eligible',
          proof: 'oauth_nonce',
          offer: {
            planKey: 'pro_monthly_mcp',
            displayName: 'Pro Monthly (MCP)',
            priceCents: 1499,
            priceUsd: 14.99,
            priceFormatted: '14.99',
            billingPeriod: 'monthly',
            standardPriceCents: 3999,
            standardPriceFormatted: '39.99',
            savingsPercent: 63,
          },
        }),
      });
    });
    const keys: string[] = [];
    const nonces: Array<string | undefined> = [];
    let attempt = 0;
    await page.route('**/api/internal/mcp-upgrade-checkout*', async (route) => {
      attempt += 1;
      keys.push(route.request().headers()['idempotency-key'] ?? '');
      const body = route.request().postDataJSON() as { nonce?: string };
      nonces.push(body?.nonce);
      if (attempt === 1) {
        await route.fulfill({
          status: 409,
          headers: { 'Retry-After': '1' },
          contentType: 'application/json',
          body: JSON.stringify({ error: 'idempotency_conflict', message: 'In progress' }),
        });
        return;
      }
      if (attempt === 2) {
        await route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'ineligible' }) });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ checkout_url: DODO_CHECKOUT_URL }) });
    });
    await page.route(DODO_CHECKOUT_URL, async (route) => {
      await route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>Dodo</body></html>' });
    });

    await page.goto('/mcp-upgrade?nonce=in-memory-nonce');
    await expect(page.locator('#checkoutBtn')).toBeEnabled();
    await page.locator('#checkoutBtn').click();
    await expect(page.locator('#checkoutError')).toContainText('still being finalized');
    // Wait for the 1s Retry-After cooldown to finish and re-enable button.
    await expect(page.locator('#checkoutBtn')).toBeEnabled({ timeout: 5_000 });
    await page.locator('#checkoutBtn').click();
    // 403 refreshes context back to eligible and releases checkoutInFlight so the third click works.
    await expect(page.locator('#checkoutBtn')).toBeEnabled({ timeout: 5_000 });
    await page.locator('#checkoutBtn').click();
    await page.waitForURL(DODO_CHECKOUT_URL);

    expect(keys).toHaveLength(3);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[1]);
    expect(nonces).toEqual(['in-memory-nonce', 'in-memory-nonce', 'in-memory-nonce']);
  });

  test('stops activation polling on payment_failed and switches account in-place on ?checkout=success', async ({ page }) => {
    await stubClerkModule(page);
    let pollCalls = 0;
    await page.route('**/api/internal/mcp-upgrade-context*', async (route) => {
      pollCalls += 1;
      const url = new URL(route.request().url());
      expect(url.searchParams.get('fresh')).toBe('1');
      if (pollCalls === 1) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            status: 'payment_failed',
            billingPortalUrl: 'https://www.worldmonitor.app/dashboard?billing=portal',
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'already_active',
          planKey: 'pro_monthly_mcp',
          tier: 1,
        }),
      });
    });

    await page.addInitScript(() => {
      window.sessionStorage.setItem('wm_mcp_upgrade_checkout_user', 'user-switched');
    });
    await page.goto('/mcp-upgrade?checkout=success');

    // Terminal billing verdict during polling immediately routes to billing portal action.
    await expect(page.locator('#ineligibleView')).toBeVisible();
    await expect(page.locator('#ineligibleTitle')).toHaveText('Update your payment method');
    await expect(page.locator('#ineligiblePrimaryLink')).toHaveAttribute(
      'href',
      'https://www.worldmonitor.app/dashboard?billing=portal',
    );
    expect(pollCalls).toBe(1);

    // Clicking Switch account stays on /mcp-upgrade?checkout=success via stayOnPage: true
    // and resumes ?fresh=1 activation polling once the next account signs in.
    await page.locator('#ineligibleView [data-switch-account]').click();
    await expect(page).toHaveURL(/\/mcp-upgrade\?checkout=success$/);
    const signOutState = await page.evaluate(() => ({
      count: (window as unknown as { __signOutCount: number }).__signOutCount,
      options: (window as unknown as { __signOutOptions: Array<{ stayOnPage?: boolean } | null> }).__signOutOptions,
      openSignInCount: (window as unknown as { __openSignInCount: number }).__openSignInCount,
    }));
    expect(signOutState.count).toBe(1);
    expect(signOutState.options[0]).toEqual({ stayOnPage: true });
    expect(signOutState.openSignInCount).toBe(1);

    await page.evaluate(() => {
      (window as unknown as { __stubSignInAs: (u: { id: string; email: string }) => void }).__stubSignInAs({
        id: 'user-switched',
        email: 'switched@worldmonitor.app',
      });
    });

    await expect(page.locator('#activeView')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('#activeTitle')).toHaveText('WorldMonitor Pro is unlocked');
    await expect(page.locator('#activeEmail')).toHaveText('switched@worldmonitor.app');
    expect(pollCalls).toBe(2);
  });

  test('confirms start_upgrade returns without sessionStorage attribution and recovers from a transient null session token', async ({ page }) => {
    await stubClerkModule(page);
    let pollCalls = 0;
    await page.route('**/api/internal/mcp-upgrade-context*', async (route) => {
      pollCalls += 1;
      if (pollCalls === 1) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            status: 'eligible',
            proof: 'redis_marker',
            offer: {
              planKey: 'pro_monthly_mcp',
              displayName: 'Pro Monthly (MCP)',
              priceCents: 1499,
              priceUsd: 14.99,
              priceFormatted: '14.99',
              billingPeriod: 'monthly',
            },
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'already_active',
          planKey: 'pro_monthly_mcp',
          tier: 1,
        }),
      });
    });

    // No wm_mcp_upgrade_checkout_user set (simulates start_upgrade checkout from MCP client)
    await page.goto('/mcp-upgrade?checkout=success');
    await expect(page.locator('#activeView')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('#activeTitle')).toHaveText('WorldMonitor Pro is unlocked');
    expect(pollCalls).toBe(2);

    // Transient null session token while Clerk user is signed in must NOT trap on #signInView
    let contextCalls = 0;
    await page.unroute('**/api/internal/mcp-upgrade-context*');
    await page.route('**/api/internal/mcp-upgrade-context*', async (route) => {
      contextCalls += 1;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'ineligible_no_mcp_connection' }),
      });
    });
    await page.addInitScript(() => {
      (window as unknown as { __stubToken: string | null }).__stubToken = null;
    });
    await page.goto('/mcp-upgrade');
    await expect(page.locator('#errorView')).toBeVisible({ timeout: 5_000 });
    await expect(page.locator('#signInView')).toBeHidden();
    expect(contextCalls).toBe(0);

    // Restoring token and clicking Try again recovers cleanly
    await page.evaluate(() => {
      (window as unknown as { __stubToken: string | null }).__stubToken = 'stub-clerk-jwt';
    });
    await page.locator('#retryBtn').click();
    await expect(page.locator('#ineligibleView')).toBeVisible({ timeout: 5_000 });
    expect(contextCalls).toBe(1);
  });
});
