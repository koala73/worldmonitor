import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppContext } from '@/app/app-context';
import { DataLoaderManager } from '@/app/data-loader';
import { NewsPanel } from '@/components/NewsPanel';
import { activityTracker, NEW_TAG_DURATION_MS, READ_STATE_KEY } from '@/services/activity-tracker';
import { clusterNews } from '@/services/clustering';
import type { NewsItem } from '@/types';
import { CLOUD_PREFS_APPLIED_EVENT } from '@/utils/cloud-prefs-events';
import { resolveScope } from '../../shared/tab-scope-resolve';
import { initTestI18n } from './helpers/i18n.mts';

const now = Date.UTC(2026, 11, 13, 12);
function article(title: string, minutesAgo: number): NewsItem {
  return {
    title, source: 'BBC World', link: `https://example.com/${minutesAgo}`,
    pubDate: new Date(now - minutesAgo * 60_000), isAlert: false,
  };
}
const recent = article('France rail strike ends after overnight talks', 18);
const older = article('Japan central bank holds interest rates', 120);
const arrival = article('Madrid opens a science museum', 5);
// The middle headline matches both others. At 7D it groups with London,
// then at 1H the older London report drops out and it groups with Paris.
const london = article('London rail strike disrupts trains', 120);
const combined = article('London rail strike disrupts trains and Paris flights', 30);
const paris = article('Paris rail strike disrupts flights', 15);
const japan = { countries: ['JP'], neighbours: false };
const groupHeadlines = vi.fn(async (items: NewsItem[]) => clusterNews(items));
const returningVisitor = (hoursAgo: number) => {
  localStorage.setItem(READ_STATE_KEY, JSON.stringify({ v: 1, lastVisitAt: now - hoursAgo * 3_600_000 }));
};

let panel: NewsPanel;
let ctx: Pick<AppContext, 'newsPanels' | 'newsByCategory' | 'currentTimeRange'>;
let loader: DataLoaderManager;

beforeAll(initTestI18n);
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  groupHeadlines.mockReset();
  panel = new NewsPanel('politics', 'World News', undefined, { clusterNews: groupHeadlines });
  document.body.appendChild(panel.getElement());
  ctx = { newsPanels: { politics: panel }, newsByCategory: {}, currentTimeRange: '7d' };
  loader = new DataLoaderManager(ctx as AppContext, { renderCriticalBanner: vi.fn(), refreshOpenCountryBrief: vi.fn() });
});

afterEach(() => {
  loader.destroy();
  panel.destroy();
  localStorage.clear();
  activityTracker._reloadReadStateForTests();
  vi.useRealTimers();
  document.body.innerHTML = '';
});

async function show(range: '1h' | '7d', count: number) {
  ctx.currentTimeRange = range;
  loader.applyTimeRangeFilterToNewsPanels();
  await vi.runAllTimersAsync();
  const el = panel.getElement();
  expect(el.querySelectorAll('.item.clustered')).toHaveLength(count);
  return el;
}

function delayGrouping() {
  let finish!: () => void;
  groupHeadlines.mockImplementationOnce(items => new Promise(resolve => {
    finish = () => resolve(clusterNews(items));
  }));
  return async () => {
    finish();
    await vi.runAllTimersAsync();
  };
}

function readerScroll(el: HTMLElement, top: number) {
  const content = el.querySelector('.panel-content')!;
  content.scrollTop = top;
  content.dispatchEvent(new Event('scroll'));
}

describe('World News activity across time ranges', () => {
  it('keeps read stories seen on 7D → 1H → 7D and flags only a new arrival', async () => {
    ctx.newsByCategory.politics = [recent, older];
    const el = await show('7d', 2);
    expect(el.querySelector('.new-tag')).toBeNull();
    el.click();
    await show('1h', 1);
    await show('7d', 2);
    expect(el.classList.contains('has-new')).toBe(false);
    expect(el.querySelector('.new-tag, .item-new, .item-new-highlight')).toBeNull();

    ctx.newsByCategory.politics = [arrival, recent, older];
    await show('7d', 3);
    expect(el.querySelectorAll('.new-tag')).toHaveLength(1);
    expect(el.querySelector('.item-new-highlight .item-title')?.textContent).toBe(arrival.title);
    expect(el.querySelector('.panel-new-badge')?.textContent).toMatch(/^1 /);
  });

  it.each(['Guardian World', 'Reuters World'])('keeps a read story seen when the older %s report drops out of its group', async source => {
    const other = { ...article(recent.title + ' with unions', 120), source };
    ctx.newsByCategory.politics = [recent, other];
    const el = await show('7d', 1);
    expect(el.querySelector('.item-title')?.textContent).toBe(source === 'Reuters World' ? other.title : recent.title);
    el.click();
    await show('1h', 1);
    expect(el.querySelector('.item-title')?.textContent).toBe(recent.title);
    expect(el.querySelector('.new-tag, .item-new')).toBeNull();
    expect(el.classList.contains('has-new')).toBe(false);
    await show('7d', 1);
    expect(el.querySelector('.new-tag, .item-new')).toBeNull();
  });

  it('distinguishes unrelated articles with identical timestamps and title prefixes', async () => {
    const first = article('What we know about the earthquake near Tokyo', 120);
    const second = { ...article('What we know about the Berlin transport strike', 120), link: 'https://example.com/strike' };
    ctx.newsByCategory.politics = [recent, first];
    const el = await show('7d', 2);
    await show('1h', 1);
    ctx.newsByCategory.politics = [recent, second];
    await show('7d', 2);
    expect(el.querySelector('.item-new .item-title')?.textContent).toBe(second.title);
    ctx.newsByCategory.politics = [first, second];
    await show('7d', 2);
    expect(el.querySelectorAll('.new-tag')).toHaveLength(1);
    expect(el.querySelector('.item-new .item-title')?.textContent).toBe(second.title);
  });

  it('acknowledges only the visible 1H article while grouping is still pending', async () => {
    returningVisitor(5);
    ctx.newsByCategory.politics = [recent, older];
    const el = await show('7d', 2);
    expect(el.querySelectorAll('.new-tag')).toHaveLength(2);

    const finish = delayGrouping();
    await show('1h', 0);
    const row = el.querySelector<HTMLElement>('.item:not(.clustered)');
    expect(row?.querySelector('.item-title')?.textContent).toBe(recent.title);
    expect(el.querySelector('.panel-new-badge')?.textContent).toMatch(/^1 /);
    row!.click();
    await finish();
    expect(el.querySelector('.item.clustered')).not.toBeNull();
    expect(el.classList.contains('has-new')).toBe(false);

    await show('7d', 2);
    expect(el.querySelectorAll('.new-tag')).toHaveLength(1);
    expect(el.querySelector('.item-new .item-title')?.textContent).toBe(older.title);
  });

  it('keeps a hidden story unread when clicked before the queued 7D list paints', async () => {
    returningVisitor(5);
    ctx.newsByCategory.politics = [recent, older];
    const el = await show('7d', 2);
    await show('1h', 1);
    ctx.currentTimeRange = '7d';
    loader.applyTimeRangeFilterToNewsPanels();
    await vi.advanceTimersByTimeAsync(1);
    expect(el.querySelectorAll('.item')).toHaveLength(1);
    el.click();
    await vi.runAllTimersAsync();
    expect(el.querySelectorAll('.item')).toHaveLength(2);
    expect(el.classList.contains('has-new')).toBe(true);
    expect(el.querySelectorAll('.item-new')).toHaveLength(1);
    expect(el.querySelector('.item-new .item-title')?.textContent).toBe(older.title);
  });

  it.each(['immediate', 'delayed'])('preserves an unread story across regrouping with %s initial grouping', async timing => {
    returningVisitor(1);
    ctx.newsByCategory.politics = [london, combined, paris];
    if (timing === 'delayed') {
      const finish = delayGrouping();
      const preview = await show('7d', 0);
      expect(preview.querySelectorAll('.item')).toHaveLength(3);
      await finish();
    }
    for (const [range, count] of [['7d', 2], ['1h', 1], ['7d', 2]] as const) {
      const el = await show(range, count);
      expect(el.querySelectorAll('.new-tag')).toHaveLength(1);
      expect(el.querySelector('.item-new .item-title')?.textContent).toBe(paris.title);
      expect(el.querySelector('.panel-new-badge')?.textContent).toMatch(/^1 /);
    }
    const short = await show('1h', 1);
    short.click();
    await show('7d', 2);
    expect(short.querySelector('.item-new, .new-tag')).toBeNull();
  });

  it('keeps the timer of a fresh arrival when it temporarily joins an older unread story', async () => {
    ctx.newsByCategory.politics = [arrival];
    const el = await show('7d', 1);
    ctx.newsByCategory.politics = [london, combined];
    await show('7d', 1);
    vi.advanceTimersByTime(NEW_TAG_DURATION_MS);
    ctx.newsByCategory.politics = [london, combined, paris];
    await show('7d', 2);
    expect(el.querySelector('.item-new-highlight .item-title')?.textContent).toBe(paris.title);
    await show('1h', 1);
    await show('7d', 2);
    expect(el.querySelectorAll('.new-tag')).toHaveLength(1);
    expect(el.querySelector('.item-new-highlight .item-title')?.textContent).toBe(paris.title);
  });

  it('does not acknowledge a separate story hidden behind the 1H headline', async () => {
    returningVisitor(1);
    const lead = { ...combined, source: 'Reuters World' };
    ctx.newsByCategory.politics = [london, lead, paris];
    const el = await show('7d', 2);
    expect(el.querySelector('.item-new .item-title')?.textContent).toBe(paris.title);
    await show('1h', 1);
    expect(el.querySelector('.item-title')?.textContent).toBe(lead.title);
    expect(el.querySelector('.new-tag')).toBeNull();
    el.click();
    await show('7d', 2);
    expect(el.querySelector('.item-new .item-title')?.textContent).toBe(paris.title);
  });

  it('keeps a new headline unread when it first arrives alongside a read report at 1H', async () => {
    ctx.newsByCategory.politics = [london, combined];
    const el = await show('7d', 1);
    el.click();
    await show('1h', 1);
    ctx.newsByCategory.politics = [london, combined, paris];
    await show('1h', 1);
    expect(el.querySelector('.item-new .item-title')?.textContent).toBe(paris.title);
    await show('7d', 2);
    expect(el.querySelectorAll('.new-tag')).toHaveLength(1);
    expect(el.querySelector('.item-new .item-title')?.textContent).toBe(paris.title);
  });

  it('does not relabel a read headline when a secondary report joins its group', async () => {
    const lead = { ...combined, source: 'Reuters World' };
    ctx.newsByCategory.politics = [lead];
    const el = await show('7d', 1);
    ctx.newsByCategory.politics = [paris, lead];
    await show('7d', 1);
    expect(el.querySelector('.item-title')?.textContent).toBe(lead.title);
    expect(el.querySelector('.item-new, .new-tag')).toBeNull();
    expect(el.classList.contains('has-new')).toBe(false);
  });

  it('ignores an empty 1H panel click before the first 7D headlines paint', async () => {
    returningVisitor(5);
    const previousVisit = localStorage.getItem(READ_STATE_KEY);
    ctx.newsByCategory.politics = [older, article('Berlin opens a rail line', 660)];
    const el = await show('1h', 0);
    el.querySelector<HTMLElement>('.panel-empty')!.click();
    await show('7d', 2);
    expect(localStorage.getItem(READ_STATE_KEY)).toBe(previousVisit);
    expect(el.querySelectorAll('.new-tag')).toHaveLength(1);
    expect(el.querySelector('.item-new .item-title')?.textContent).toBe(older.title);
  });

  it('keeps the previous visit when another news panel is read before World News loads', async () => {
    returningVisitor(5);
    ctx.newsByCategory.politics = [older];
    const el = await show('1h', 0);
    activityTracker.updateItems('europe', [{ id: 'another story' }]);
    activityTracker.markAsSeen('europe');
    activityTracker.unregister('europe');
    await show('7d', 1);
    expect(el.querySelector('.item-new .item-title')?.textContent).toBe(older.title);
  });

  it('still adopts a newer cloud visit after local interaction', async () => {
    returningVisitor(5);
    ctx.newsByCategory.politics = [older];
    const el = await show('1h', 0);
    activityTracker.updateItems('europe', [{ id: 'another story' }]);
    activityTracker.markAsSeen('europe');
    activityTracker.unregister('europe');
    returningVisitor(1);
    window.dispatchEvent(new CustomEvent(CLOUD_PREFS_APPLIED_EVENT, { detail: { keys: [READ_STATE_KEY] } }));
    expect(activityTracker.getPreviousVisitTime()).toBe(now - 3_600_000);
    await show('7d', 1);
    expect(el.querySelector('.item-new')).toBeNull();
  });

  it('keeps the right badge when switching between a windowed list and a short list', async () => {
    const archive = Array.from({ length: 16 }, (_, i) => article(`Headline${i}`, 65 + i));
    ctx.newsByCategory.politics = [recent, ...archive];
    const el = await show('7d', 17);
    expect(el.querySelector('.windowed-chunk')).not.toBeNull();
    await show('1h', 1);
    ctx.newsByCategory.politics = [recent, ...archive, older];
    await show('7d', 18);
    expect(el.querySelectorAll('.new-tag')).toHaveLength(1);
    expect(el.querySelector('.item-new .item-title')?.textContent).toBe(older.title);
    readerScroll(el, 10);
    expect(el.querySelector('.item-new, .new-tag')).toBeNull();
    await show('1h', 1);
    await show('7d', 18);
    expect(el.classList.contains('has-new')).toBe(false);
    expect(el.querySelector('.item-new, .new-tag')).toBeNull();
  });

  it('counts a grouped story once and keeps its away badge after a split until read', async () => {
    returningVisitor(5);
    const other = { ...article(recent.title + ' with unions', 120), source: 'Guardian World' };
    ctx.newsByCategory.politics = [other, recent];
    const el = await show('7d', 1);
    expect(el.querySelector('.panel-new-badge')?.textContent).toMatch(/^1 /);
    vi.advanceTimersByTime(NEW_TAG_DURATION_MS);
    await show('1h', 1);
    expect(el.querySelector('.new-tag')).not.toBeNull();
    el.click();
    await show('7d', 1);
    expect(el.querySelector('.new-tag, .item-new')).toBeNull();
  });

  it('keeps a story that predates the previous visit seen when the oldest source is hidden', async () => {
    returningVisitor(1);
    const other = { ...article(recent.title + ' with unions', 120), source: 'Guardian World' };
    ctx.newsByCategory.politics = [other, recent];
    const el = await show('7d', 1);
    expect(el.querySelector('.new-tag, .item-new')).toBeNull();
    await show('1h', 1);
    expect(el.querySelector('.new-tag, .item-new')).toBeNull();
  });

  it('does not acknowledge hidden articles when the feed is temporarily unavailable', async () => {
    returningVisitor(5);
    ctx.newsByCategory.politics = [older];
    const el = await show('7d', 1);
    ctx.newsByCategory.politics = [];
    await show('1h', 0);
    expect(el.querySelector('.panel-error-state')).not.toBeNull();
    expect(el.classList.contains('has-new')).toBe(false);
    el.click();
    ctx.newsByCategory.politics = [older];
    await show('7d', 1);
    expect(el.querySelector('.item-new .item-title')?.textContent).toBe(older.title);
  });

  it.each([
    { view: 'partial', initial: recent, focus: null, remaining: 1 },
    { view: 'empty', initial: article('Berlin opens a rail line', 360), focus: null, remaining: 0 },
    { view: 'empty under a country focus', initial: recent, focus: japan, remaining: 0 },
  ])('preserves unread status and badge age when the 1H view is $view', async ({ initial, focus, remaining }) => {
    ctx.newsByCategory.politics = [initial];
    const el = await show('7d', 1);
    ctx.newsByCategory.politics = [initial, older];
    await show('7d', 2);
    expect(el.querySelector('.item-new .item-title')?.textContent).toBe(older.title);

    if (focus) panel.applyScope({ scope: focus, ...resolveScope(focus) });
    await show('1h', remaining);
    if (focus) expect(el.querySelector('.panel-scope-empty')).not.toBeNull();
    expect(el.classList.contains('has-new')).toBe(false);
    el.click();
    vi.advanceTimersByTime(NEW_TAG_DURATION_MS);
    if (focus) panel.applyScope(null);
    await show('7d', 2);
    expect(el.classList.contains('has-new')).toBe(true);
    expect(el.querySelector('.panel-new-badge')?.textContent).toMatch(/^1 /);
    expect(el.querySelector('.item-new .item-title')?.textContent).toBe(older.title);
    expect(el.querySelector('.new-tag, .item-new-highlight')).toBeNull();
  });

  it('shows NEW when a fresh report takes over the headline of a read story', async () => {
    ctx.newsByCategory.politics = [london];
    const el = await show('7d', 1);
    el.click();
    ctx.newsByCategory.politics = [london, combined];
    await show('7d', 1);
    expect(el.querySelector('.item-new .item-title')?.textContent).toBe(combined.title);
    expect(el.querySelectorAll('.new-tag')).toHaveLength(1);
    vi.advanceTimersByTime(NEW_TAG_DURATION_MS);
    await show('7d', 1);
    expect(el.querySelector('.new-tag')).toBeNull();
  });

  it('keeps the away ribbon until read when a later report takes over the headline', async () => {
    returningVisitor(5);
    ctx.newsByCategory.politics = [london];
    const el = await show('7d', 1);
    ctx.newsByCategory.politics = [london, combined];
    await show('7d', 1);
    expect(el.querySelector('.item-title')?.textContent).toBe(combined.title);
    vi.advanceTimersByTime(NEW_TAG_DURATION_MS);
    await show('7d', 1);
    expect(el.querySelectorAll('.new-tag')).toHaveLength(1);
    el.click();
    await show('7d', 1);
    expect(el.querySelector('.new-tag, .item-new')).toBeNull();
  });

  it.each(['pending', 'failed'])('keeps a new headline unread when the read preview it joins had %s grouping', async outcome => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    groupHeadlines.mockImplementationOnce(() => outcome === 'failed'
      ? Promise.reject(new Error('worker failed')) : new Promise(() => {}));
    ctx.newsByCategory.politics = [combined];
    const el = await show('7d', 0);
    el.click();
    ctx.newsByCategory.politics = [combined, paris];
    await show('7d', 1);
    expect(el.querySelector('.item-new .item-title')?.textContent).toBe(paris.title);
    expect(el.querySelector('.panel-new-badge')?.textContent).toMatch(/^1 /);
    vi.mocked(console.warn).mockRestore();
  });

  it('ignores a scroll event that a re-render caused', async () => {
    returningVisitor(5);
    ctx.newsByCategory.politics = [recent, older];
    const el = await show('7d', 2);
    readerScroll(el, 0);
    expect(el.querySelectorAll('.new-tag')).toHaveLength(2);
    readerScroll(el, 10);
    expect(el.querySelector('.new-tag')).toBeNull();
  });

  it('leaves headlines unread when a replay loading panel is clicked', async () => {
    returningVisitor(5);
    ctx.newsByCategory.politics = [older];
    const el = await show('7d', 1);
    const previousVisit = localStorage.getItem(READ_STATE_KEY);
    panel.showLoading();
    expect(el.classList.contains('has-new')).toBe(false);
    el.click();
    expect(localStorage.getItem(READ_STATE_KEY)).toBe(previousVisit);
    await show('7d', 1);
    expect(el.querySelectorAll('.new-tag')).toHaveLength(1);
  });

  it('keeps an error on screen when the grouping it interrupted finishes', async () => {
    ctx.newsByCategory.politics = [recent, older];
    const finish = delayGrouping();
    const el = await show('7d', 0);
    panel.showError('All sources disabled');
    await finish();
    expect(el.querySelector('.panel-error-state')).not.toBeNull();
    expect(el.querySelector('.item')).toBeNull();
    expect(el.classList.contains('has-new')).toBe(false);
  });

  it('keeps the loader on screen when the grouping it interrupted finishes', async () => {
    returningVisitor(5);
    ctx.newsByCategory.politics = [recent, older];
    const finish = delayGrouping();
    const el = await show('7d', 0);
    panel.showLoading();
    await finish();
    expect(el.querySelector('.panel-loading')).not.toBeNull();
    expect(el.querySelector('.item')).toBeNull();
    expect(el.classList.contains('has-new')).toBe(false);
    expect(el.querySelector<HTMLElement>('.panel-new-badge')?.style.display).toBe('none');
  });

  it('keeps tracking headlines that a locked panel still holds', async () => {
    returningVisitor(5);
    ctx.newsByCategory.politics = [older];
    const el = await show('7d', 1);
    panel.showLocked();
    panel.showError('Feed unavailable');
    panel.showLoading();
    panel.unlockPanel();
    expect(activityTracker.getNewCount('politics')).toBe(1);
    expect(el.querySelectorAll('.new-tag')).toHaveLength(1);
    el.click();
    expect(el.querySelector('.new-tag')).toBeNull();
  });
});

describe('reading a preview before grouping', () => {
  afterEach(() => activityTracker.unregister('preview'));

  it.each(['read', 'unreached'])('keeps an unreached report unread when the %s report leads the group', (lead) => {
    activityTracker.updateItems('preview', [{ id: 'read' }, { id: 'unreached' }]);
    activityTracker.markAsSeen('preview', [0]);
    activityTracker.updateItems('preview', [{ id: lead, articleIds: ['read', 'unreached'] }]);
    expect(activityTracker.isUnread('preview', 'read')).toBe(false);
    expect(activityTracker.isUnread('preview', 'unreached')).toBe(true);
    expect(activityTracker.getNewCount('preview')).toBe(lead === 'unreached' ? 1 : 0);
  });

  it.each([
    ['separate preview rows', [{ id: 'a' }, { id: 'b' }]],
    ['separate groups', [{ id: 'a', articleIds: ['a'] }, { id: 'b', articleIds: ['b'] }]],
  ])('keeps an unreached report unread when an unread story splits into %s', (_, split) => {
    activityTracker.updateItems('preview', [{ id: 'a', articleIds: ['a', 'b'] }]);
    activityTracker.updateItems('preview', split);
    activityTracker.markAsSeen('preview', [0]);
    expect(activityTracker.isUnread('preview', 'a')).toBe(false);
    expect(activityTracker.isUnread('preview', 'b')).toBe(true);
    activityTracker.updateItems('preview', [{ id: 'b', articleIds: ['b'] }, { id: 'a', articleIds: ['a'] }]);
    expect(activityTracker.getUnreadItemId('preview', 0)).toBe('b');
  });

  it('keeps a read story read when it splits', () => {
    activityTracker.updateItems('preview', [{ id: 'a', articleIds: ['a', 'b'] }]);
    activityTracker.markAsSeen('preview');
    activityTracker.updateItems('preview', [{ id: 'a' }, { id: 'b' }]);
    expect(activityTracker.getNewCount('preview')).toBe(0);
  });
});

describe('activity history limit', () => {
  const rows = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => ({ id: `${prefix}${i}` }));
  afterEach(() => activityTracker.unregister('limit'));

  it('remembers 1,000 hidden articles, then forgets the longest-hidden first', () => {
    activityTracker.updateItems('limit', [{ id: 'visible' }, { id: 'hidden' }]);
    activityTracker.markAsSeen('limit');
    // 'hidden' plus 999 newer hidden articles is exactly the limit.
    activityTracker.updateItems('limit', [{ id: 'visible' }, ...rows('a', 999)]);
    activityTracker.updateItems('limit', [{ id: 'visible' }]);
    expect(activityTracker.isUnread('limit', 'a0')).toBe(true);
    activityTracker.updateItems('limit', [{ id: 'visible' }, { id: 'extra' }]);
    activityTracker.updateItems('limit', [{ id: 'visible' }]);
    activityTracker.updateItems('limit', [{ id: 'visible' }, { id: 'hidden' }]);
    expect(activityTracker.getUnreadItemId('limit', 0)).toBeUndefined();
    expect(activityTracker.getUnreadItemId('limit', 1)).toBe('hidden');
  });

  it('still remembers an article at the limit', () => {
    activityTracker.updateItems('limit', [{ id: 'visible' }, { id: 'hidden' }]);
    activityTracker.markAsSeen('limit');
    activityTracker.updateItems('limit', [{ id: 'visible' }, ...rows('a', 999)]);
    activityTracker.updateItems('limit', [{ id: 'visible' }]);
    activityTracker.updateItems('limit', [{ id: 'visible' }, { id: 'hidden' }]);
    expect(activityTracker.getUnreadItemId('limit', 1)).toBeUndefined();
  });
});
