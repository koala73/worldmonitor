// @vitest-environment jsdom

/**
 * ChatAnalystPanel end to end for #11958: the SSE `meta` event carries the
 * matched articles, the answer's [n] markers link to them, and a Sources list
 * of the cited articles appears under the answer. A turn with no citations
 * (none matched, or a server that predates the field) shows neither.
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

const CITATIONS = [
  { n: 1, title: 'Taiwan chip exports climb as export controls tighten', url: 'https://www.reuters.com/world/asia/chips-1', source: 'Reuters', publishedAt: Date.UTC(2026, 11, 5, 12) },
  { n: 2, title: 'Export controls reshape Taiwan supply chain', url: 'https://www.bloomberg.com/news/chips-2', source: 'Bloomberg', publishedAt: Date.UTC(2026, 11, 4, 12) },
  { n: 3, title: 'Script entry', url: 'javascript:alert(1)', source: 'Evil' },
];

function streamOf(...events: unknown[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n`));
      controller.close();
    },
  }));
}

function mountPanel(): ChatAnalystPanel {
  const panel = new ChatAnalystPanel();
  document.body.append(panel.getElement());
  return panel;
}

function lastBubble(panel: ChatAnalystPanel): HTMLElement {
  const bubbles = panel.getElement().querySelectorAll<HTMLElement>('.chat-msg-assistant');
  return bubbles[bubbles.length - 1]!;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

beforeAll(initTestI18n);

// Source dates are formatted in the viewer's zone; pin one so the date
// assertion does not depend on the machine running the suite.
const ORIGINAL_TZ = process.env.TZ;

beforeEach(() => {
  process.env.TZ = 'UTC';
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 0; });
});

afterEach(() => {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = ORIGINAL_TZ;
  vi.unstubAllGlobals();
  vi.mocked(premiumFetch).mockReset();
  document.body.replaceChildren();
});

describe('ChatAnalystPanel citations (#11958)', () => {
  it('links markers to the server list and lists only the cited articles under the answer', async () => {
    vi.mocked(premiumFetch).mockImplementation(async () => streamOf(
      { meta: { sources: ['Articles', 'Markets'], degraded: false, citations: CITATIONS } },
      { delta: 'Taiwan chip exports rose.[1] ' },
      { delta: 'An invented claim [9] and an unsafe one [3]. ' },
      { delta: 'Toolmakers face new rules [2', },
      { delta: '].' },
      { done: true },
    ));
    const panel = mountPanel();
    await panel.send('How are Taiwan chip exports doing?');
    await settle();

    const bubble = lastBubble(panel);
    const body = bubble.querySelector<HTMLElement>('.chat-msg-body')!;
    const markers = Array.from(body.querySelectorAll<HTMLAnchorElement>('sup.chat-cite > a'));
    expect(markers.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['1', 'https://www.reuters.com/world/asia/chips-1'],
      ['2', 'https://www.bloomberg.com/news/chips-2'],
    ]);
    for (const a of markers) {
      expect(a.getAttribute('target')).toBe('_blank');
      expect(a.getAttribute('rel')).toBe('noopener noreferrer');
    }
    expect(body.textContent).not.toMatch(/\[\d/);
    expect(bubble.querySelectorAll('a[href^="javascript"]')).toHaveLength(0);

    const list = bubble.querySelector<HTMLElement>('.chat-citations')!;
    expect(list.previousElementSibling).toBe(body);
    const rows = Array.from(list.querySelectorAll('li'));
    expect(rows.map((li) => li.querySelector('a')?.textContent)).toEqual([
      'Taiwan chip exports climb as export controls tighten',
      'Export controls reshape Taiwan supply chain',
    ]);
    expect(rows[0]!.querySelector('.chat-citation-meta')?.textContent).toBe('Reuters · Dec 5');
    panel.destroy();
  });

  it('a stopped answer drops its unfinished trailing marker', async () => {
    vi.mocked(premiumFetch).mockImplementation(async () => {
      const encoder = new TextEncoder();
      let sent = false;
      return new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ meta: { sources: ['Articles'], degraded: false, citations: CITATIONS } })}\n`));
            // A stray backtick: the answer is finished, so it is text and the marker after it goes.
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ delta: 'Taiwan chip exports rose.[1] Toolmakers face ` new rules [2' })}\n`));
            return;
          }
          controller.error(Object.assign(new Error('The user aborted a request.'), { name: 'AbortError' }));
        },
      }));
    });
    const panel = mountPanel();
    await panel.send('How are Taiwan chip exports doing?');
    await settle();

    const body = lastBubble(panel).querySelector<HTMLElement>('.chat-msg-body')!;
    expect(body.textContent).toContain('Response cut off.');
    expect(body.textContent).toContain('new rules');
    expect(body.textContent).not.toMatch(/\[\d?/);
    expect(Array.from(body.querySelectorAll('sup.chat-cite > a')).map((a) => a.textContent)).toEqual(['1']);
    panel.destroy();
  });

  it('an answer whose stream ends without a done event drops its unfinished trailing marker', async () => {
    vi.mocked(premiumFetch).mockImplementation(async () => streamOf(
      { meta: { sources: ['Articles'], degraded: false, citations: CITATIONS } },
      { delta: 'Taiwan chip exports rose.[1] Toolmakers face ` new rules [2' },
    ));
    const panel = mountPanel();
    await panel.send('How are Taiwan chip exports doing?');
    await settle();

    const body = lastBubble(panel).querySelector<HTMLElement>('.chat-msg-body')!;
    expect(body.textContent).toContain('Response may be incomplete.');
    expect(body.textContent).not.toMatch(/\[\d?/);
    panel.destroy();
  });

  it('a finished answer drops a trailing marker even after a stray backtick', async () => {
    vi.mocked(premiumFetch).mockImplementation(async () => streamOf(
      { meta: { sources: ['Articles'], degraded: false, citations: CITATIONS } },
      { delta: 'Taiwan chip exports rose.[1] A stray ` mark and more [2' },
      { done: true },
    ));
    const panel = mountPanel();
    await panel.send('How are Taiwan chip exports doing?');
    await settle();

    const body = lastBubble(panel).querySelector<HTMLElement>('.chat-msg-body')!;
    expect(body.textContent).toContain('A stray ` mark and more');
    expect(body.textContent).not.toMatch(/\[\d?/);
    panel.destroy();
  });

  it('shows no markers and no Sources list when the turn has no citations', async () => {
    vi.mocked(premiumFetch).mockImplementation(async () => streamOf(
      // The meta shape a server before #11958 sends, and a turn with no match.
      { meta: { sources: ['Markets'], degraded: false } },
      { delta: 'Rates held steady.[1]' },
      { done: true },
    ));
    const panel = mountPanel();
    await panel.send('What did the central bank do?');
    await settle();

    const bubble = lastBubble(panel);
    expect(bubble.querySelectorAll('a')).toHaveLength(0);
    expect(bubble.querySelector('.chat-citations')).toBeNull();
    expect(bubble.querySelector('.chat-msg-body')?.textContent?.trim()).toBe('Rates held steady.');
    panel.destroy();
  });

  it('a streaming frame never shows a half-written marker', async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { frames.push(cb); return 0; });
    const encoder = new TextEncoder();
    let push!: (event: unknown) => void;
    let end!: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        push = (event) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n`));
        end = () => controller.close();
      },
    });
    vi.mocked(premiumFetch).mockImplementation(async () => new Response(body));
    const panel = mountPanel();
    const sending = panel.send('Question');
    push({ meta: { sources: [], degraded: false, citations: CITATIONS } });
    push({ delta: 'Taiwan chip exports rose.[1' });
    await settle();
    await settle();
    for (const frame of frames.splice(0)) frame(0);
    const answer = lastBubble(panel).querySelector<HTMLElement>('.chat-msg-body')!;
    expect(answer.textContent).toContain('Taiwan chip exports rose.');
    expect(answer.textContent).not.toContain('[');
    push({ done: true });
    end();
    await sending;
    panel.destroy();
  });

  it('a streaming frame links finished markers and drops invented ones before the answer completes', async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { frames.push(cb); return 0; });
    const encoder = new TextEncoder();
    let push!: (event: unknown) => void;
    let end!: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        push = (event) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n`));
        end = () => controller.close();
      },
    });
    vi.mocked(premiumFetch).mockImplementation(async () => new Response(body));
    const panel = mountPanel();
    const sending = panel.send('Question');
    push({ meta: { sources: [], degraded: false, citations: CITATIONS } });
    push({ delta: 'Taiwan chip exports rose.[1] Invented [9]. Next.[2' });
    await settle();
    await settle();
    for (const frame of frames.splice(0)) frame(0);
    // Asserted on the streaming frame itself, before `done` runs the final render.
    const answer = lastBubble(panel).querySelector<HTMLElement>('.chat-msg-body')!;
    const links = answer.querySelectorAll<HTMLAnchorElement>('sup.chat-cite > a');
    expect(links).toHaveLength(1);
    expect(links[0]!.textContent).toBe('1');
    expect(links[0]!.getAttribute('href')).toBe(CITATIONS[0]!.url);
    expect(answer.textContent).not.toContain('[9]');
    expect(answer.textContent).not.toContain('[');
    push({ done: true });
    end();
    await sending;
    panel.destroy();
  });

  it('an answer cut off inside a marker does not end with it', async () => {
    vi.mocked(premiumFetch).mockImplementation(async () => streamOf(
      { meta: { sources: [], degraded: false, citations: CITATIONS } },
      { delta: 'Taiwan chip exports rose.[1] Controls tightened.[2' },
      { done: true },
    ));
    const panel = mountPanel();
    await panel.send('Question');
    await settle();
    const answer = lastBubble(panel).querySelector<HTMLElement>('.chat-msg-body')!;
    expect(answer.textContent?.trim()).toBe('Taiwan chip exports rose.1 Controls tightened.');
    panel.destroy();
  });

  it('export lists exactly the articles the rendered answer linked, never a code index', async () => {
    vi.mocked(premiumFetch).mockImplementation(async () => streamOf(
      { meta: { sources: [], degraded: false, citations: CITATIONS } },
      { delta: 'Inline `arr[1]` and:\n\n```text\n> ```\nvalues[1]\n```\n\nControls tightened.[2]' },
      { done: true },
    ));
    const blobs: Blob[] = [];
    const create = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => { blobs.push(blob as Blob); return 'blob:test'; });
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    // The link is detached and jsdom cannot download the blob.
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    onTestFinished(() => {
      create.mockRestore();
      revoke.mockRestore();
      download.mockRestore();
    });
    const panel = mountPanel();
    await panel.send('Question');
    await settle();
    panel.getElement().querySelector<HTMLButtonElement>('[data-action="export"]')!.click();
    expect(download).toHaveBeenCalledOnce();
    expect(blobs).toHaveLength(1);
    const exported = await blobs[0]!.text();
    expect(exported).toContain('Sources:');
    expect(exported).toContain('[2] Export controls reshape Taiwan supply chain');
    expect(exported).not.toContain('[1] Taiwan chip exports climb');
    panel.destroy();
  });

  it('ignores a citations field that is not a list', async () => {
    vi.mocked(premiumFetch).mockImplementation(async () => streamOf(
      { meta: { sources: [], degraded: false, citations: { 1: { url: 'https://evil.example' } } } },
      { delta: 'Claim.[1]' },
      { done: true },
    ));
    const panel = mountPanel();
    await panel.send('Question');
    await settle();
    expect(lastBubble(panel).querySelectorAll('a')).toHaveLength(0);
    panel.destroy();
  });
});
