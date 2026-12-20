import { expect, test } from '@playwright/test';

test.describe('NewsPanel re-render scroll clamping (#12794)', () => {
  test('windowed re-render while scrolled down keeps new stories unread until real reader input', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.route('**/api/**', route => route.fulfill({ json: {} }));
    await page.goto('/tests/runtime-harness.html');

    const result = await page.evaluate(async () => {
      localStorage.removeItem('wm-read-state-v1');
      await import('/src/styles/main.css');
      const { initI18n } = await import('/src/services/i18n.ts');
      await initI18n();
      document.getElementById('runtime-harness')?.remove();
      document.body.style.cssText = 'margin:0;padding:16px;background:#0b0f14;color:#e5e7eb;overflow:auto;height:auto;display:block';

      const { NewsPanel } = await import('/src/components/NewsPanel.ts');
      const { activityTracker, READ_STATE_KEY } = await import('/src/services/activity-tracker.ts');

      const readLastVisitAt = (): number => {
        window.dispatchEvent(new Event('beforeunload'));
        const raw = localStorage.getItem(READ_STATE_KEY);
        return raw ? (JSON.parse(raw) as { lastVisitAt: number }).lastVisitAt : 0;
      };

      const panelId = 'test-windowed-rerender-scroll';
      const panel = new NewsPanel(panelId, 'World News', undefined, {
        clusterNews: async (items) => items.map((item) => ({
          id: item.link,
          primaryTitle: item.title,
          primarySource: item.source,
          primaryLink: item.link,
          sourceCount: 1,
          uniquePublisherCount: 1,
          topSources: [{ name: item.source, tier: 1, url: item.link }],
          allItems: [item],
          firstSeen: item.pubDate,
          lastUpdated: item.pubDate,
          isAlert: item.isAlert,
        })),
      });
      const el = panel.getElement();
      el.style.cssText = 'width:420px;height:360px;min-height:360px;max-height:360px;display:flex;flex-direction:column;';
      document.body.appendChild(el);

      const content = el.querySelector<HTMLElement>('.panel-content')!;
      const badge = el.querySelector<HTMLElement>('.panel-new-badge')!;

      const makeItem = (i: number, pubDateMs: number) => ({
        source: `Wire ${i % 5}`,
        title: `Story ${i}: headline text for windowed scroll verification`,
        link: `https://example.test/story-${i}`,
        pubDate: new Date(pubDateMs),
        isAlert: false,
      });

      const baseTime = Date.now() - 60_000;
      const initialItems = Array.from({ length: 49 }, (_, i) => makeItem(i, baseTime - i * 1000));

      const waitFrames = async (count = 4) => {
        for (let i = 0; i < count; i++) {
          await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        }
      };

      const renderAndSettle = async (items: ReturnType<typeof makeItem>[]) => {
        panel.renderNews(items);
        await new Promise<void>(resolve => setTimeout(resolve, 250));
        await waitFrames(4);
      };

      await renderAndSettle(initialItems);

      for (let step = 0; step < 12; step++) {
        content.scrollTop = content.scrollHeight;
        await waitFrames(3);
      }

      const scrollTopBeforeRerender = content.scrollTop;
      const countAfterReaderScroll = activityTracker.getNewCount(panelId);
      const lastVisitBeforeRerender = readLastVisitAt();

      await new Promise<void>(resolve => setTimeout(resolve, 25));

      const updatedItems = [makeItem(1000, Date.now()), ...initialItems];
      await renderAndSettle(updatedItems);

      const scrollTopAfterRerender = content.scrollTop;
      const countAfterRerender = activityTracker.getNewCount(panelId);
      const badgeVisibleAfterRerender = getComputedStyle(badge).display !== 'none';
      const badgeTextAfterRerender = badge.textContent?.trim() ?? '';
      const lastVisitAfterRerender = readLastVisitAt();

      await new Promise<void>(resolve => setTimeout(resolve, 25));
      content.scrollTop = scrollTopAfterRerender + 120;
      await waitFrames(3);
      const countAfterRealScroll = activityTracker.getNewCount(panelId);
      const badgeVisibleAfterRealScroll = getComputedStyle(badge).display !== 'none';
      const lastVisitAfterRealScroll = readLastVisitAt();

      for (let step = 0; step < 12; step++) {
        content.scrollTop = content.scrollHeight;
        await waitFrames(3);
      }
      const secondItems = [makeItem(1001, Date.now() + 1000), ...updatedItems];
      await renderAndSettle(secondItems);
      const countAfterSecondRerender = activityTracker.getNewCount(panelId);

      el.click();
      await waitFrames(2);
      const countAfterClick = activityTracker.getNewCount(panelId);

      panel.destroy();

      return {
        scrollTopBeforeRerender,
        scrollTopAfterRerender,
        countAfterReaderScroll,
        countAfterRerender,
        badgeVisibleAfterRerender,
        badgeTextAfterRerender,
        lastVisitBeforeRerender,
        lastVisitAfterRerender,
        countAfterRealScroll,
        badgeVisibleAfterRealScroll,
        lastVisitAfterRealScroll,
        countAfterSecondRerender,
        countAfterClick,
      };
    });

    expect(result.scrollTopBeforeRerender).toBeGreaterThan(1000);
    expect(result.scrollTopAfterRerender).toBeLessThan(result.scrollTopBeforeRerender);
    expect(result.countAfterReaderScroll).toBe(0);
    expect(result.countAfterRerender).toBe(1);
    expect(result.badgeVisibleAfterRerender).toBe(true);
    expect(result.badgeTextAfterRerender).toContain('1');
    expect(result.lastVisitAfterRerender).toBe(result.lastVisitBeforeRerender);
    expect(result.countAfterRealScroll).toBe(0);
    expect(result.badgeVisibleAfterRealScroll).toBe(false);
    expect(result.lastVisitAfterRealScroll).toBeGreaterThan(result.lastVisitBeforeRerender);
    expect(result.countAfterSecondRerender).toBe(1);
    expect(result.countAfterClick).toBe(0);
  });

  test('direct-rendered re-render that shrinks a scrolled list keeps new stories unread', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.route('**/api/**', route => route.fulfill({ json: {} }));
    await page.goto('/tests/runtime-harness.html');

    const result = await page.evaluate(async () => {
      localStorage.removeItem('wm-read-state-v1');
      await import('/src/styles/main.css');
      const { initI18n } = await import('/src/services/i18n.ts');
      await initI18n();
      document.getElementById('runtime-harness')?.remove();
      document.body.style.cssText = 'margin:0;padding:16px;background:#0b0f14;color:#e5e7eb;overflow:auto;height:auto;display:block';

      const { NewsPanel } = await import('/src/components/NewsPanel.ts');
      const { activityTracker } = await import('/src/services/activity-tracker.ts');

      const panelId = 'test-direct-rerender-scroll';
      const panel = new NewsPanel(panelId, 'World News', undefined, {
        clusterNews: async (items) => items.map((item) => ({
          id: item.link,
          primaryTitle: item.title,
          primarySource: item.source,
          primaryLink: item.link,
          sourceCount: 1,
          uniquePublisherCount: 1,
          topSources: [{ name: item.source, tier: 1, url: item.link }],
          allItems: [item],
          firstSeen: item.pubDate,
          lastUpdated: item.pubDate,
          isAlert: item.isAlert,
        })),
      });
      const el = panel.getElement();
      el.style.cssText = 'width:420px;height:260px;min-height:260px;max-height:260px;display:flex;flex-direction:column;';
      document.body.appendChild(el);

      const content = el.querySelector<HTMLElement>('.panel-content')!;

      const makeItem = (i: number, pubDateMs: number) => ({
        source: `Desk ${i % 4}`,
        title: `Direct render headline ${i} covering topic ${i * 31}`,
        link: `https://example.test/direct-${i}`,
        pubDate: new Date(pubDateMs),
        isAlert: false,
      });

      const waitFrames = async (count = 4) => {
        for (let i = 0; i < count; i++) {
          await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        }
      };

      const renderAndSettle = async (items: ReturnType<typeof makeItem>[]) => {
        panel.renderNews(items);
        await new Promise<void>(resolve => setTimeout(resolve, 250));
        await waitFrames(4);
      };

      const baseTime = Date.now() - 60_000;
      const initialItems = Array.from({ length: 14 }, (_, i) => makeItem(i, baseTime - i * 1000));
      await renderAndSettle(initialItems);

      content.scrollTop = content.scrollHeight;
      await waitFrames(3);
      const scrollTopBeforeRerender = content.scrollTop;

      const shorterItems = [makeItem(500, Date.now()), ...initialItems.slice(0, 4)];
      await renderAndSettle(shorterItems);

      const scrollTopAfterRerender = content.scrollTop;
      const countAfterRerender = activityTracker.getNewCount(panelId);

      content.scrollTop = scrollTopAfterRerender === 0 ? 40 : 0;
      await waitFrames(3);
      const countAfterRealScroll = activityTracker.getNewCount(panelId);

      const scrollTopBeforeNonClampingRerender = content.scrollTop;
      await renderAndSettle([makeItem(600, Date.now()), ...shorterItems]);
      const scrollTopAfterNonClampingRerender = content.scrollTop;
      const countAfterNonClampingRerender = activityTracker.getNewCount(panelId);

      content.scrollTop = scrollTopAfterNonClampingRerender + 1;
      await waitFrames(3);
      const countAfterSmallScroll = activityTracker.getNewCount(panelId);

      panel.destroy();

      return {
        scrollTopBeforeRerender,
        scrollTopAfterRerender,
        countAfterRerender,
        countAfterRealScroll,
        scrollTopBeforeNonClampingRerender,
        scrollTopAfterNonClampingRerender,
        countAfterNonClampingRerender,
        countAfterSmallScroll,
      };
    });

    expect(result.scrollTopBeforeRerender).toBeGreaterThan(200);
    expect(result.scrollTopAfterRerender).toBeLessThan(result.scrollTopBeforeRerender);
    expect(result.countAfterRerender).toBe(1);
    expect(result.countAfterRealScroll).toBe(0);
    expect(result.scrollTopAfterNonClampingRerender).toBe(result.scrollTopBeforeNonClampingRerender);
    expect(result.countAfterNonClampingRerender).toBe(1);
    expect(result.countAfterSmallScroll).toBe(0);
  });
});
