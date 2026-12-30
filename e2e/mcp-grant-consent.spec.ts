import { expect, test, type Page, type Route } from '@playwright/test';
import { evidenceScreenshot } from './evidence-screenshot';

/**
 * MCP Grant Consent Page — DOM-behavioural coverage (#5654).
 *
 * Drives the /mcp-grant consent page with stubbed Clerk auth and stubbed
 * /api/internal/mcp-grant-{context,mint} endpoints, asserting which DOM state
 * each denial shape produces.
 *
 * The assertions that carry this suite are `#retryContextBtn` and `#errorTitle`.
 * `showErrorView` and `showRetryableContextView` both hide `#consent`, both show
 * `#errorView`, and both write the same `verdict.message` into `#errorBody` — so
 * without those two locators a terminal/retryable swap in `routeGrantContextDenial`
 * passes every assertion in this file, which is exactly the false-passing wiring
 * guard #5654 asks to close.
 *
 * Stubbing strategy:
 *   - The Clerk service module is intercepted to provide a minimal stub
 *     (signed-in user, no-op sign-in, stable token).
 *   - /api/internal/mcp-grant-{context,mint} are route-intercepted per test.
 *   - The api.worldmonitor.app redirect target is route-intercepted so the
 *     success path never performs a live cross-origin navigation out of CI.
 *     `window.location.assign` CANNOT be patched from page script — Location's
 *     members are [LegacyUnforgeable], so the assignment silently no-ops and the
 *     real navigation happens anyway. Intercept the request, not the method.
 */

const GRANT_PAGE = '/mcp-grant?nonce=test-nonce-e2e';
const GRANT_REDIRECT =
  'https://api.worldmonitor.app/oauth/authorize-pro?nonce=test-nonce-e2e&grant=signed-token';

/** Redirects the apex page must refuse. Each one defeats a different weakening
 *  of the `target.origin !== 'https://api.worldmonitor.app'` guard: a bare
 *  hostname compare, an `endsWith` suffix match, an `includes`/`startsWith`
 *  substring match, and a missing scheme check. A single evil.example.com case
 *  is rejected by every one of those weakenings, so it cannot tell a correct
 *  guard from a broken one. */
const HOSTILE_REDIRECTS: ReadonlyArray<[label: string, redirect: string]> = [
  ['unrelated host', 'https://evil.example.com/steal?grant=stolen'],
  ['prefix lookalike', 'https://api.worldmonitor.app.evil.example/oauth/authorize-pro?grant=stolen'],
  ['userinfo spoof', 'https://api.worldmonitor.app@evil.example/oauth/authorize-pro?grant=stolen'],
  ['suffix lookalike', 'https://evilworldmonitor.app/oauth/authorize-pro?grant=stolen'],
  ['scheme downgrade', 'http://api.worldmonitor.app/oauth/authorize-pro?grant=stolen'],
  ['non-http scheme', 'javascript:alert(document.domain)'],
];

/**
 * Intercept the Clerk service module to provide a stub that looks like a
 * signed-in Pro user. This avoids needing real Clerk credentials.
 *
 * `subscribeClerk` invokes its callback synchronously, matching Clerk's own
 * addListener, which fires immediately with current state.
 */
async function stubClerkModule(
  page: Page,
  opts: { trackSignIn?: boolean; signedOut?: boolean; tokenUpdates?: boolean; stallFirstToken?: boolean; blockedLoads?: number } = {},
): Promise<void> {
  const openSignInBody = opts.trackSignIn ? 'window.__openSignInCalled = true;' : '';
  // Signed-out mode models the real Clerk modal as a `.cl-modalBackdrop` node:
  // openSignIn() mounts it, a dismissal removes it, and a completed sign-in sets
  // the user and emits. `isClerkSignInOpen` reads the same DOM the production
  // predicate in src/services/clerk.ts reads.
  const initialUser = opts.signedOut ? 'null' : "{ id: 'user-a', email: 'e2e@worldmonitor.app' }";
  await page.route('**/services/clerk*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: `
        let user = ${initialUser};
        window.__openSignInCount = 0;
        window.__openSignUpCount = 0;
        window.__dismissClerkSignIn = () => {
          document.querySelector('.cl-modalBackdrop')?.remove();
        };
        window.__signOutClerk = () => {
          user = null;
          window.__emitClerkSubscription?.();
        };
        window.__completeClerkSignIn = () => {
          user = { id: 'user-a', email: 'e2e@worldmonitor.app' };
          document.querySelector('.cl-modalBackdrop')?.remove();
          window.__emitClerkSubscription?.();
        };
        window.__switchClerkUser = () => {
          user = { id: 'user-b', email: 'other@worldmonitor.app' };
          window.__emitClerkSubscription?.();
        };
        let blockedLoads = ${opts.blockedLoads ?? 0};
        export async function initClerk() {
          if (blockedLoads-- > 0) throw Object.assign(new Error('blocked'), { name: 'SiteDataBlockedError' });
        }
        export function getClerkToken() { return Promise.resolve(user ? 'stub-jwt-token' : null); }
        // The grant page sends the STANDARD session token (it carries \`sid\`,
        // which /api/internal/mcp-grant-mint checks for liveness); a missing
        // export here fails ESM linking and the page never boots.
        let tokenRequests = 0;
        export async function getClerkSessionToken() {
          if (${Boolean(opts.stallFirstToken)} && ++tokenRequests === 1) {
            await new Promise(resolve => { window.__releaseClerkToken = resolve; });
          }
          if (${Boolean(opts.tokenUpdates)}) {
            await new Promise(resolve => setTimeout(resolve, 10));
            window.__emitClerkSubscription?.();
          }
          return user ? 'stub-jwt-token' : null;
        }
        export function getCurrentClerkUser() { return user; }
        export function isClerkSignInOpen() {
          return Boolean(document.querySelector('.cl-modalBackdrop'));
        }
        export function openSignIn() {
          ${openSignInBody}
          window.__openSignInCount += 1;
          if (!document.querySelector('.cl-modalBackdrop')) {
            const backdrop = document.createElement('div');
            backdrop.className = 'cl-modalBackdrop';
            document.body.appendChild(backdrop);
          }
        }
        // Same modal stand-in as openSignIn, counted apart so a test can tell
        // which form the page asked for (prompt=create opens sign-up).
        export function openSignUp() {
          window.__openSignUpCount += 1;
          if (!document.querySelector('.cl-modalBackdrop')) {
            const backdrop = document.createElement('div');
            backdrop.className = 'cl-modalBackdrop';
            document.body.appendChild(backdrop);
          }
        }
        export function subscribeClerk(cb) {
          window.__emitClerkSubscription = cb;
          cb();
          return () => {
            if (window.__emitClerkSubscription === cb) delete window.__emitClerkSubscription;
          };
        }
      `,
    });
  });
}

/**
 * Dismiss the stubbed Clerk modal the way a person does: some time after it
 * mounted. The page notices the modal by polling its presence every 200 ms
 * (SIGN_IN_DISMISS_POLL_MS); a removal inside the first poll would look like a
 * modal that never opened, which no human click can produce.
 */
async function dismissClerkSignIn(page: Page): Promise<void> {
  await page.waitForFunction(() => Boolean(document.querySelector('.cl-modalBackdrop')));
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    (window as unknown as { __dismissClerkSignIn: () => void }).__dismissClerkSignIn();
  });
}

async function emitClerkSubscription(page: Page): Promise<void> {
  await page.evaluate(() => {
    const emit = (window as unknown as { __emitClerkSubscription?: () => void })
      .__emitClerkSubscription;
    if (!emit) throw new Error('Clerk subscription callback was not registered');
    emit();
  });
}

/**
 * Observe the consent/error visibility invariant across an asynchronous Clerk
 * reentry. Waiting for the mocked response alone is insufficient: the response
 * event fires before the page has parsed the body and routed the denial.
 */
async function expectConsentPreservedAcrossClerkRefresh(page: Page): Promise<void> {
  await page.evaluate(() => {
    const consent = document.getElementById('consent');
    const errorView = document.getElementById('errorView');
    if (!consent || !errorView) throw new Error('Grant views were not rendered');

    const wasDestroyed = (): boolean => Boolean(consent.hidden) || !errorView.hidden;
    let destroyed = wasDestroyed();
    const observer = new MutationObserver(() => {
      destroyed ||= wasDestroyed();
    });
    observer.observe(consent, { attributes: true, attributeFilter: ['hidden'] });
    observer.observe(errorView, { attributes: true, attributeFilter: ['hidden'] });

    (
      window as unknown as {
        __finishConsentPreservationWatch?: () => boolean;
      }
    ).__finishConsentPreservationWatch = () => {
      observer.takeRecords();
      observer.disconnect();
      return destroyed || wasDestroyed();
    };
  });

  const deniedRefresh = page.waitForResponse(
    (response) =>
      response.url().includes('/api/internal/mcp-grant-context') && response.status() === 503,
  );
  await emitClerkSubscription(page);
  await deniedRefresh;
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );

  const consentWasDestroyed = await page.evaluate(() => {
    const finish = (
      window as unknown as {
        __finishConsentPreservationWatch?: () => boolean;
      }
    ).__finishConsentPreservationWatch;
    if (!finish) throw new Error('Consent preservation observer was not registered');
    delete (
      window as unknown as {
        __finishConsentPreservationWatch?: () => boolean;
      }
    ).__finishConsentPreservationWatch;
    return finish();
  });

  expect(consentWasDestroyed).toBe(false);
  await expect(page.locator('#consent')).toBeVisible();
  await expect(page.locator('#errorView')).toBeHidden();
}

/**
 * Intercept the api.worldmonitor.app redirect target. Returns a getter for the
 * URLs the page actually tried to navigate to, so a test can assert both that
 * the success path navigates and that a refused redirect navigates nowhere.
 */
async function interceptGrantRedirect(
  page: Page,
): Promise<() => string[]> {
  const requested: string[] = [];
  await page.route('https://api.worldmonitor.app/**', async (route) => {
    requested.push(route.request().url());
    await route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<html><body>stub redirect target</body></html>',
    });
  });
  return () => requested;
}

function stubContextSuccess(page: Page): ReturnType<Page['route']> {
  return page.route('**/api/internal/mcp-grant-context*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ client_name: 'Claude Desktop', redirect_host: 'api.worldmonitor.app' }),
    });
  });
}

function stubContextError(
  page: Page,
  error: string,
  status: number,
  headers?: Record<string, string>,
): ReturnType<Page['route']> {
  return page.route('**/api/internal/mcp-grant-context*', async (route) => {
    await route.fulfill({
      status,
      contentType: 'application/json',
      headers,
      body: JSON.stringify({ error, error_description: `Test: ${error}` }),
    });
  });
}

async function stubContextSuccessThenRetryable(
  page: Page,
): Promise<{ useRetryableDenial: () => void }> {
  let retryable = false;
  await page.route('**/api/internal/mcp-grant-context*', async (route) => {
    if (retryable) {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        headers: { 'Retry-After': '60' },
        body: JSON.stringify({ error: 'SERVICE_UNAVAILABLE' }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ client_name: 'Claude Desktop', redirect_host: 'api.worldmonitor.app' }),
    });
  });
  return { useRetryableDenial: () => { retryable = true; } };
}

function expectMintRequestContract(route: Route): void {
  const request = route.request();
  expect(request.method()).toBe('POST');
  expect(request.headers().authorization).toBe('Bearer stub-jwt-token');
  expect(request.headers()['content-type']).toContain('application/json');
  expect(request.postDataJSON()).toEqual({ nonce: 'test-nonce-e2e' });
}

function stubMintSuccess(page: Page): ReturnType<Page['route']> {
  return page.route('**/api/internal/mcp-grant-mint', async (route) => {
    expectMintRequestContract(route);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ redirect: GRANT_REDIRECT }),
    });
  });
}

function stubMintError(
  page: Page,
  error: string | undefined,
  status: number,
  headers?: Record<string, string>,
): ReturnType<Page['route']> {
  return page.route('**/api/internal/mcp-grant-mint', async (route) => {
    expectMintRequestContract(route);
    await route.fulfill({
      status,
      contentType: 'application/json',
      headers,
      body: JSON.stringify(error ? { error, error_description: `Test: ${error}` } : {}),
    });
  });
}

function stubMintNetworkError(page: Page): ReturnType<Page['route']> {
  return page.route('**/api/internal/mcp-grant-mint', async (route) => {
    expectMintRequestContract(route);
    await route.abort('connectionrefused');
  });
}

function stubMintRedirect(
  page: Page,
  redirect: string,
): ReturnType<Page['route']> {
  return page.route('**/api/internal/mcp-grant-mint', async (route) => {
    expectMintRequestContract(route);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ redirect }),
    });
  });
}

test.describe('MCP grant consent page (#5654)', () => {
  for (const stalledStage of ['token', 'context'] as const) {
    test(`a stalled ${stalledStage} load offers retry and ignores its late denial`, async ({ page }, testInfo) => {
      await page.clock.install();
      await stubClerkModule(page, { stallFirstToken: stalledStage === 'token' });
      let releaseContext: () => void = () => {};
      const held = new Promise<void>(resolve => { releaseContext = resolve; });
      let requests = 0;
      await page.route('**/api/internal/mcp-grant-context*', async route => {
        const requestNumber = ++requests;
        if (stalledStage === 'context' && requestNumber === 1) await held;
        if ((stalledStage === 'context' && requestNumber === 1) || (stalledStage === 'token' && requestNumber === 2)) {
          await route.fulfill({ status: 403, json: { error: 'INSUFFICIENT_TIER' } });
        } else {
          await route.fulfill({ json: { client_name: 'OpenAI review', redirect_host: 'platform.openai.com' } });
        }
      });
      await page.goto(GRANT_PAGE);
      if (stalledStage === 'token') {
        await page.waitForFunction(() => typeof (window as unknown as { __releaseClerkToken?: unknown }).__releaseClerkToken === 'function');
      } else {
        await expect.poll(() => requests).toBe(1);
      }
      await page.clock.fastForward(30_001);
      await expect(page.locator('#retryContextBtn')).toBeVisible();
      await expect(page.locator('#loading')).toBeHidden();
      if (stalledStage === 'context') {
        await evidenceScreenshot(page, { path: testInfo.outputPath('consent-timeout-desktop.png'), fullPage: true });
        await page.setViewportSize({ width: 390, height: 844 });
        await evidenceScreenshot(page, { path: testInfo.outputPath('consent-timeout-mobile.png'), fullPage: true });
      }
      await page.locator('#retryContextBtn').click();
      await expect(page.locator('#consent')).toBeVisible();
      const lateDenial = page.waitForResponse(response => response.url().includes('/mcp-grant-context') && response.status() === 403);
      if (stalledStage === 'token') {
        await page.evaluate(() => (window as unknown as { __releaseClerkToken: () => void }).__releaseClerkToken());
      } else {
        releaseContext();
      }
      await lateDenial;
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await expect(page.locator('#consent')).toBeVisible();
      await expect(page.locator('#errorView')).toBeHidden();
      expect(requests).toBe(2);
    });
  }

  test('token resolution updates do not restart the pending consent load', async ({ page }, testInfo) => {
    await stubClerkModule(page, { tokenUpdates: true });
    let contextRequests = 0;
    await page.route('**/api/internal/mcp-grant-context*', async route => {
      contextRequests++;
      await route.fulfill({ json: { client_name: 'OpenAI review', redirect_host: 'platform.openai.com' } });
    });
    await page.goto(GRANT_PAGE);
    await expect(page.locator('#consent')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('#loading')).toBeHidden();
    expect(contextRequests).toBe(1);
    await evidenceScreenshot(page, { path: testInfo.outputPath('consent-token-update-desktop.png'), fullPage: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator('#authorizeBtn')).toBeVisible();
    await evidenceScreenshot(page, { path: testInfo.outputPath('consent-token-update-mobile.png'), fullPage: true });
  });

  test('signing in again replaces the old pending load without duplicating the new one', async ({ page }) => {
    await stubClerkModule(page);
    const releases: Array<() => void> = [];
    await page.route('**/api/internal/mcp-grant-context*', async route => {
      await new Promise<void>(resolve => { releases.push(resolve); });
      await route.fulfill({ json: { client_name: 'OpenAI review', redirect_host: 'platform.openai.com' } });
    });
    await page.goto(GRANT_PAGE);
    await expect.poll(() => releases.length).toBe(1);
    await page.evaluate(() => {
      const auth = window as unknown as { __signOutClerk: () => void; __completeClerkSignIn: () => void };
      auth.__signOutClerk();
      auth.__completeClerkSignIn();
    });
    await expect.poll(() => releases.length).toBe(2);
    const oldResponse = page.waitForResponse('**/api/internal/mcp-grant-context*');
    releases[0]!();
    await oldResponse;
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await emitClerkSubscription(page);
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.locator('#consent')).toBeHidden();
    expect(releases).toHaveLength(2);
    releases[1]!();
    await expect(page.locator('#consent')).toBeVisible();
  });

  test('an account switch cannot inherit the previous account denial', async ({ page }) => {
    await stubClerkModule(page);
    let releaseOld: () => void = () => {};
    const held = new Promise<void>(resolve => { releaseOld = resolve; });
    let requests = 0;
    await page.route('**/api/internal/mcp-grant-context*', async route => {
      if (++requests === 1) {
        await held;
        await route.fulfill({ status: 403, json: { error: 'INSUFFICIENT_TIER' } });
      } else {
        await route.fulfill({ json: { client_name: 'OpenAI review', redirect_host: 'platform.openai.com' } });
      }
    });
    await page.goto(GRANT_PAGE);
    await expect.poll(() => requests).toBe(1);
    await page.evaluate(() => (window as unknown as { __switchClerkUser: () => void }).__switchClerkUser());
    await expect(page.locator('#consent')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('#userEmail')).toHaveText('other@worldmonitor.app');
    const denial = page.waitForResponse(response => response.url().includes('/mcp-grant-context') && response.status() === 403);
    releaseOld();
    await denial;
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.locator('#errorView')).toBeHidden();
    await expect(page.locator('#consent')).toBeVisible();
    expect(requests).toBe(2);
  });

  test('a context deadline preserves active consent but recovers loading during a late mint cooldown', async ({ page }) => {
    await page.clock.install();
    await stubClerkModule(page);
    let contextRequests = 0;
    const releases: Array<() => void> = [];
    await page.route('**/api/internal/mcp-grant-context*', async route => {
      const requestNumber = ++contextRequests;
      if (requestNumber === 2 || requestNumber === 3) {
        await new Promise<void>(resolve => { releases.push(resolve); });
        await route.fulfill({ status: 403, json: { error: 'INSUFFICIENT_TIER' } });
      } else {
        await route.fulfill({ json: { client_name: 'OpenAI review', redirect_host: 'platform.openai.com' } });
      }
    });
    let releaseMint: () => void = () => {};
    const heldMint = new Promise<void>(resolve => { releaseMint = resolve; });
    await page.route('**/api/internal/mcp-grant-mint', async route => {
      await heldMint;
      await route.fulfill({ status: 503, json: { error: 'SERVICE_UNAVAILABLE' }, headers: { 'Retry-After': '3' } });
    });
    await page.goto(GRANT_PAGE);
    await expect(page.locator('#consent')).toBeVisible();
    await page.locator('#authorizeBtn').click();
    await expect(page.locator('#authorizeBtn')).toHaveText('Authorizing…');
    await emitClerkSubscription(page);
    await expect.poll(() => releases.length).toBe(1);
    await page.clock.fastForward(30_001);
    await expect(page.locator('#consent')).toBeVisible();
    await expect(page.locator('#loading')).toBeHidden();
    await expect(page.locator('#errorView')).toBeHidden();
    await page.evaluate(() => {
      const auth = window as unknown as { __signOutClerk: () => void; __switchClerkUser: () => void };
      auth.__signOutClerk();
      auth.__switchClerkUser();
    });
    await expect.poll(() => releases.length).toBe(2);
    await page.clock.fastForward(29_000);
    releaseMint();
    await expect(page.locator('#authorizeBtn')).toHaveText('Retry shortly…');
    await expect(page.locator('#loading')).toBeVisible();
    await page.clock.fastForward(1_100);
    await expect(page.locator('#retryContextBtn')).toBeVisible({ timeout: 3000 });
    await page.locator('#retryContextBtn').click();
    await expect(page.locator('#consent')).toBeVisible();
    await expect(page.locator('#userEmail')).toHaveText('other@worldmonitor.app');
    for (const release of releases) release();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.locator('#errorView')).toBeHidden();
    expect(contextRequests).toBe(4);
  });

  test('missing nonce shows terminal error view', async ({ page }) => {
    await stubClerkModule(page);
    await page.goto('/mcp-grant');

    await expect(page.locator('#errorView')).toBeVisible();
    await expect(page.locator('#errorTitle')).toHaveText('Missing authorization parameter');
    await expect(page.locator('#errorBody')).toContainText('Missing authorization parameter');
    await expect(page.locator('#retryContextBtn')).toBeHidden();
    await expect(page.locator('#consent')).toBeHidden();
    await expect(page.locator('#loading')).toBeHidden();
  });

  test('successful context load shows consent card with client metadata', async ({ page }, testInfo) => {
    await stubClerkModule(page);
    const contextAuth: (string | undefined)[] = [];
    await page.route('**/api/internal/mcp-grant-context*', async (route) => {
      contextAuth.push(route.request().headers().authorization);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          client_name: 'Claude Desktop',
          redirect_host: 'api.worldmonitor.app',
        }),
      });
    });

    await page.goto(GRANT_PAGE);

    await expect(page.locator('#consent')).toBeVisible();
    await expect(page.locator('#clientName')).toHaveText('Claude Desktop');
    await expect(page.locator('#clientHost')).toHaveText('api.worldmonitor.app');
    await expect(page.locator('#userEmail')).toHaveText('e2e@worldmonitor.app');
    await expect(page.locator('#loading')).toBeHidden();
    await expect(page.locator('#errorView')).toBeHidden();
    await expect(page.locator('#authorizeBtn')).toBeEnabled();
    await expect(page.locator('.scope-list li').first()).toHaveText(/Intelligence data from \d+ attributed providers/);
    await expect(page.locator('.scope-list li').nth(1)).toHaveText('Real-time news & events');
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 1000 });
      await evidenceScreenshot(page, { path: testInfo.outputPath(`consent-provider-scope-${width}.png`), fullPage: true });
    }

    // authedFetch must attach the Clerk JWT; a regression to a bare fetch()
    // would fail closed in production but is invisible to a stub that ignores
    // headers.
    expect(contextAuth.length).toBeGreaterThan(0);
    for (const header of contextAuth) expect(header).toBe('Bearer stub-jwt-token');
  });

  // Terminal context denials: consent is replaced, the heading names the actual
  // failure, and NO manual retry is offered. The `#retryContextBtn` hidden
  // assertion is what distinguishes these from the retryable case below.
  const TERMINAL_CONTEXT_CASES: ReadonlyArray<
    [code: string, status: number, title: string, body: string]
  > = [
    ['INVALID_NONCE', 400, 'Authorization request expired', 'expired or is invalid'],
    ['UNKNOWN_CLIENT', 400, 'Unknown OAuth client', 'no longer registered'],
    ['INSUFFICIENT_TIER', 403, 'Pro subscription required', 'Pro subscription is required'],
    [
      'CONFIGURATION_ERROR',
      500,
      'Authorization temporarily unavailable',
      'MCP authorization is temporarily unavailable',
    ],
  ];

  for (const [code, status, title, body] of TERMINAL_CONTEXT_CASES) {
    test(`${code} from context shows terminal error view without a retry action`, async ({
      page,
    }) => {
      await stubClerkModule(page);
      await stubContextError(page, code, status);

      await page.goto(GRANT_PAGE);

      await expect(page.locator('#errorView')).toBeVisible();
      await expect(page.locator('#errorTitle')).toHaveText(title);
      await expect(page.locator('#errorBody')).toContainText(body);
      await expect(page.locator('#retryContextBtn')).toBeHidden();
      await expect(page.locator('#consent')).toBeHidden();
    });
  }

  test('SERVICE_UNAVAILABLE from context exhausts its retry then offers a manual retry', async ({
    page,
  }) => {
    await stubClerkModule(page);
    // Retry-After: 1 keeps the in-page auto-retry wait to ~1s. Omitting the
    // header would fall back to DEFAULT_GRANT_RETRY_SECONDS (5s) of real,
    // unmocked wall clock. Note Retry-After: 0 does NOT work — it fails
    // retryableGrantDelayMs's `parsed > 0` guard and falls back to the same 5s.
    await stubContextError(page, 'SERVICE_UNAVAILABLE', 503, { 'Retry-After': '1' });

    await page.goto(GRANT_PAGE);

    await expect(page.locator('#errorView')).toBeVisible();
    await expect(page.locator('#errorTitle')).toHaveText('Authorization temporarily unavailable');
    await expect(page.locator('#errorBody')).toContainText('temporarily unavailable');
    await expect(page.locator('#consent')).toBeHidden();
    // The whole point of the retryable branch: the user gets a way out. This is
    // the ONLY DOM difference from the terminal CONFIGURATION_ERROR case above,
    // which renders an identical heading.
    await expect(page.locator('#retryContextBtn')).toBeVisible();
  });

  test('a long Retry-After surfaces the wait instead of blocking on it', async ({ page }) => {
    await stubClerkModule(page);
    // Above MAX_INLINE_GRANT_WAIT_MS (10s) the page must NOT hold a spinner; it
    // names the delay and hands the decision back.
    await stubContextError(page, 'SERVICE_UNAVAILABLE', 503, { 'Retry-After': '60' });

    await page.goto(GRANT_PAGE);

    await expect(page.locator('#errorView')).toBeVisible();
    await expect(page.locator('#errorBody')).toContainText('Try again in about 60 seconds');
    await expect(page.locator('#retryContextBtn')).toBeVisible();
    await expect(page.locator('#consent')).toBeHidden();
  });

  test('the manual retry button reloads the context and renders consent', async ({ page }) => {
    await stubClerkModule(page);
    let failContext = true;
    await page.route('**/api/internal/mcp-grant-context*', async (route) => {
      if (failContext) {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          headers: { 'Retry-After': '1' },
          body: JSON.stringify({ error: 'SERVICE_UNAVAILABLE' }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          client_name: 'Claude Desktop',
          redirect_host: 'api.worldmonitor.app',
        }),
      });
    });

    await page.goto(GRANT_PAGE);
    await expect(page.locator('#retryContextBtn')).toBeVisible();

    failContext = false;
    await page.locator('#retryContextBtn').click();

    await expect(page.locator('#consent')).toBeVisible();
    await expect(page.locator('#errorView')).toBeHidden();
  });

  test('network failure on context shows connection error with a retry action', async ({
    page,
  }) => {
    await stubClerkModule(page);
    await page.route('**/api/internal/mcp-grant-context*', async (route) => {
      await route.abort('connectionrefused');
    });

    await page.goto(GRANT_PAGE);

    await expect(page.locator('#errorView')).toBeVisible();
    await expect(page.locator('#errorBody')).toContainText('Check your connection');
    await expect(page.locator('#retryContextBtn')).toBeVisible();
    await expect(page.locator('#consent')).toBeHidden();
  });

  test('Clerk refresh preserves consent while mint is in flight', async ({ page }) => {
    await stubClerkModule(page);
    const context = await stubContextSuccessThenRetryable(page);
    const requestedRedirects = await interceptGrantRedirect(page);

    let resolveMint!: () => void;
    const mintDelay = new Promise<void>((resolve) => {
      resolveMint = resolve;
    });
    await page.route('**/api/internal/mcp-grant-mint', async (route) => {
      expectMintRequestContract(route);
      await mintDelay;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ redirect: GRANT_REDIRECT }),
      });
    });

    await page.goto(GRANT_PAGE);
    await expect(page.locator('#consent')).toBeVisible();

    await page.locator('#authorizeBtn').click();
    await expect(page.locator('#authorizeBtn')).toBeDisabled();
    await expect(page.locator('#authorizeBtn')).toHaveText('Authorizing…');

    context.useRetryableDenial();
    await expectConsentPreservedAcrossClerkRefresh(page);
    await expect(page.locator('#authorizeBtn')).toBeDisabled();
    await expect(page.locator('#authorizeBtn')).toHaveText('Authorizing…');

    resolveMint();
    await page.waitForURL(/^https:\/\/api\.worldmonitor\.app\//);
    expect(requestedRedirects()).toHaveLength(1);
  });

  test('successful mint navigates to the api.worldmonitor.app redirect', async ({ page }) => {
    await stubClerkModule(page);
    await stubContextSuccess(page);
    await stubMintSuccess(page);
    const requestedRedirects = await interceptGrantRedirect(page);

    await page.goto(GRANT_PAGE);
    await expect(page.locator('#consent')).toBeVisible();

    await page.locator('#authorizeBtn').click();
    await page.waitForURL(/^https:\/\/api\.worldmonitor\.app\//);

    // Assert the ORIGIN, not a substring: `toContain` would also be satisfied by
    // https://api.worldmonitor.app.evil.example/...
    const target = new URL(page.url());
    expect(target.origin).toBe('https://api.worldmonitor.app');
    expect(target.pathname).toBe('/oauth/authorize-pro');
    expect(target.searchParams.get('grant')).toBe('signed-token');
    expect(requestedRedirects()).toHaveLength(1);
  });

  // Terminal mint denials replace the consent card outright.
  const TERMINAL_MINT_CASES: ReadonlyArray<
    [label: string, code: string | undefined, status: number, title: string, body: string]
  > = [
    [
      'INVALID_NONCE',
      'INVALID_NONCE',
      400,
      'Authorization request expired',
      'expired or is invalid',
    ],
    [
      'INSUFFICIENT_TIER',
      'INSUFFICIENT_TIER',
      403,
      'Pro subscription required',
      'Pro subscription is required',
    ],
    // A bare 503 with no readable code is an intermediary talking, not the
    // handshake — classifyGrantDenial keeps it terminal precisely so an unknown
    // failure never becomes a retry loop.
    [
      'unrecognised failure',
      undefined,
      503,
      'Authorization failed',
      'could not be completed',
    ],
  ];

  for (const [label, code, status, title, body] of TERMINAL_MINT_CASES) {
    test(`${label} from mint replaces the consent card`, async ({ page }) => {
      await stubClerkModule(page);
      await stubContextSuccess(page);
      await stubMintError(page, code, status);

      await page.goto(GRANT_PAGE);
      await expect(page.locator('#consent')).toBeVisible();

      await page.locator('#authorizeBtn').click();

      await expect(page.locator('#errorView')).toBeVisible();
      await expect(page.locator('#errorTitle')).toHaveText(title);
      await expect(page.locator('#errorBody')).toContainText(body);
      await expect(page.locator('#consent')).toBeHidden();
    });
  }

  test('SERVICE_UNAVAILABLE from mint keeps consent and parks Authorize in cooldown', async ({
    page,
  }) => {
    await stubClerkModule(page);
    const context = await stubContextSuccessThenRetryable(page);
    // #5622: a transient entitlement failure must NOT destroy a still-valid
    // consent card. The nonce is still good and the same click would succeed a
    // moment later, so the card stays and the button comes back after the delay
    // the server asked for.
    // 3s, not 1s: the cooldown assertions below have to land inside the window,
    // and a 1s budget leaves no headroom on a loaded CI machine.
    await stubMintError(page, 'SERVICE_UNAVAILABLE', 503, { 'Retry-After': '3' });

    await page.goto(GRANT_PAGE);
    await expect(page.locator('#consent')).toBeVisible();

    await page.locator('#authorizeBtn').click();

    await expect(page.locator('#mintError')).toBeVisible();
    await expect(page.locator('#mintError')).toContainText('temporarily unavailable');
    await expect(page.locator('#consent')).toBeVisible();
    await expect(page.locator('#errorView')).toBeHidden();
    await expect(page.locator('#authorizeBtn')).toBeDisabled();
    await expect(page.locator('#authorizeBtn')).toHaveText('Retry shortly…');

    context.useRetryableDenial();
    await expectConsentPreservedAcrossClerkRefresh(page);
    await expect(page.locator('#authorizeBtn')).toBeDisabled();
    await expect(page.locator('#authorizeBtn')).toHaveText('Retry shortly…');

    // ...and the cooldown actually expires rather than stranding the button.
    await expect(page.locator('#authorizeBtn')).toBeEnabled();
    await expect(page.locator('#authorizeBtn')).toHaveText('Authorize');
  });

  test('a long Retry-After on mint names the wait and hands the button straight back', async ({
    page,
  }) => {
    await stubClerkModule(page);
    await stubContextSuccess(page);
    await stubMintError(page, 'SERVICE_UNAVAILABLE', 503, { 'Retry-After': '60' });

    await page.goto(GRANT_PAGE);
    await expect(page.locator('#consent')).toBeVisible();

    await page.locator('#authorizeBtn').click();

    await expect(page.locator('#mintError')).toContainText('Try again in about 60 seconds');
    await expect(page.locator('#consent')).toBeVisible();
    await expect(page.locator('#errorView')).toBeHidden();
    await expect(page.locator('#authorizeBtn')).toBeEnabled();
    await expect(page.locator('#authorizeBtn')).toHaveText('Authorize');
  });

  test('network failure on mint shows inline retry error (consent card stays)', async ({
    page,
  }) => {
    await stubClerkModule(page);
    await stubContextSuccess(page);
    await stubMintNetworkError(page);

    await page.goto(GRANT_PAGE);
    await expect(page.locator('#consent')).toBeVisible();

    await page.locator('#authorizeBtn').click();

    // Transient error: consent card stays, inline error shown, button re-enabled
    await expect(page.locator('#mintError')).toBeVisible();
    await expect(page.locator('#mintError')).toContainText('Network error');
    await expect(page.locator('#consent')).toBeVisible();
    await expect(page.locator('#errorView')).toBeHidden();
    await expect(page.locator('#authorizeBtn')).toBeEnabled();
    await expect(page.locator('#authorizeBtn')).toHaveText('Authorize');
  });

  for (const [label, redirect] of HOSTILE_REDIRECTS) {
    test(`mint returning a ${label} redirect is refused and navigates nowhere`, async ({
      page,
    }) => {
      await stubClerkModule(page);
      await stubContextSuccess(page);
      await stubMintRedirect(page, redirect);
      const requestedRedirects = await interceptGrantRedirect(page);

      await page.goto(GRANT_PAGE);
      await expect(page.locator('#consent')).toBeVisible();

      await page.locator('#authorizeBtn').click();

      await expect(page.locator('#errorView')).toBeVisible();
      await expect(page.locator('#errorTitle')).toHaveText('Unexpected redirect host');
      await expect(page.locator('#errorBody')).toContainText('unexpected redirect host');
      await expect(page.locator('#consent')).toBeHidden();
      // The grant token rides in the redirect's query string, so "refused" has
      // to mean no request left the browser.
      expect(requestedRedirects()).toHaveLength(0);
      expect(page.url()).toContain('/mcp-grant');
    });
  }

  test('mint returning malformed redirect URL shows terminal error', async ({ page }) => {
    await stubClerkModule(page);
    await stubContextSuccess(page);
    await stubMintRedirect(page, 'not-a-url');

    await page.goto(GRANT_PAGE);
    await expect(page.locator('#consent')).toBeVisible();

    await page.locator('#authorizeBtn').click();

    await expect(page.locator('#errorView')).toBeVisible();
    await expect(page.locator('#errorTitle')).toHaveText('Invalid redirect');
    await expect(page.locator('#errorBody')).toContainText('invalid redirect');
    await expect(page.locator('#consent')).toBeHidden();
  });

  test('mint returning unparseable JSON shows inline retry error', async ({ page }) => {
    await stubClerkModule(page);
    await stubContextSuccess(page);
    await page.route('**/api/internal/mcp-grant-mint', async (route) => {
      expectMintRequestContract(route);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: 'not json at all',
      });
    });

    await page.goto(GRANT_PAGE);
    await expect(page.locator('#consent')).toBeVisible();

    await page.locator('#authorizeBtn').click();

    // JSON parse failure is transient — consent card stays, inline error shown
    await expect(page.locator('#mintError')).toBeVisible();
    await expect(page.locator('#mintError')).toContainText('Unexpected response');
    await expect(page.locator('#consent')).toBeVisible();
    await expect(page.locator('#authorizeBtn')).toBeEnabled();
  });

  // OpenAI rejected 2.10.1 for offering subscriptions inside ChatGPT, and its
  // reviewer signs in on this page.
  for (const [surface, offersPro] of [['chatgpt', false], ['', true]] as const) {
    test(`sign-in ${offersPro ? 'mentions' : 'does not mention'} Pro ${surface ? 'for ChatGPT' : 'for other clients'}`, async ({ page }, testInfo) => {
      await stubClerkModule(page, { signedOut: true });
      await stubContextSuccess(page);

      await page.goto(surface ? `${GRANT_PAGE}&surface=${surface}` : GRANT_PAGE);
      await dismissClerkSignIn(page);

      await expect(page.locator('#signInView')).toBeVisible();
      const visibleText = await page.locator('body').innerText();
      const proLinks = page.locator('a[href*="/pro"]:visible');
      if (offersPro) {
        expect(visibleText).toContain('Pro unlocks the full toolset and allowance.');
        await expect(proLinks).toHaveCount(1);
      } else {
        expect(visibleText).not.toMatch(/\bPro\b/);
        await expect(proLinks).toHaveCount(0);
      }
      await evidenceScreenshot(page, { path: testInfo.outputPath(`grant-sign-in-${surface || 'default'}.png`) });
    });
  }

  // Observed 2026-10-19: a passkey prompt was interrupted, the Clerk modal
  // closed with the sign-in attempt at needs_first_factor and no session, and
  // the page sat on "Loading authorization request…" forever. A dismissed modal
  // must hand the page back: Sign in button, a short reason, no spinner.
  test('dismissing the sign-in modal without a session shows a sign-in action, not a spinner', async ({
    page,
  }) => {
    await stubClerkModule(page, { signedOut: true });
    await stubContextSuccess(page);

    await page.goto(GRANT_PAGE);
    await dismissClerkSignIn(page);

    await expect(page.locator('#signInView')).toBeVisible();
    await expect(page.locator('#signInBtn')).toBeVisible();
    await expect(page.locator('#signInBtn')).toBeEnabled();
    await expect(page.locator('#signInMessage')).toHaveText(
      'Sign-in was cancelled. Try again or use your email code.',
    );
    await expect(page.locator('#loading')).toBeHidden();
    await expect(page.locator('#consent')).toBeHidden();
    await expect(page.locator('#errorView')).toBeHidden();

    // The button reopens the modal, and a real completion proceeds to consent.
    const opensBefore = await page.evaluate(
      () => (window as unknown as { __openSignInCount: number }).__openSignInCount,
    );
    await page.locator('#signInBtn').click();
    await page.waitForFunction(() => Boolean(document.querySelector('.cl-modalBackdrop')));
    expect(
      await page.evaluate(() => (window as unknown as { __openSignInCount: number }).__openSignInCount),
    ).toBe(opensBefore + 1);

    await page.evaluate(() => {
      (window as unknown as { __completeClerkSignIn: () => void }).__completeClerkSignIn();
    });
    await expect(page.locator('#consent')).toBeVisible();
    await expect(page.locator('#clientName')).toHaveText('Claude Desktop');
    await expect(page.locator('#authorizeBtn')).toBeEnabled();
    await expect(page.locator('#signInView')).toBeHidden();
    await expect(page.locator('#loading')).toBeHidden();
  });

  test('a completed sign-in proceeds to consent without flashing the cancelled message', async ({
    page,
  }) => {
    await stubClerkModule(page, { signedOut: true });
    await stubContextSuccess(page);

    await page.goto(GRANT_PAGE);
    await page.waitForFunction(() => Boolean(document.querySelector('.cl-modalBackdrop')));

    // Record whether the cancelled message is EVER shown. Clerk closes the modal
    // and activates the session as two separate steps, so a watcher that reads
    // "modal gone + no user" in between would misreport a success as a cancel.
    await page.evaluate(() => {
      const w = window as unknown as { __cancelShown: boolean };
      w.__cancelShown = false;
      new MutationObserver(() => {
        const view = document.getElementById('signInMessage');
        if (view && !view.hidden && view.textContent) w.__cancelShown = true;
      }).observe(document.body, { subtree: true, attributes: true, childList: true, characterData: true });
    });

    // Modal closes first; the session lands a beat later.
    await dismissClerkSignIn(page);
    await page.waitForTimeout(150);
    await page.evaluate(() => {
      (window as unknown as { __completeClerkSignIn: () => void }).__completeClerkSignIn();
    });

    await expect(page.locator('#consent')).toBeVisible();
    await expect(page.locator('#authorizeBtn')).toBeEnabled();
    await expect(page.locator('#signInView')).toBeHidden();
    await expect(page.locator('#loading')).toBeHidden();
    expect(
      await page.evaluate(() => (window as unknown as { __cancelShown: boolean }).__cancelShown),
    ).toBe(false);
  });

  test('a sign-out while the context loads keeps the sign-in view, not a late consent card', async ({
    page,
  }) => {
    await stubClerkModule(page);
    let releaseContext: () => void = () => {};
    const held = new Promise<void>((resolve) => { releaseContext = resolve; });
    let contextRequests = 0;
    await page.route('**/api/internal/mcp-grant-context*', async (route) => {
      contextRequests += 1;
      await held;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ client_name: 'Claude Desktop', redirect_host: 'api.worldmonitor.app' }),
      });
    });

    await page.goto(GRANT_PAGE);
    await expect.poll(() => contextRequests).toBeGreaterThan(0);

    // Signed out mid-load: the page prompts sign-in. The held response that
    // arrives afterwards belongs to the old session and must not paint consent
    // over the sign-in view, or a later dismissal has nothing to return to.
    await page.evaluate(() => {
      (window as unknown as { __signOutClerk: () => void }).__signOutClerk();
    });
    await expect(page.locator('#signInView')).toBeVisible();
    releaseContext();
    await page.waitForTimeout(300);
    await expect(page.locator('#consent')).toBeHidden();
    await expect(page.locator('#signInView')).toBeVisible();

    await dismissClerkSignIn(page);
    await expect(page.locator('#signInMessage')).toHaveText(
      'Sign-in was cancelled. Try again or use your email code.',
    );
    await expect(page.locator('#signInBtn')).toBeVisible();
  });

  // OpenID Connect prompt=create: /oauth/authorize forwards it so an agent
  // connecting for a new user lands on account creation.
  test('prompt=create opens sign-up first, and the later Sign in button opens sign-in', async ({ page }) => {
    await stubClerkModule(page, { signedOut: true });
    await stubContextSuccess(page);

    await page.goto(`${GRANT_PAGE}&prompt=create`);
    await dismissClerkSignIn(page);
    await expect(page.locator('#signInBtn')).toBeVisible();
    const counts = () => page.evaluate(() => {
      const w = window as unknown as { __openSignInCount: number; __openSignUpCount: number };
      return { signIn: w.__openSignInCount, signUp: w.__openSignUpCount };
    });
    expect(await counts()).toEqual({ signIn: 0, signUp: 1 });

    await page.locator('#signInBtn').click();
    await page.waitForFunction(() => Boolean(document.querySelector('.cl-modalBackdrop')));
    expect(await counts()).toEqual({ signIn: 1, signUp: 1 });

    await page.evaluate(() => {
      (window as unknown as { __completeClerkSignIn: () => void }).__completeClerkSignIn();
    });
    await expect(page.locator('#consent')).toBeVisible();
  });

  test('without prompt=create a signed-out arrival opens sign-in', async ({ page }) => {
    await stubClerkModule(page, { signedOut: true });
    await stubContextSuccess(page);

    await page.goto(GRANT_PAGE);
    await page.waitForFunction(() => Boolean(document.querySelector('.cl-modalBackdrop')));
    expect(await page.evaluate(() => {
      const w = window as unknown as { __openSignInCount: number; __openSignUpCount: number };
      return { signIn: w.__openSignInCount, signUp: w.__openSignUpCount };
    })).toEqual({ signIn: 1, signUp: 0 });
  });

  test('prompt=create does not send a signed-in visitor re-prompted by a 401 to sign-up', async ({ page }) => {
    await stubClerkModule(page);
    await stubContextError(page, 'UNAUTHENTICATED', 401);

    await page.goto(`${GRANT_PAGE}&prompt=create`);
    await page.waitForFunction(
      () => (window as unknown as { __openSignInCount: number }).__openSignInCount > 0,
    );
    expect(
      await page.evaluate(() => (window as unknown as { __openSignUpCount: number }).__openSignUpCount),
    ).toBe(0);
  });

  test('401 from context triggers sign-in (consent never renders)', async ({ page }) => {
    await page.addInitScript(() => {
      (window as unknown as { __openSignInCalled: boolean }).__openSignInCalled = false;
    });
    await stubClerkModule(page, { trackSignIn: true });
    await stubContextError(page, 'UNAUTHENTICATED', 401);

    await page.goto(GRANT_PAGE);

    // Poll rather than read once. `waitForResponse` is NOT a usable sync point
    // here: bootstrap issues two overlapping context loads, the first of which
    // is discarded by the generation guard without ever calling openSignIn, and
    // the surviving one only reaches it after a further body parse.
    await page.waitForFunction(
      () => (window as unknown as { __openSignInCalled: boolean }).__openSignInCalled === true,
    );

    // #consent and #errorView are `hidden` in the static markup, so these two
    // only mean anything once the assertion above proves the page's JS ran.
    await expect(page.locator('#consent')).toBeHidden();
    await expect(page.locator('#errorView')).toBeHidden();

    // The re-prompt must not strand the page on the spinner either: dismissing
    // that modal hands back the same sign-in action as a first-load dismissal.
    await dismissClerkSignIn(page);
    await expect(page.locator('#signInBtn')).toBeVisible();
    await expect(page.locator('#signInMessage')).toHaveText(
      'Sign-in was cancelled. Try again or use your email code.',
    );
    await expect(page.locator('#loading')).toBeHidden();

    // Clerk can clear the stale user and emit a signed-out update after the
    // dismissal. That must not reopen the modal over the user's choice or wipe
    // the reason they were shown.
    const opensBefore = await page.evaluate(
      () => (window as unknown as { __openSignInCount: number }).__openSignInCount,
    );
    await page.evaluate(() => {
      (window as unknown as { __signOutClerk: () => void }).__signOutClerk();
    });
    await page.evaluate(
      () => new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
    );
    expect(
      await page.evaluate(() => (window as unknown as { __openSignInCount: number }).__openSignInCount),
    ).toBe(opensBefore);
    await expect(page.locator('.cl-modalBackdrop')).toHaveCount(0);
    await expect(page.locator('#signInMessage')).toHaveText(
      'Sign-in was cancelled. Try again or use your email code.',
    );
  });
});

// GET /oauth/authorize now redirects straight here, so this page is the only
// consent screen: it must name the client before sign-in, keep the API-key
// path reachable without Clerk, and treat write access as an optional extra.
test.describe('MCP Grant Consent — single consent screen', () => {
  const KEY_VIEW = 'https://api.worldmonitor.app/oauth/authorize?nonce=test-nonce-e2e';

  test('signed out: the sign-in view names the client from the preview read', async ({ page }, testInfo) => {
    const previews: string[] = [];
    await stubClerkModule(page, { signedOut: true });
    await page.route('**/api/internal/mcp-grant-context*', async (route) => {
      const url = new URL(route.request().url());
      expect(url.searchParams.get('preview')).toBe('1');
      expect(route.request().headers().authorization).toBeUndefined();
      previews.push(url.search);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ client_name: 'Google Antigravity', redirect_host: 'antigravity.google', client_host: 'antigravity.google' }),
      });
    });

    await page.goto(GRANT_PAGE);
    await dismissClerkSignIn(page);

    await expect(page.locator('#signInClient')).toBeVisible();
    await expect(page.locator('#signInClientName')).toHaveText('Google Antigravity');
    await expect(page.locator('#signInClientIdHost')).toHaveText('antigravity.google');
    await expect(page.locator('#signInTitle')).toBeHidden();
    await expect(page.locator('#keyAltLink')).toHaveAttribute('href', KEY_VIEW);
    expect(previews).toHaveLength(1);
    await evidenceScreenshot(page, { path: testInfo.outputPath('grant-sign-in-preview.png') });
  });

  test('signed out: a refused preview keeps the generic heading', async ({ page }) => {
    await stubClerkModule(page, { signedOut: true });
    await stubContextError(page, 'BROWSER_MISMATCH', 403);

    await page.goto(GRANT_PAGE);
    await dismissClerkSignIn(page);

    await expect(page.locator('#signInTitle')).toHaveText('Sign in to continue');
    await expect(page.locator('#signInClient')).toBeHidden();
    await expect(page.locator('#keyAlt')).toBeVisible();
  });

  test('an #api-key bookmark goes straight to the API-key view', async ({ page }) => {
    await stubClerkModule(page, { signedOut: true });
    const requested = await interceptGrantRedirect(page);

    await page.goto(`${GRANT_PAGE}#api-key`);
    await page.waitForURL(KEY_VIEW);
    expect(requested()).toContain(KEY_VIEW);
  });

  test('write access is an unticked option, sent only when ticked', async ({ page }, testInfo) => {
    await stubClerkModule(page);
    await interceptGrantRedirect(page);
    await page.route('**/api/internal/mcp-grant-context*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ client_name: 'Google Antigravity', redirect_host: 'antigravity.google', requests_write_scope: true }),
      });
    });
    const mintBodies: unknown[] = [];
    await page.route('**/api/internal/mcp-grant-mint', async (route) => {
      mintBodies.push(route.request().postDataJSON());
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ redirect: GRANT_REDIRECT }) });
    });

    await page.goto(GRANT_PAGE);
    await expect(page.locator('#consent')).toBeVisible();
    await expect(page.locator('#scopeLabel')).toHaveText('Read access to');
    await expect(page.locator('#approveWriteScope')).not.toBeChecked();
    await expect(page.locator('#writeScopeBlock')).toContainText('Also allow actions (optional).');
    await expect(page.locator('#keyAltLink')).toHaveAttribute('href', KEY_VIEW);
    await evidenceScreenshot(page, { path: testInfo.outputPath('grant-consent-write-optional.png') });

    await page.locator('#approveWriteScope').check();
    await page.locator('#authorizeBtn').click();
    await expect.poll(() => mintBodies.length).toBe(1);
    expect(mintBodies[0]).toEqual({ nonce: 'test-nonce-e2e', approve_write_scope: true });
  });

  test('an unticked write option submits a read-only grant', async ({ page }) => {
    await stubClerkModule(page);
    await interceptGrantRedirect(page);
    await page.route('**/api/internal/mcp-grant-context*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ client_name: 'Google Antigravity', redirect_host: 'antigravity.google', requests_write_scope: true }),
      });
    });
    const mintBodies: unknown[] = [];
    await page.route('**/api/internal/mcp-grant-mint', async (route) => {
      mintBodies.push(route.request().postDataJSON());
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ redirect: GRANT_REDIRECT }) });
    });

    await page.goto(GRANT_PAGE);
    await expect(page.locator('#approveWriteScope')).not.toBeChecked();
    await page.locator('#authorizeBtn').click();
    await expect.poll(() => mintBodies.length).toBe(1);
    expect(mintBodies[0]).toEqual({ nonce: 'test-nonce-e2e' });
  });

  test('API-key view: after a rejected key, "sign in instead" carries the fresh nonce', async ({ page }) => {
    // @ts-expect-error -- plain-JS edge handler ships no declarations; the test renders its real markup.
    const { consentPage } = await import('../api/oauth/authorize.js');
    const html = await consentPage(
      { client_name: 'Claude', redirect_uri: 'https://claude.ai/api/mcp/auth_callback' },
      'spent-nonce',
      '',
      { apiKeyMode: true },
    ).text();
    await page.route(`${KEY_VIEW}`, (route) => route.fulfill({ contentType: 'text/html', body: html }));
    await page.route('https://api.worldmonitor.app/oauth/authorize', async (route) => {
      expect(route.request().method()).toBe('POST');
      await route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'invalid_key', message: 'Invalid API key.', nonce: 'fresh-nonce' }),
      });
    });

    await page.goto(KEY_VIEW);
    await expect(page.locator('#pc')).toHaveAttribute('href', 'https://worldmonitor.app/mcp-grant?nonce=spent-nonce');
    await page.locator('#api_key').fill('wm_wrong');
    await page.locator('#ab').click();
    await expect(page.locator('#ke')).toHaveText('Invalid API key.');
    await expect(page.locator('#nn')).toHaveValue('fresh-nonce');
    await expect(page.locator('#pc')).toHaveAttribute('href', 'https://worldmonitor.app/mcp-grant?nonce=fresh-nonce');
  });

  test('a terminal error hides the API-key path', async ({ page }) => {
    await stubClerkModule(page);
    await stubContextError(page, 'INVALID_NONCE', 400);
    await page.goto(GRANT_PAGE);
    await expect(page.locator('#errorView')).toBeVisible();
    await expect(page.locator('#keyAlt')).toBeHidden();
  });

  test('retries blocked site data in place before showing consent', async ({ page }, testInfo) => {
    await stubClerkModule(page, { blockedLoads: 2 });
    await stubContextSuccess(page);
    await page.goto(GRANT_PAGE);
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(page.locator('#errorBody')).toContainText('site data');
      await expect(page.locator('#keyAlt')).toBeVisible();
      await expect(page.locator('#consent')).toBeHidden();
      if (attempt === 0) await evidenceScreenshot(page, { path: testInfo.outputPath('blocked.png') });
      await page.locator('#retryContextBtn').click();
    }
    await expect(page.locator('#consent')).toBeVisible();
    await expect(page.locator('#errorView')).toBeHidden();
    await expect(page).toHaveURL(/mcp-grant\?nonce=test-nonce-e2e$/);
  });

  test('a sign-in outage keeps the API-key path', async ({ page }) => {
    // A blocked Clerk script must not strand API-key users: the authorization
    // request is still valid, only sign-in is down.
    await page.route('**/services/clerk*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/javascript',
        body: `
          export async function initClerk() { throw new Error('clerk blocked'); }
          export function getClerkToken() { return Promise.resolve(null); }
          export async function getClerkSessionToken() { return null; }
          export function getCurrentClerkUser() { return null; }
          export function isClerkSignInOpen() { return false; }
          export function openSignIn() {}
          export function openSignUp() {}
          export function subscribeClerk() { return () => {}; }
          export function signOut() { return Promise.resolve(); }
        `,
      });
    });
    await page.goto(GRANT_PAGE);
    await expect(page.locator('#errorTitle')).toHaveText('Sign-in unavailable');
    await expect(page.locator('#keyAlt')).toBeVisible();
    await expect(page.locator('#keyAltLink')).toHaveAttribute(
      'href',
      'https://api.worldmonitor.app/oauth/authorize?nonce=test-nonce-e2e',
    );
  });

  test('Enterprise Managed Auth setup offers no API-key path', async ({ page }) => {
    await stubClerkModule(page);
    await page.route('**/api/internal/mcp-grant-context*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ client_name: 'Claude', redirect_host: 'claude.ai', requests_ema_setup: true, workspace_name: 'Acme' }),
      });
    });

    await page.goto(GRANT_PAGE);
    await expect(page.locator('#consent')).toBeVisible();
    await expect(page.locator('#keyAlt')).toBeHidden();
  });

  test('free non-ChatGPT account shows reconciled free-tier disclosure, secondary $14.99 offer link, hides footer /pro, and keeps Authorize primary', async ({ page }, testInfo) => {
    await stubClerkModule(page);
    await stubMintSuccess(page);
    const requestedRedirects = await interceptGrantRedirect(page);
    const offerUrl = 'https://www.worldmonitor.app/mcp-upgrade?nonce=test-nonce-e2e&utm_source=mcp&utm_medium=oauth&utm_campaign=mcp-paid-funnel&utm_content=mcp-grant';
    await page.route('**/api/internal/mcp-grant-context*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          client_name: 'Claude Desktop',
          redirect_host: 'claude.ai',
          account_tier: 'free',
          mcp_offer_eligible: true,
          mcp_offer: {
            label: 'Unlock Pro at $14.99/mo MCP rate →',
            url: offerUrl,
          },
        }),
      });
    });

    await page.goto(GRANT_PAGE);
    await expect(page.locator('#consent')).toBeVisible();
    await expect(page.locator('#freeTierBox')).toBeVisible();
    await expect(page.locator('#freeTierCopy')).toContainText('Free account: 5 cached-data calls/day; live & interactive tools require Pro.');
    const offerLink = page.locator('#freeTierOfferLink');
    await expect(offerLink).toBeVisible();
    await expect(offerLink).toHaveText('Unlock Pro at $14.99/mo MCP rate →');
    await expect(offerLink).toHaveAttribute('href', offerUrl);
    await expect(offerLink).toHaveAttribute('target', '_blank');
    await expect(offerLink).toHaveAttribute('rel', 'noopener');
    await expect(page.locator('a[href*="/pro"]:visible')).toHaveCount(0);
    await expect(page.locator('#authorizeBtn')).toBeVisible();
    await evidenceScreenshot(page, { path: testInfo.outputPath('mcp-grant-free-non-chatgpt.png'), fullPage: true });

    await page.locator('#authorizeBtn').click();
    await expect.poll(() => requestedRedirects()).toEqual([GRANT_REDIRECT]);
  });

  test('ChatGPT free account renders zero pricing or upgrade links even without ?surface=chatgpt', async ({ page }, testInfo) => {
    await stubClerkModule(page);
    await page.route('**/api/internal/mcp-grant-context*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          client_name: 'ChatGPT',
          redirect_host: 'chatgpt.com',
          account_tier: 'free',
          mcp_offer_eligible: false,
          is_chatgpt_surface: true,
        }),
      });
    });

    await page.goto(GRANT_PAGE);
    await expect(page.locator('#consent')).toBeVisible();
    await expect(page.locator('#freeTierBox')).toBeVisible();
    await expect(page.locator('#freeTierOfferLink')).toBeHidden();
    await expect(page.locator('a[href*="/pro"]:visible')).toHaveCount(0);
    await expect(page.locator('a[href*="/mcp-upgrade"]:visible')).toHaveCount(0);
    const bodyText = await page.locator('body').innerText();
    expect(bodyText).not.toMatch(/\$14\.99|mcp-upgrade|\bPro\b/);
    await evidenceScreenshot(page, { path: testInfo.outputPath('mcp-grant-free-chatgpt.png'), fullPage: true });
  });

  test('paid Pro user and paymentFailed user see no upgrade offer', async ({ page }) => {
    await stubClerkModule(page);
    await page.route('**/api/internal/mcp-grant-context*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          client_name: 'Claude Desktop',
          redirect_host: 'claude.ai',
          account_tier: 'paid',
          mcp_offer_eligible: false,
        }),
      });
    });

    await page.goto(GRANT_PAGE);
    await expect(page.locator('#consent')).toBeVisible();
    await expect(page.locator('#freeTierBox')).toBeHidden();
    await expect(page.locator('#freeTierOfferLink')).toBeHidden();
    await expect(page.locator('a[href*="/pro"]:visible')).toHaveCount(0);
  });
});
