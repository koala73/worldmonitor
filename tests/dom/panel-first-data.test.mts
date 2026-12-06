/**
 * Panels feed the `wm:first-data` north star through `reportDataPainted()`,
 * called from a content-write callback so a debounced write counts when it
 * lands. Only fetched content still on screen at the next frame counts: a lock
 * CTA, a loading or error state that replaced it first, or a list of render
 * error cards never stops the clock.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { rum } = vi.hoisted(() => ({ rum: vi.fn() }));

vi.mock('@/bootstrap/debugbear-rum', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  reportFirstDataRum: rum,
}));

import { resetFirstDataForTesting } from '@/bootstrap/first-data-mark';
import { NewsPanel } from '@/components/NewsPanel';
import { Panel } from '@/components/Panel';
import { clusterNews } from '@/services/clustering';
import type { NewsItem } from '@/types';
import { unsafeRawHtml } from '@/utils/sanitize';

import { initTestI18n } from './helpers/i18n.mts';

const CONTENT_DEBOUNCE_MS = 150;
const ON_SCREEN = { top: 10, bottom: 210, left: 10, right: 410, width: 400, height: 200, x: 10, y: 10 } as DOMRect;

class DataPanel extends Panel {
  paint(html: string): void {
    this.setSafeContent(unsafeRawHtml(html, 'test fixture'), () => this.reportDataPainted());
  }
}

/** Debounce, then the reporter's frame and its after-paint timer. */
function settle(): void {
  vi.advanceTimersByTime(CONTENT_DEBOUNCE_MS);
  vi.advanceTimersByTime(100);
}

beforeAll(async () => {
  await initTestI18n();
});

beforeEach(() => {
  vi.useFakeTimers();
  resetFirstDataForTesting();
  rum.mockClear();
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(ON_SCREEN);
});

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Panel.reportDataPainted', () => {
  let panel: DataPanel;

  beforeEach(() => {
    panel = new DataPanel({ id: 'first-data-probe', title: 'Probe' });
    document.body.appendChild(panel.getElement());
  });

  afterEach(() => panel.destroy());

  it('reports the panel once the debounced write lands', () => {
    panel.paint('<p>Brent 81.20</p>');
    vi.advanceTimersByTime(CONTENT_DEBOUNCE_MS - 1);
    expect(rum).not.toHaveBeenCalled();

    settle();
    expect(rum).toHaveBeenCalledWith(expect.any(Number), 'first-data-probe');
  });

  it('does not report a locked panel', () => {
    panel.showLocked(['Live data']);
    panel.paint('<p>Brent 81.20</p>');
    settle();

    expect(rum).not.toHaveBeenCalled();
  });

  it('does not report content a lock replaced before it painted', () => {
    panel.paint('<p>Brent 81.20</p>');
    vi.advanceTimersByTime(CONTENT_DEBOUNCE_MS);
    panel.showLocked(['Live data']);
    vi.advanceTimersByTime(100);

    expect(rum).not.toHaveBeenCalled();
  });

  it('does not report content an error state replaced before it painted', () => {
    panel.paint('<p>Brent 81.20</p>');
    vi.advanceTimersByTime(CONTENT_DEBOUNCE_MS);
    panel.showError('Feed unavailable');
    vi.advanceTimersByTime(100);

    expect(rum).not.toHaveBeenCalled();
  });
});

describe('NewsPanel first data', () => {
  const item = (title: string): NewsItem => ({
    source: 'Reuters World',
    title,
    link: `https://example.com/${encodeURIComponent(title)}`,
    pubDate: new Date('2026-12-05T00:00:00.000Z'),
    isAlert: false,
  }) as NewsItem;

  function mountNews(): { panel: NewsPanel; renderClusters(clusters: unknown[]): void } {
    const panel = new NewsPanel('live-news', 'News');
    document.body.appendChild(panel.getElement());
    return { panel, renderClusters: (c) => (panel as unknown as { renderClusters(c: unknown[]): void }).renderClusters(c) };
  }

  it('reports rendered headlines', () => {
    const news = mountNews();
    news.renderClusters(clusterNews([item('Port approach closes after grounding')]));
    settle();

    expect(rum).toHaveBeenCalledWith(expect.any(Number), 'live-news');
  });

  it('reports a visible headline when the first one is scrolled out of view', () => {
    const above = { ...ON_SCREEN, top: -400, bottom: -300 } as DOMRect;
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) {
      return this.dataset.newsTitle === 'Scrolled past' ? above : ON_SCREEN;
    });
    const news = mountNews();
    (news.panel as unknown as { renderFlat(items: NewsItem[]): void })
      .renderFlat([item('Scrolled past'), item('Port approach closes after grounding')]);
    settle();

    expect(rum).toHaveBeenCalledWith(expect.any(Number), 'live-news');
  });

  it('does not report a row whose visible part the panel clips below the viewport', () => {
    const viewportBottom = window.innerHeight;
    const rect = (top: number, bottom: number) => ({ ...ON_SCREEN, top, bottom, y: top, height: bottom - top }) as DOMRect;
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('panel-content')) return rect(viewportBottom + 50, viewportBottom + 250);
      if (this.dataset.newsTitle === 'Scrolled past') return rect(-400, -300);
      // Straddles the viewport edge, but only its part below the edge is inside the panel.
      return rect(viewportBottom - 20, viewportBottom + 80);
    });
    const news = mountNews();
    (news.panel as unknown as { renderFlat(items: NewsItem[]): void })
      .renderFlat([item('Scrolled past'), item('Port approach closes after grounding')]);
    settle();

    expect(rum).not.toHaveBeenCalled();
  });

  it('does not report a list made only of render-error cards', () => {
    const news = mountNews();
    vi.spyOn(NewsPanel.prototype as unknown as { renderClusterHtml(): string }, 'renderClusterHtml')
      .mockImplementation(() => { throw new Error('bad cluster'); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    news.renderClusters(clusterNews([item('Port approach closes after grounding')]));
    settle();

    expect(news.panel.getElement().querySelector('.item-render-error')).not.toBeNull();
    expect(rum).not.toHaveBeenCalled();
  });
});
