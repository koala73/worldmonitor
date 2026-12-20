import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { initTestI18n } from './helpers/i18n.mts';
import { NewsPanel } from '@/components/NewsPanel';
import { activityTracker, READ_STATE_KEY } from '@/services/activity-tracker';
import { clusterNews } from '@/services/clustering';
import type { NewsItem } from '@/types';

beforeAll(async () => {
  await initTestI18n();
});

const PREV_VISIT_MS = Date.parse('2026-12-20T10:00:00.000Z');
const NOW_MS = Date.parse('2026-12-20T12:00:00.000Z');

function makeItem(id: string, title: string, pubDateMs: number): NewsItem {
  return {
    source: 'Reuters',
    title,
    link: `https://example.com/${id}`,
    pubDate: new Date(pubDateMs),
    isAlert: false,
  } as NewsItem;
}

const OLD_STORY = makeItem('old-story', 'Central bank holds rates steady after quarterly review', PREV_VISIT_MS - 30 * 60_000);
const NEW_STORY = makeItem('new-story', 'Maritime corridor traffic surges following port reopening', PREV_VISIT_MS + 30 * 60_000);

let panel: NewsPanel | null = null;

function readPersistedVisit(): number | null {
  const raw = localStorage.getItem(READ_STATE_KEY);
  if (!raw) return null;
  return (JSON.parse(raw) as { lastVisitAt: number }).lastVisitAt;
}

async function settle(): Promise<void> {
  await vi.runAllTimersAsync();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW_MS);
  localStorage.clear();
  localStorage.setItem(READ_STATE_KEY, JSON.stringify({ v: 1, lastVisitAt: PREV_VISIT_MS }));
  activityTracker.clear();
  activityTracker._reloadReadStateForTests();
  vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('no network in test'))));
});

afterEach(() => {
  panel?.destroy();
  panel = null;
  activityTracker.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
  document.body.innerHTML = '';
});

function mountPanel(
  clusterImpl: (items: NewsItem[]) => Promise<ReturnType<typeof clusterNews>> = (items) => Promise.resolve(clusterNews(items)),
): NewsPanel {
  panel = new NewsPanel('politics', 'World News', undefined, {
    clusterNews: clusterImpl,
  });
  document.body.appendChild(panel.getElement());
  return panel;
}

const badge = () => panel!.getElement().querySelector<HTMLElement>('.panel-new-badge');
const content = () => panel!.getElement().querySelector<HTMLElement>('.panel-content')!;
const rowFor = (title: string) =>
  [...panel!.getElement().querySelectorAll('.item')].find((row) => row.querySelector('.item-title')?.textContent === title);

describe('NewsPanel loading and non-headline read state (#12795)', () => {
  it('hides the unread badge while loading and ignores clicks and scrolls until headlines return', async () => {
    const p = mountPanel();
    p.renderNews([OLD_STORY, NEW_STORY]);
    await settle();

    expect(badge()?.style.display).toBe('inline-flex');
    expect(badge()?.textContent).toBe('1 NEW');
    expect(rowFor(NEW_STORY.title)?.querySelector('.new-tag')).toBeTruthy();
    expect(rowFor(OLD_STORY.title)).toBeDefined();
    expect(rowFor(OLD_STORY.title)?.querySelector('.new-tag')).toBeNull();
    expect(readPersistedVisit()).toBe(PREV_VISIT_MS);

    p.showLoading();

    expect(content().querySelector('.panel-loading')).not.toBeNull();
    expect(badge()?.style.display).toBe('none');

    p.getElement().click();
    content().dispatchEvent(new Event('scroll'));

    expect(readPersistedVisit()).toBe(PREV_VISIT_MS);

    p.renderNews([OLD_STORY, NEW_STORY]);

    // After first paint, subsequent content writes debounce for 150ms; while
    // the loading view is still on screen, clicks must still be ignored.
    expect(content().querySelector('.panel-loading')).not.toBeNull();
    p.getElement().click();
    expect(readPersistedVisit()).toBe(PREV_VISIT_MS);

    await settle();

    expect(badge()?.style.display).toBe('inline-flex');
    expect(badge()?.textContent).toBe('1 NEW');
    expect(rowFor(NEW_STORY.title)?.querySelector('.new-tag')).toBeTruthy();
    expect(rowFor(OLD_STORY.title)).toBeDefined();
    expect(rowFor(OLD_STORY.title)?.querySelector('.new-tag')).toBeNull();

    p.getElement().click();

    expect(badge()?.style.display).toBe('none');
    expect(readPersistedVisit()).toBe(Date.now());
  });

  it('cancels in-flight clustering when showLoading is called', async () => {
    let resolveClusters!: (clusters: ReturnType<typeof clusterNews>) => void;
    const p = mountPanel(
      () => new Promise((resolve) => {
        resolveClusters = resolve;
      }),
    );

    p.renderNews([OLD_STORY, NEW_STORY]);
    p.showLoading();

    resolveClusters(clusterNews([OLD_STORY, NEW_STORY]));
    await settle();

    expect(content().querySelector('.panel-loading')).not.toBeNull();
    expect(content().querySelector('.item')).toBeNull();
    expect(badge()?.style.display).toBe('none');
  });

  it('hides the unread badge and ignores clicks in error and empty states', async () => {
    const p = mountPanel();
    p.renderNews([OLD_STORY, NEW_STORY]);
    await settle();

    expect(badge()?.textContent).toBe('1 NEW');

    p.showError('Feed unavailable');
    expect(badge()?.style.display).toBe('none');
    p.getElement().click();
    expect(readPersistedVisit()).toBe(PREV_VISIT_MS);

    p.renderNews([OLD_STORY, NEW_STORY]);
    await settle();
    expect(badge()?.style.display).toBe('inline-flex');
    expect(badge()?.textContent).toBe('1 NEW');

    p.renderFilteredEmpty('No items in time range');
    expect(badge()?.style.display).toBe('none');
    p.getElement().click();
    expect(readPersistedVisit()).toBe(PREV_VISIT_MS);
  });

  it('acknowledges clicks while flat headlines are visible before clustering finishes', () => {
    const p = mountPanel(() => new Promise(() => {}));
    p.renderNews([OLD_STORY, NEW_STORY]);

    expect(content().querySelectorAll('.item').length).toBe(2);

    p.getElement().click();
    expect(readPersistedVisit()).toBe(Date.now());
  });

  it('handles constructor showLoading safely and ignores clicks before headlines render', () => {
    const p = mountPanel();

    expect(content().querySelector('.panel-loading')).not.toBeNull();
    expect(badge()?.style.display).toBe('none');

    p.getElement().click();
    expect(readPersistedVisit()).toBe(PREV_VISIT_MS);
  });
});
