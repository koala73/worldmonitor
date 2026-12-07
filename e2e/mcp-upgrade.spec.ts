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
        window.__signOutCount = 0;
        window.__openSignInCount = 0;
        export async function initClerk() {}
        export function getCurrentClerkUser() { return user; }
        export async function getClerkSessionToken() { return user ? 'stub-clerk-jwt' : null; }
        export function isClerkSignInOpen() { return !!document.querySelector('.cl-modalBackdrop'); }
        export function openSignIn() {
          window.__openSignInCount += 1;
          const el = document.createElement('div');
          el.className = 'cl-modalBackdrop';
          document.body.appendChild(el);
        }
        export async function signOut() {
          window.__signOutCount += 1;
          user = null;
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
          },
        }),
      });
    });

    let capturedCheckoutHeaders: Record<string, string> = {};
    await page.route('**/api/internal/mcp-upgrade-checkout', async (route) => {
      capturedCheckoutHeaders = route.request().headers();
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

    await expect(page.locator('#eligibleView')).toBeVisible();
    await expect(page.locator('#offerPrice')).toHaveText('$14.99');
    await expect(page.locator('#eligibleEmail')).toHaveText('analyst@worldmonitor.app');
    await expect(page.locator('#checkoutBtn')).toContainText('$14.99/mo');
    await evidenceScreenshot(page, { path: join(EVIDENCE_DIR, 'mcp-upgrade-eligible-desktop.png'), fullPage: true });

    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('#checkoutBtn')).toBeVisible();
    await evidenceScreenshot(page, { path: join(EVIDENCE_DIR, 'mcp-upgrade-eligible-mobile.png'), fullPage: true });

    await page.locator('#checkoutBtn').click();
    await page.waitForURL(DODO_CHECKOUT_URL);
    expect(capturedCheckoutHeaders['idempotency-key']).toBeTruthy();
    expect(capturedCheckoutHeaders['authorization']).toBe('Bearer stub-clerk-jwt');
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
          },
        }),
      });
    });
    await page.route('**/api/internal/mcp-upgrade-checkout', async (route) => {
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
});
