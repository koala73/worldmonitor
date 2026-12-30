import { devices, expect, test, type Page } from '@playwright/test';
import { evidenceScreenshot } from './evidence-screenshot';

// Layout and paint timing are measured with motion on, as users see it;
// playwright.config.ts turns reduced motion on for every other spec.
test.use({ reducedMotion: 'no-preference' });

const { defaultBrowserType: mobileDefaultBrowserType, ...mobileDevice } = devices['iPhone 14 Pro Max'];
void mobileDefaultBrowserType;

type LcpDebugContext = {
  devicePixelRatio: number;
  theme: string;
  variant: string;
  viewport: { height: number; width: number };
  visibilityState: string;
};

type LcpDebugSnapshot = {
  context: LcpDebugContext;
  entries: Array<{
    context: LcpDebugContext;
    element: {
      closest: string;
      selector: string;
      tagName: string;
      text: string;
      textLength: number;
    } | null;
    resources: Array<{ category: string; count: number; transferSize: number }>;
    size: number;
    startTime: number;
    url: string;
  }>;
  marks: Array<{ name: string; startTime: number }>;
  resources: Array<{ category: string; count: number; transferSize: number }>;
};

declare global {
  interface Window {
    __wmLcpDebug?: {
      enabled: true;
      getSnapshot: () => LcpDebugSnapshot;
    };
  }
}

const DIGEST_GLOB = '**/api/news/v1/list-feed-digest*';
const PARTIAL_DIGEST_COVERAGE_TEXT =
  'News coverage: partial — 0 publishers, 0 stories, feeds 7/12, categories 0/6 ' +
  '(no completed feed: politics, military, economy, climate, …)';

const installLcpDebug = async (page: Page): Promise<void> => {
  await page.route(DIGEST_GLOB, (route) => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      categories: {
        politics: { items: [] },
        military: { items: [] },
        economy: { items: [] },
        climate: { items: [] },
        cyber: { items: [] },
        maritime: { items: [] },
      },
      feedStatuses: {},
      generatedAt: new Date(0).toISOString(),
      coverage: {
        state: 'partial',
        attemptedAt: new Date(0).toISOString(),
        itemsServed: 0,
        publisherCount: 0,
        feedTotal: 12,
        feedCompleted: 7,
        categoryTotal: 6,
        categoryCompleted: 0,
        categoryStates: {
          politics: 'missing',
          military: 'missing',
          economy: 'missing',
          climate: 'missing',
          cyber: 'missing',
          maritime: 'missing',
        },
        servedStale: false,
      },
    }),
  }));
  await page.addInitScript(() => {
    localStorage.setItem('wm_lcp_debug', '1');
    localStorage.setItem('wm-layer-warning-dismissed', 'true');
    localStorage.setItem('wm-pro-banner-launched-dismissed', String(Date.now()));
    localStorage.setItem('worldmonitor-mission-preset-dismissed-v1', '1');
  });
};

const CORE_MARKS = [
  'wm:lcp-debug:installed',
  'wm:boot:app-construct',
  'wm:boot:app-init-start',
  'wm:layout:render-start',
  'wm:layout:shell-replaced',
  'wm:map:shell-shown',
];

const expectLcpDebug = async (page: Page): Promise<LcpDebugSnapshot> => {
  await expect.poll(async () => page.evaluate(() => Boolean(window.__wmLcpDebug?.enabled)), {
    message: 'LCP debug should install when explicitly enabled',
  }).toBe(true);

  await expect(page.locator('.header')).toBeVisible({ timeout: 30000 });
  await expect.poll(async () => page.evaluate(() => window.__wmLcpDebug?.getSnapshot().entries.length ?? 0), {
    message: 'LCP debug should capture at least one LCP entry',
    timeout: 10000,
  }).toBeGreaterThan(0);
  await expect.poll(async () => page.evaluate((expectedMarks) => {
    const marks = new Set(window.__wmLcpDebug?.getSnapshot().marks.map((mark) => mark.name) ?? []);
    return expectedMarks.every((mark) => marks.has(mark));
  }, CORE_MARKS), {
    message: 'LCP debug should capture post-hydration boot and map marks',
    timeout: 30000,
  }).toBe(true);

  return page.evaluate(() => window.__wmLcpDebug!.getSnapshot());
};

const expectCoreMarks = (snapshot: LcpDebugSnapshot): void => {
  const marks = new Set(snapshot.marks.map((mark) => mark.name));
  for (const mark of CORE_MARKS) expect(marks).toContain(mark);
};

const expectContext = (snapshot: LcpDebugSnapshot): void => {
  expect(snapshot.context.viewport.width).toBeGreaterThan(0);
  expect(snapshot.context.viewport.height).toBeGreaterThan(0);
  expect(snapshot.context.devicePixelRatio).toBeGreaterThan(0);
  expect(snapshot.context.visibilityState).toBeTruthy();
};

const readLcpAfterCoveragePaint = async (
  page: Page,
): Promise<LcpDebugSnapshot['entries'][number]> => page.evaluate(async () => {
  await new Promise<void>((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0)));
  });
  const entry = window.__wmLcpDebug!.getSnapshot().entries.at(-1);
  if (!entry) throw new Error('LCP observer has no entry after the coverage row paint');
  return entry;
});

// Vocabulary produced by closestAttributionLabel(). '' is valid when the LCP
// element is outside every known container, so this set alone cannot catch a
// regression that degrades attribution to '' — expectCoverageRowContract below
// is what pins the one container we know must never win LCP.
const KNOWN_ATTRIBUTION = new Set([
  '', 'shell-headlines', 'shell-lcp', 'shell-brief', 'shell', 'map-container', 'map-section', 'map-renderer-shell', 'panel',
  'site-footer',
]);

// #7267 mounted the digest coverage row into footer.site-footer and collapsed
// the mobile footer around it, where its wrapped mono text outgrew the shell
// skeleton and took over as LCP — and because the text only lands on the first
// digest load, LCP then waited on a network round trip (mobile field p75
// 1137ms -> 2357ms).
//
// This asserts on desktop too, and that is not redundant. #app is a
// fixed-viewport flex column with .main-content scrolling internally, so the
// footer is pinned to the viewport bottom and LCP-eligible at every width.
// Desktop escaped only on margin: ~29,400px2 of row against ~607,000px2 of
// .map-section. Shrink the desktop first-paint candidate and it regresses the
// same way, so the invariant is pinned on both.
//
// This MUST re-read the snapshot rather than reuse the entry expectLcpDebug()
// returned. That entry is sampled once the boot and map marks land, which is
// well before reportDigestCoverage() mounts the row: measured on the pre-fix
// stylesheet, the candidate at that moment is p.skeleton-panel-copy (11,200px2,
// t=80ms) and only at t=2872ms does div.digest-coverage-row take over at
// 14,233px2. Asserting against the early entry passes on the pre-fix code,
// which is precisely the vacuous guard this replaces.
//
// The two halves must be asserted together. Hiding the row outright satisfies
// the LCP half for the wrong reason — a row that does not render cannot be the
// largest paint — while silently reintroducing the #7085 defect #7267 fixed.
// toBeAttached() does not catch that: it tests DOM connection, and a
// display:none row is still attached. Playwright's role engine reads the
// accessibility tree instead, so it fails on display:none, visibility:hidden
// and aria-hidden, which is exactly the regression #7267's review rejected.
const expectCoverageRowContract = async (
  page: Page,
  presentation: 'clipped-to-screen-readers' | 'visible',
): Promise<void> => {
  const coverageRow = page.getByRole('status', { name: 'News coverage status' });
  await expect(
    coverageRow,
    'the #7085 coverage row must stay in the accessibility tree',
  ).toBeAttached({ timeout: 30000 });
  // The row also carries a visually hidden reason for screen readers; the
  // visible footer text is the .digest-coverage-text span alone.
  await expect(coverageRow.locator('.digest-coverage-text')).toHaveText(PARTIAL_DIGEST_COVERAGE_TEXT);
  await expect(coverageRow).toContainText('Some categories had no completed feed in this cycle.');

  const latest = await readLcpAfterCoveragePaint(page);

  // Measure the container, not the row. The clip applies to the container, so
  // that is what bounds painted area: measured 1x1 on mobile against 1240x21 on
  // desktop. The row inside a clipped container still reports its own
  // line-height (1x21 on mobile), which would make a height assertion on it
  // fail against correct code.
  const box = await coverageRow.evaluate((row) => {
    const container = row.closest('.status-panel-container');
    if (!container) return null;
    const rect = container.getBoundingClientRect();
    const style = getComputedStyle(container);
    return {
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      overflowX: style.overflowX,
      overflowY: style.overflowY,
      clipPath: style.clipPath,
      whiteSpace: style.whiteSpace,
    };
  });
  expect(box, 'the coverage row container must be in the DOM').not.toBeNull();
  const clipsBothAxes = box!.overflowX !== 'visible' && box!.overflowY !== 'visible';
  const hasClipPath = box!.clipPath !== 'none';
  if (presentation === 'clipped-to-screen-readers') {
    expect(box!.width, 'mobile row must stay clipped, not repaint').toBeLessThanOrEqual(2);
    expect(box!.height, 'mobile row must stay clipped, not repaint').toBeLessThanOrEqual(2);
    expect(clipsBothAxes || hasClipPath, 'mobile row must clip overflowing text').toBe(true);
    expect(box!.whiteSpace, 'mobile row must not wrap outside its clipped box').toBe('nowrap');
  } else {
    expect(box!.width, 'desktop row must stay a readable line').toBeGreaterThan(100);
    expect(box!.height, 'desktop row must stay a readable line').toBeGreaterThan(5);
    expect(
      box!.whiteSpace === 'nowrap' && (clipsBothAxes || hasClipPath),
      'desktop row must not use the screen-reader-only clipping treatment',
    ).toBe(false);
  }

  expect(latest?.element?.closest ?? '').not.toBe('site-footer');
  expect(latest?.element?.selector ?? '').not.toContain('digest-coverage-row');
  expect(latest?.element?.selector ?? '').not.toContain('status-panel-container');
};

const expectMeaningfulCandidate = (latest: LcpDebugSnapshot['entries'][number]): void => {
  expect(latest.element?.selector || latest.url).toBeTruthy();
  const closest = latest.element?.closest ?? '';
  expect(KNOWN_ATTRIBUTION.has(closest) || closest.startsWith('panel:')).toBe(true);
  // Raw text must stay redacted unless the explicit wm_lcp_text flag is set
  // (it is not set in these runs). The element's textLength still flows so
  // attribution can tell a text node apart without exposing its content.
  expect(latest.element?.text ?? '').toBe('');
};

test.describe('dashboard LCP attribution debug', () => {
  test.beforeEach(async ({ page }) => {
    await installLcpDebug(page);
  });

  test('reports fatal constructor failures to global error monitors', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('worldmonitor-variant', 'full');
      localStorage.setItem('worldmonitor-panel-layout-variant', 'full');
      // A malformed saved panel reproduces a failure before App.init() starts.
      localStorage.setItem('worldmonitor-panels', JSON.stringify({ 'live-news': null }));
    });
    const failure = page.waitForEvent('pageerror', (error) => error.message.includes("reading 'enabled'"));
    await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
    expect((await failure).name).toBe('TypeError');
    await expect(page.locator('.skeleton-shell')).toBeVisible();
    await expect(page.locator('#panelsGrid .panel')).toHaveCount(0);
  });

  test('captures final LCP candidate and boot marks on desktop', async ({ page }) => {
    await page.goto('/dashboard?wm_lcp_debug=1', { waitUntil: 'domcontentloaded' });
    const snapshot = await expectLcpDebug(page);
    const latest = snapshot.entries.at(-1);

    expectCoreMarks(snapshot);
    expectContext(snapshot);
    expect(latest).toBeTruthy();
    expect(latest!.startTime).toBeGreaterThanOrEqual(0);
    expect(latest!.size).toBeGreaterThan(0);
    expectMeaningfulCandidate(latest!);
    await expectCoverageRowContract(page, 'visible');
    expect(latest!.context.viewport.width).toBeGreaterThan(0);
    expect(latest!.url).not.toContain('wms_');
    expect(latest!.url).not.toContain('token=');
  });

  // PR #10989: the coverage row's visually hidden reason is absolutely
  // positioned. Without a positioned row it escaped overflow: hidden and
  // widened the page at 800px (settings-home-list caught it in CI).
  test('the coverage row adds no sideways scroll at 800px', async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 700 });
    await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
    const coverageRow = page.getByRole('status', { name: 'News coverage status' });
    await expect(coverageRow.locator('.digest-coverage-text')).toHaveText(PARTIAL_DIGEST_COVERAGE_TEXT, { timeout: 30000 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBe(0);
  });

  // StatusPanel is a lazy chunk. When the first digest landed before it
  // loaded, its coverage report went to nobody and the row never mounted
  // (CI runs 43792956961 and 43794135730, retried by Playwright).
  test('mounts the coverage row when the status panel loads after the first digest', async ({ page }, testInfo) => {
    let coveragePublished = false;
    let releasePanelModule!: () => void;
    const panelModuleReleased = new Promise<void>((resolve) => { releasePanelModule = resolve; });
    let panelRequestedBeforeCoverage = false;
    await page.route('**/src/components/StatusPanel.ts*', async (route) => {
      if (!coveragePublished) panelRequestedBeforeCoverage = true;
      await panelModuleReleased;
      await route.continue();
    });
    await page.goto('/dashboard', { waitUntil: 'domcontentloaded' });
    // The data loader marks feed-digest-ready and calls reportDigestCoverage()
    // in one synchronous run, so once the mark is visible the summary has been
    // published with no panel to receive it.
    await page.waitForFunction(() => window.__wmLcpDebug?.getSnapshot().marks
      .some((mark) => mark.name === 'wm:data:feed-digest-ready'), null, { timeout: 30000 });
    coveragePublished = true;
    releasePanelModule();
    const coverageRow = page.getByRole('status', { name: 'News coverage status' });
    await expect(coverageRow.locator('.digest-coverage-text')).toHaveText(PARTIAL_DIGEST_COVERAGE_TEXT, { timeout: 30000 });
    expect(panelRequestedBeforeCoverage, 'the StatusPanel module must be requested before coverage is published').toBe(true);
    await evidenceScreenshot(page.locator('.site-footer'), { path: testInfo.outputPath('coverage-row-late-status-panel.png') });
  });
});

test.describe('dashboard LCP attribution debug on mobile', () => {
  test.use({
    ...mobileDevice,
    viewport: { width: 360, height: 780 },
    deviceScaleFactor: 2.625,
  });

  test.beforeEach(async ({ page }) => {
    await installLcpDebug(page);
  });

  test('captures final LCP candidate and boot marks on mobile', async ({ page }) => {
    await page.goto('/dashboard?wm_lcp_debug=1', { waitUntil: 'domcontentloaded' });
    const snapshot = await expectLcpDebug(page);
    const latest = snapshot.entries.at(-1);

    expectCoreMarks(snapshot);
    expectContext(snapshot);
    expect(latest).toBeTruthy();
    expect(latest!.startTime).toBeGreaterThanOrEqual(0);
    expect(latest!.size).toBeGreaterThan(0);
    expectMeaningfulCandidate(latest!);
    await expectCoverageRowContract(page, 'clipped-to-screen-readers');
    expect(latest!.context.viewport.width).toBeGreaterThan(0);
  });
});
