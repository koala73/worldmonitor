/**
 * `wm:first-data` is the dashboard north star: when the first real data a
 * visitor can see is painted. It must fire once, only for on-screen content,
 * and never for a page that was hidden when the data painted.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { rum } = vi.hoisted(() => ({ rum: vi.fn() }));

vi.mock('@/bootstrap/debugbear-rum', () => ({ reportFirstDataRum: rum }));
vi.mock('@/config/variant', () => ({ SITE_VARIANT: 'full' }));

import { FIRST_DATA_MARK, reportFirstData, resetFirstDataForTesting } from '@/bootstrap/first-data-mark';
import { paintShellWorldBrief } from '@/bootstrap/shell-world-brief';

const ON_SCREEN = { top: 10, bottom: 210, left: 10, right: 410, width: 400, height: 200, x: 10, y: 10 } as DOMRect;

function element(rect: Partial<DOMRect> = ON_SCREEN, connected = true): HTMLElement {
  const el = document.createElement('div');
  if (connected) document.body.appendChild(el);
  el.getBoundingClientRect = () => ({ ...ON_SCREEN, ...rect, toJSON: () => ({}) }) as DOMRect;
  return el;
}

async function nextFrame(): Promise<void> {
  await new Promise<void>((done) => requestAnimationFrame(() => setTimeout(done, 0)));
}

const marks = (): PerformanceEntry[] => performance.getEntriesByName(FIRST_DATA_MARK, 'mark');

describe('reportFirstData', () => {
  beforeEach(() => {
    resetFirstDataForTesting();
    performance.clearMarks(FIRST_DATA_MARK);
    rum.mockClear();
    document.body.innerHTML = '';
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses the paint time of content that was on screen before this script ran', async () => {
    reportFirstData('shell-brief', element(), 5);
    await nextFrame();
    expect(marks()[0]!.startTime).toBe(5);
    expect(rum).toHaveBeenCalledWith(5, 'shell-brief');
  });

  it('keeps an earlier paint when the app replaces the content in the next frame', async () => {
    const painted = element();
    reportFirstData('shell-brief', painted, 5);
    painted.remove();
    await nextFrame();
    expect(rum).toHaveBeenCalledWith(5, 'shell-brief');
  });

  it('keeps an earlier paint that the visitor scrolled away before this script ran', async () => {
    reportFirstData('shell-brief', element({ top: -500, bottom: -300 }), 5);
    await nextFrame();
    expect(rum).toHaveBeenCalledWith(5, 'shell-brief');
  });

  it('drops an earlier paint that happened while the page was hidden', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    reportFirstData('shell-brief', element(), performance.now() + 1);
    await nextFrame();
    expect(marks()).toHaveLength(0);
    expect(rum).not.toHaveBeenCalled();
  });

  it('marks the next frame once and sends the source to RUM', async () => {
    reportFirstData('insights', element());
    reportFirstData('live-news', element());
    await nextFrame();
    await nextFrame();

    expect(marks()).toHaveLength(1);
    expect((marks()[0] as PerformanceMark).detail).toEqual({ source: 'insights' });
    expect(rum).toHaveBeenCalledTimes(1);
    expect(rum).toHaveBeenCalledWith(Math.round(marks()[0]!.startTime), 'insights');
  });

  it('ignores content that is off screen, empty or detached, and keeps waiting for real content', async () => {
    reportFirstData('below-fold', element({ top: 5000, bottom: 5200 }));
    reportFirstData('collapsed', element({ width: 0, height: 0 }));
    reportFirstData('detached', element(ON_SCREEN, false));
    reportFirstData('missing', null);
    await nextFrame();
    expect(marks()).toHaveLength(0);
    expect(rum).not.toHaveBeenCalled();

    reportFirstData('markets', element());
    await nextFrame();
    expect(marks()).toHaveLength(1);
    expect(rum).toHaveBeenCalledWith(expect.any(Number), 'markets');
  });

  it('lets a later candidate win when the first is removed before its frame', async () => {
    const replaced = element();
    reportFirstData('shell-brief', replaced);
    replaced.remove();
    reportFirstData('insights', element());
    await nextFrame();

    expect(marks()).toHaveLength(1);
    expect(rum).toHaveBeenCalledTimes(1);
    expect(rum).toHaveBeenCalledWith(expect.any(Number), 'insights');
  });

  it('lets a later candidate win when the first is replaced later in its own frame', async () => {
    const replaced = element();
    reportFirstData('shell-brief', replaced);
    // Runs after the reporter's frame callback, before the frame paints.
    await new Promise<void>((done) => requestAnimationFrame(() => {
      replaced.remove();
      done();
    }));
    await nextFrame();
    expect(rum).not.toHaveBeenCalled();

    reportFirstData('insights', element());
    await nextFrame();
    expect(rum).toHaveBeenCalledTimes(1);
    expect(rum).toHaveBeenCalledWith(expect.any(Number), 'insights');
  });

  it('keeps a paint that reached the screen before the tab was hidden', async () => {
    reportFirstData('insights', element());
    // Runs after the reporter's frame callback in the same frame, before its timer.
    await new Promise<void>((done) => requestAnimationFrame(() => {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      done();
    }));
    await nextFrame();

    expect(marks()).toHaveLength(1);
    expect(rum).toHaveBeenCalledWith(expect.any(Number), 'insights');
  });

  it('drops the timing when the page was hidden before the data painted', async () => {
    reportFirstData('insights', element());
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    await nextFrame();

    expect(marks()).toHaveLength(0);
    expect(rum).not.toHaveBeenCalled();
  });
});

describe('shell World Brief first data', () => {
  const INDEX_HTML = readFileSync(resolve(__dirname, '../../index.html'), 'utf8');

  beforeEach(() => {
    resetFirstDataForTesting();
    performance.clearMarks(FIRST_DATA_MARK);
    rum.mockClear();
    const app = INDEX_HTML.match(/<div id="app">[\s\S]*?<\/div>\s*<aside id="country-deep-dive-panel"/);
    if (!app) throw new Error('index.html skeleton not found');
    document.body.innerHTML = app[0].replace(/<aside id="country-deep-dive-panel"$/, '');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('counts the brief painted into the boot skeleton as the first data', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(ON_SCREEN);
    expect(paintShellWorldBrief(document, 'Markets slid as ceasefire talks stalled in the region.')).toBe(true);
    await nextFrame();

    expect(marks()).toHaveLength(1);
    expect(rum).toHaveBeenCalledWith(expect.any(Number), 'shell-brief');
  });

  it('does not count a brief that was rejected', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(ON_SCREEN);
    expect(paintShellWorldBrief(document, '')).toBe(false);
    await nextFrame();

    expect(marks()).toHaveLength(0);
    expect(rum).not.toHaveBeenCalled();
  });
});
