// @vitest-environment jsdom

/**
 * WM Analyst's source chips and imagery credit (#12020, #12021): readable
 * names, one line with a "+N" button for the rest, and the imagery credit
 * shown under the answer instead of written into it.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { initTestI18n } from './helpers/i18n.mts';

vi.mock('@/utils/after-paint', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/utils/after-paint')>(),
  yieldToMain: () => Promise.resolve(),
}));
vi.mock('@/services/premium-fetch', () => ({ premiumFetch: vi.fn() }));

import { premiumFetch } from '@/services/premium-fetch';
import { ChatAnalystPanel } from '@/components/ChatAnalystPanel';

const SOURCES = ['Articles', 'Brief', 'Risk', 'GasStorage', 'CoalSpot', 'Imagery'];
const CREDITS = ['Contains modified Copernicus Sentinel data 2026', 'Orbit elements from CelesTrak'];

function streamOf(...events: unknown[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n`));
      controller.close();
    },
  }));
}

async function ask(meta: Record<string, unknown>): Promise<{ panel: ChatAnalystPanel; bubble: HTMLElement }> {
  vi.mocked(premiumFetch).mockImplementationOnce(async () => streamOf({ meta }, { delta: 'Kaohsiung was last imaged on 12 November.' }, { done: true }));
  const panel = new ChatAnalystPanel();
  document.body.append(panel.getElement());
  await panel.send('When was the Port of Kaohsiung last imaged?');
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  const bubbles = panel.getElement().querySelectorAll<HTMLElement>('.chat-msg-assistant');
  return { panel, bubble: bubbles[bubbles.length - 1]! };
}

/** jsdom has no layout: give the chip row 300px and each chip a width, changeable through the returned object. */
function stubLayout(size = { chip: 80 }): { chip: number } {
  const width = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('chat-source-chips') ? 300 : 0;
  });
  const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const w = this.classList.contains('chat-source-more') ? 30 : this.classList.contains('chat-source-chip') ? size.chip : 0;
    return { width: w, height: 16, top: 0, left: 0, right: w, bottom: 16, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  });
  onTestFinished(() => { width.mockRestore(); rect.mockRestore(); });
  return size;
}

const visibleLabels = (bubble: HTMLElement) => Array.from(bubble.querySelectorAll<HTMLElement>('.chat-source-chip[data-source]'))
  .filter((chip) => !chip.hidden).map((chip) => chip.textContent);

beforeAll(initTestI18n);
beforeEach(() => vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 0; }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(premiumFetch).mockReset();
  document.body.replaceChildren();
});

describe('ChatAnalystPanel source chips (#12021)', () => {
  it('names each source in words, not its code', async () => {
    const { panel, bubble } = await ask({ sources: SOURCES, degraded: false });
    expect(visibleLabels(bubble)).toEqual(['News articles', 'World brief', 'Instability scores', 'Gas storage', 'Coal price', 'Satellite imagery']);
    expect(bubble.querySelector<HTMLElement>('.chat-source-more')!.hidden).toBe(true);
    panel.destroy();
  });

  it('keeps the row to one line and shows the rest behind "+N"', async () => {
    stubLayout();
    const { panel, bubble } = await ask({ sources: SOURCES, degraded: false });
    // 300px: three 80px chips and the 30px "+N" fit; a fourth chip does not.
    expect(visibleLabels(bubble)).toEqual(['News articles', 'World brief', 'Instability scores']);
    const more = bubble.querySelector<HTMLButtonElement>('.chat-source-more')!;
    expect(more.hidden).toBe(false);
    expect(more.textContent).toBe('+3');
    expect(more.getAttribute('aria-label')).toBe('Show 3 more sources');
    more.click();
    expect(visibleLabels(bubble)).toHaveLength(SOURCES.length);
    expect(bubble.querySelector('.chat-source-more')).toBeNull();
    expect(bubble.querySelector('.chat-source-chips')!.classList.contains('is-expanded')).toBe(true);
    panel.destroy();
  });

  it('refits the row when the panel text size changes the chip widths', async () => {
    let notify: ResizeObserverCallback = () => {};
    const observed: Element[] = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: ResizeObserverCallback) { notify = callback; }
      observe(target: Element) { observed.push(target); }
      unobserve() {}
      disconnect() { observed.length = 0; }
    });
    const size = stubLayout();
    const { panel, bubble } = await ask({ sources: SOURCES, degraded: false });
    expect(visibleLabels(bubble)).toHaveLength(3);
    const chip = observed.find((target) => target.classList.contains('chat-source-chip'));
    expect(chip, 'a source chip is watched for text-size changes').toBeDefined();
    // Smaller text: 40px chips, so five fit beside the "+N" chip in 300px.
    size.chip = 40;
    notify([{ target: chip!, contentRect: { width: 40 } } as unknown as ResizeObserverEntry], {} as ResizeObserver);
    expect(visibleLabels(bubble)).toHaveLength(SOURCES.length);
    panel.destroy();
  });

  it('never hides the partial-data warning', async () => {
    stubLayout();
    const { panel, bubble } = await ask({ sources: SOURCES, degraded: true });
    const first = bubble.querySelector<HTMLElement>('.chat-source-chips')!.firstElementChild as HTMLElement;
    expect(first.textContent).toBe('⚠ partial');
    expect(first.hidden).toBe(false);
    // The warning takes one chip's room: two source chips and "+4".
    expect(visibleLabels(bubble)).toHaveLength(2);
    expect(bubble.querySelector('.chat-source-more')!.textContent).toBe('+4');
    panel.destroy();
  });
});

describe('ChatAnalystPanel imagery credit (#12020)', () => {
  it('shows the credit under the answer as text, and exports it', async () => {
    const { panel, bubble } = await ask({ sources: ['Imagery'], degraded: false, imageryCredits: [...CREDITS, '<img src=x onerror=alert(1)>'] });
    const body = bubble.querySelector<HTMLElement>('.chat-msg-body')!;
    const credit = bubble.querySelector<HTMLElement>('.chat-imagery-credit')!;
    expect(credit.textContent).toBe(`${CREDITS.join(' · ')} · <img src=x onerror=alert(1)>`);
    expect(credit.querySelector('img')).toBeNull();
    expect(body.textContent).not.toMatch(/Copernicus|CelesTrak/);
    expect(body.compareDocumentPosition(credit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const blobs: Blob[] = [];
    const create = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => { blobs.push(blob as Blob); return 'blob:test'; });
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    onTestFinished(() => { create.mockRestore(); revoke.mockRestore(); });
    panel.getElement().querySelector<HTMLButtonElement>('[data-action="export"]')!.click();
    const exported = await blobs[0]!.text();
    expect(exported).toContain('Imagery: Contains modified Copernicus Sentinel data 2026; Orbit elements from CelesTrak;');
    expect(exported, 'credit text is escaped, so a viewer shows it as text').not.toMatch(/(?<!\\)<img/);
    panel.destroy();
  });

  it('disconnects the chip resize observer of a rebuilt panel', () => {
    const observers: { disconnected: boolean }[] = [];
    vi.stubGlobal('ResizeObserver', class {
      disconnected = false;
      constructor() { observers.push(this); }
      observe() {}
      disconnect() { this.disconnected = true; }
    });
    const panel = new ChatAnalystPanel();
    document.body.append(panel.getElement());
    // Signing out drops the saved conversation, so unlocking builds the chat again.
    panel.showLocked();
    panel.clearSensitiveContent();
    panel.unlockPanel();
    expect(observers.length).toBe(2);
    expect(observers[0]!.disconnected, 'the replaced observer is released at rebuild').toBe(true);
    panel.destroy();
    expect(observers.every((o) => o.disconnected)).toBe(true);
  });

  it('shows no credit line when the answer used no imagery', async () => {
    const { panel, bubble } = await ask({ sources: ['Risk'], degraded: false });
    expect(bubble.querySelector('.chat-imagery-credit')).toBeNull();
    panel.destroy();
  });
});
