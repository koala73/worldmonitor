// @vitest-environment jsdom

/**
 * #12024: a wide table was clipped by the bubble with no way to reach its
 * last columns. It now scrolls inside its own box, and the box marks the side
 * that has more columns past the edge so the stylesheet can fade it.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { initTestI18n } from './helpers/i18n.mts';

vi.mock('@/utils/after-paint', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/utils/after-paint')>(),
  yieldToMain: () => Promise.resolve(),
}));
vi.mock('@/services/premium-fetch', () => ({ premiumFetch: vi.fn() }));

import { premiumFetch } from '@/services/premium-fetch';
import { ChatAnalystPanel } from '@/components/ChatAnalystPanel';
import { markTableOverflow } from '@/utils/analyst-table-scroll';

const WIDE_TABLE = [
  '| Country | Score | 24h | Unrest | Conflict | Main driver |',
  '|---|---|---|---|---|---|',
  '| Iran | 71 | +2 | 40 | 60 | Strikes on energy sites |',
  '| Venezuela | 58 | 0 | 55 | 20 | Post-election unrest |',
].join('\n');

function streamOf(...events: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(`data: ${event}\n`));
      controller.close();
    },
  }));
}

/** A scroll box whose content is `content` px wide inside `box` px. */
function geometry(el: HTMLElement, { box, content, scrollLeft = 0, rtl = false }: { box: number; content: number; scrollLeft?: number; rtl?: boolean }): void {
  Object.defineProperty(el, 'clientWidth', { configurable: true, get: () => box });
  Object.defineProperty(el, 'scrollWidth', { configurable: true, get: () => content });
  el.scrollLeft = scrollLeft;
  Object.defineProperty(el, 'scrollLeft', { configurable: true, writable: true, value: scrollLeft });
  el.style.direction = rtl ? 'rtl' : 'ltr';
}

function scrollBox(): HTMLElement {
  const root = document.createElement('div');
  root.innerHTML = '<div class="chat-table-scroll"><table><tr><td>x</td></tr></table></div>';
  document.body.append(root);
  return root.querySelector<HTMLElement>('.chat-table-scroll')!;
}

beforeAll(initTestI18n);

afterEach(() => {
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0));
  document.body.replaceChildren();
});

describe('ChatAnalystPanel wide tables (#12024)', () => {
  it('wraps a rendered answer table in its scroll box', async () => {
    vi.mocked(premiumFetch).mockImplementation(async () => streamOf(JSON.stringify({ delta: WIDE_TABLE }), '{"done":true}'));
    const panel = new ChatAnalystPanel();
    document.body.append(panel.getElement());
    await panel.send('Compare Iran and Venezuela in a table.');
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
    const body = [...panel.getElement().querySelectorAll<HTMLElement>('.chat-msg-assistant .chat-msg-body')].pop()!;
    const box = body.querySelector('.chat-table-scroll');
    expect(box?.firstElementChild?.tagName).toBe('TABLE');
    expect(box?.querySelectorAll('th')).toHaveLength(6);
    panel.destroy();
  });

  it('marks a wide table while the answer is still streaming', async () => {
    const width = (value: number) => ({ configurable: true, get: () => value });
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', width(352));
    Object.defineProperty(HTMLElement.prototype, 'scrollWidth', width(404));
    try {
      // The stream sends the table and stays open, so only streaming frames render.
      vi.mocked(premiumFetch).mockImplementation(async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ delta: WIDE_TABLE })}\n`)); },
      })));
      vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 0; });
      const panel = new ChatAnalystPanel();
      document.body.append(panel.getElement());
      void panel.send('Compare Iran and Venezuela in a table.');
      await vi.waitFor(() => {
        expect(panel.getElement().querySelector('.chat-msg-assistant .chat-table-scroll')).not.toBeNull();
      });
      const box = panel.getElement().querySelector<HTMLElement>('.chat-msg-assistant .chat-table-scroll')!;
      expect(box.classList.contains('more-right')).toBe(true);
      panel.destroy();
    } finally {
      delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
      delete (HTMLElement.prototype as { scrollWidth?: number }).scrollWidth;
    }
  });
});

describe('ChatAnalystPanel keeps a table\'s scroll position while the answer renders', () => {
  it('restores each table\'s offset on the next streaming frame and on the final render', async () => {
    const offsets = new WeakMap<Element, number>();
    const scrollLeft = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollLeft')!;
    Object.defineProperty(Element.prototype, 'scrollLeft', {
      configurable: true,
      get(this: Element) { return offsets.get(this) ?? 0; },
      set(this: Element, value: number) { offsets.set(this, value); },
    });
    const encoder = new TextEncoder();
    let push: (delta: string | null) => void = () => {};
    try {
      vi.mocked(premiumFetch).mockImplementation(async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          push = (delta) => {
            if (delta === null) {
              controller.enqueue(encoder.encode('data: {"done":true}\n'));
              controller.close();
            } else {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ delta })}\n`));
            }
          };
        },
      })));
      vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 0; });
      const panel = new ChatAnalystPanel();
      document.body.append(panel.getElement());
      const sent = panel.send('Compare Iran and Venezuela in a table.');
      const box = () => panel.getElement().querySelector<HTMLElement>('.chat-msg-assistant .chat-table-scroll');
      await vi.waitFor(() => expect(push).not.toBe(undefined));
      push(WIDE_TABLE);
      await vi.waitFor(() => expect(box()).not.toBeNull());
      const first = box()!;
      first.scrollLeft = -40; // a right-to-left table scrolls to negative offsets

      push('\n\nMore text.');
      await vi.waitFor(() => expect(box()).not.toBe(first));
      expect(box()!.scrollLeft).toBe(-40);

      const second = box()!;
      push(null);
      await sent;
      await vi.waitFor(() => expect(box()).not.toBe(second));
      expect(box()!.scrollLeft).toBe(-40);
      panel.destroy();
    } finally {
      Object.defineProperty(Element.prototype, 'scrollLeft', scrollLeft);
    }
  });
});

describe('markTableOverflow (#12024)', () => {
  it('marks nothing when the table fits', () => {
    const box = scrollBox();
    geometry(box, { box: 352, content: 352 });
    markTableOverflow(document.body);
    expect([...box.classList].sort()).toEqual(['chat-table-scroll']);
  });

  it('marks the right edge of a left-to-right table, then both edges, then the left edge as it scrolls', () => {
    const box = scrollBox();
    geometry(box, { box: 352, content: 404 });
    markTableOverflow(document.body);
    expect(box.classList.contains('more-right')).toBe(true);
    expect(box.classList.contains('more-left')).toBe(false);

    box.scrollLeft = 20;
    box.dispatchEvent(new Event('scroll'));
    expect([box.classList.contains('more-left'), box.classList.contains('more-right')]).toEqual([true, true]);

    box.scrollLeft = 52;
    box.dispatchEvent(new Event('scroll'));
    expect([box.classList.contains('more-left'), box.classList.contains('more-right')]).toEqual([true, false]);
  });

  it('marks the left edge of a right-to-left table, which scrolls toward negative offsets', () => {
    const box = scrollBox();
    geometry(box, { box: 352, content: 404, rtl: true });
    markTableOverflow(document.body);
    expect([box.classList.contains('more-left'), box.classList.contains('more-right')]).toEqual([true, false]);

    box.scrollLeft = -52;
    box.dispatchEvent(new Event('scroll'));
    expect([box.classList.contains('more-left'), box.classList.contains('more-right')]).toEqual([false, true]);
  });

  it('refreshes the marks when the box changes size, and stops watching a removed box', () => {
    const observed = new Set<Element>();
    let fire: (targets: Element[]) => void = () => {};
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: ResizeObserverCallback) {
        fire = (targets) => cb(targets.map((target) => ({ target }) as ResizeObserverEntry), this as unknown as ResizeObserver);
      }
      observe(el: Element) { observed.add(el); }
      unobserve(el: Element) { observed.delete(el); }
      disconnect() { observed.clear(); }
    });
    try {
      const box = scrollBox();
      geometry(box, { box: 404, content: 404 });
      markTableOverflow(document.body);
      expect(box.classList.contains('more-right')).toBe(false);
      expect(observed.has(box)).toBe(true);

      // The panel narrows: no scroll event fires, the resize does.
      geometry(box, { box: 352, content: 404 });
      fire([box]);
      expect(box.classList.contains('more-right')).toBe(true);

      // The panel widens again: the fade goes.
      geometry(box, { box: 404, content: 404 });
      fire([box]);
      expect(box.classList.contains('more-right')).toBe(false);

      box.remove();
      fire([box]);
      expect(observed.has(box)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
