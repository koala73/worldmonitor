import { expect, test, type Page } from '@playwright/test';
import { evidenceScreenshot } from './evidence-screenshot';

// Real NewsPanel, clustering and CSS. The DOM suite has no layout, so it cannot
// show which rows are on screen or a scroll position moved by a re-render.
const HOUR = 3_600_000;

async function mountNewsPanel(page: Page, stories: number) {
  await page.route('**/api/**', route => route.fulfill({ json: {} }));
  await page.goto('/tests/runtime-harness.html');
  await page.evaluate(async ({ stories, HOUR }) => {
    // Every story arrived after the previous visit, so each one starts NEW.
    localStorage.setItem('wm-read-state-v1', JSON.stringify({ v: 1, lastVisitAt: Date.now() - 100 * HOUR }));
    await import('/src/styles/main.css');
    const { initI18n } = await import('/src/services/i18n.ts');
    await initI18n();
    const { NewsPanel } = await import('/src/components/NewsPanel.ts');
    const { clusterNews } = await import('/src/services/clustering.ts');
    const panel = new NewsPanel('politics', 'World News', undefined, { clusterNews: async items => clusterNews(items) });
    document.getElementById('runtime-harness')?.remove();
    document.body.style.cssText = 'overflow:auto;height:auto;display:block';
    const el = panel.getElement();
    el.style.cssText = 'width:420px;height:400px;min-height:400px;max-height:400px;margin:20px';
    document.body.append(el);
    const now = Date.now();
    // Every title shares no words with the others, so each stays its own story.
    const story = (i: number) => ({
      title: `Subject${i} outcome${i} location${i}`, source: 'BBC World', link: `https://example.test/${i}`,
      pubDate: new Date(now - (i + 1) * HOUR), isAlert: false,
    });
    const show = (ids: number[]) => panel.renderNews(ids.map(story));
    Object.assign(window, { showStories: show });
    show(Array.from({ length: stories }, (_, i) => i));
  }, { stories, HOUR });
  await expect(page.locator('.item.clustered').first()).toBeVisible();
  await expect.poll(() => unreadCount(page)).toBe(stories);
}

const showStories = (page: Page, ids: number[]) => page.evaluate(
  list => (window as unknown as { showStories: (ids: number[]) => void }).showStories(list), ids);

const unreadCount = (page: Page) => page.evaluate(async () => {
  const { activityTracker } = await import('/src/services/activity-tracker.ts');
  return activityTracker.getNewCount('politics');
});

/** Rows painted NEW, split by whether their headline is inside the panel's scroll region. */
const newRows = (page: Page) => page.locator('.panel-content').evaluate(content => {
  const region = content.getBoundingClientRect();
  const rows = [...content.querySelectorAll('.item')].map(row => {
    const title = row.querySelector('.item-title')!.getBoundingClientRect();
    const middle = (title.top + title.bottom) / 2;
    return { isNew: !!row.querySelector('.new-tag'), onScreen: middle >= region.top && middle <= region.bottom };
  });
  return {
    onScreen: rows.filter(row => row.onScreen).length,
    newOnScreen: rows.filter(row => row.onScreen && row.isNew).length,
    newOffScreen: rows.filter(row => !row.onScreen && row.isNew).length,
  };
});

/** Let late layout, scroll events and the 150 ms panel debounce finish. */
const settle = (page: Page) => page.waitForTimeout(500);

// 14 stories render directly. 40 use the windowed list.
for (const stories of [14, 40]) {
  test(`scrolling marks only the headlines reached as read (${stories} stories)`, async ({ page }, testInfo) => {
    await mountNewsPanel(page, stories);
    const first = await newRows(page);
    expect(first.newOnScreen).toBe(first.onScreen);
    expect(first.newOffScreen).toBeGreaterThan(0);

    await page.locator('.panel-content').hover();
    await page.mouse.wheel(0, 120);
    await expect.poll(async () => (await newRows(page)).newOnScreen).toBe(0);
    expect((await newRows(page)).newOffScreen).toBeGreaterThan(0);
    const afterScroll = await unreadCount(page);
    expect(afterScroll).toBeLessThanOrEqual(stories - first.onScreen);
    expect(afterScroll).toBeGreaterThan(0);
    await evidenceScreenshot(page.locator('.panel'), { path: testInfo.outputPath(`scrolled-${stories}.png`) });

    // Reading down to the end reaches every story.
    await expect.poll(async () => {
      await page.mouse.wheel(0, 120);
      return unreadCount(page);
    }, { intervals: [30], timeout: 30_000 }).toBe(0);
  });

  test(`a click marks only the headlines on screen as read (${stories} stories)`, async ({ page }) => {
    await mountNewsPanel(page, stories);
    const before = await newRows(page);
    await page.locator('.item .item-source').first().click();
    expect((await newRows(page)).newOnScreen).toBe(0);
    expect(await unreadCount(page)).toBe(stories - before.newOnScreen);
  });

  test(`re-rendering a scrolled panel marks nothing as read (${stories} stories)`, async ({ page }) => {
    await mountNewsPanel(page, stories);
    const content = page.locator('.panel-content');
    await content.hover();
    await page.mouse.wheel(0, 700);
    await expect.poll(() => content.evaluate(el => el.scrollTop)).toBeGreaterThan(400);
    await settle(page);
    const all = Array.from({ length: stories }, (_, i) => i);
    const unread = await unreadCount(page);

    await showStories(page, [...all, stories]);
    await settle(page);
    expect(await unreadCount(page)).toBe(unread + 1);

    // A shorter time range clamps the scroll position to a much smaller list.
    await showStories(page, all.slice(-5));
    await settle(page);
    await showStories(page, [...all, stories]);
    await settle(page);
    expect(await unreadCount(page)).toBe(unread + 1);
  });
}

test('a jump into rows that were not drawn yet marks them as read once they appear', async ({ page }) => {
  await mountNewsPanel(page, 96);
  const content = page.locator('.panel-content');
  await content.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await settle(page);
  const after = await newRows(page);
  expect(after.onScreen).toBeGreaterThan(0);
  expect(after.newOnScreen).toBe(0);
  const unread = await unreadCount(page);
  expect(unread).toBeGreaterThan(0);
  expect(unread).toBeLessThan(96);

  // Rows drawn by a re-render, not by the reader, stay unread.
  await showStories(page, Array.from({ length: 97 }, (_, i) => i + 100));
  await settle(page);
  expect(await unreadCount(page)).toBe(97);
});
