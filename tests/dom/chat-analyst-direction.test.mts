// @vitest-environment jsdom

/**
 * #12017: an Arabic answer rendered left-to-right, so each paragraph's full
 * stop sat at the left edge and bracketed numbers flipped. The question and
 * answer bubbles carry the direction of their own text.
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
import { buildCitationList } from '@/utils/analyst-answer';

function streamOf(...events: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(`data: ${event}\n`));
      controller.close();
    },
  }));
}

async function ask(question: string, answer: string): Promise<{ user: HTMLElement; assistant: HTMLElement; panel: ChatAnalystPanel }> {
  vi.mocked(premiumFetch).mockImplementation(async () => streamOf(
    JSON.stringify({ delta: answer }),
    '{"done":true}',
  ));
  const panel = new ChatAnalystPanel();
  document.body.append(panel.getElement());
  await panel.send(question);
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
  const root = panel.getElement();
  return {
    panel,
    user: [...root.querySelectorAll<HTMLElement>('.chat-msg-user .chat-msg-body')].pop()!,
    assistant: [...root.querySelectorAll<HTMLElement>('.chat-msg-assistant .chat-msg-body')].pop()!,
  };
}

beforeAll(initTestI18n);

afterEach(() => {
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0));
  document.body.replaceChildren();
});

describe('ChatAnalystPanel text direction (#12017)', () => {
  it('renders an Arabic question and answer right-to-left, English header included', async () => {
    const { user, assistant, panel } = await ask(
      'ما هو الوضع في سوريا اليوم؟',
      '**SITUATION**\nسجلت سوريا 76 نقطة على مؤشر عدم الاستقرار، مع استمرار التوتر في الشمال.',
    );
    expect(user.getAttribute('dir')).toBe('rtl');
    expect(assistant.querySelector('.chat-section-header')?.textContent).toBe('SITUATION');
    expect(assistant.getAttribute('dir')).toBe('rtl');
    panel.destroy();
  });

  it('reads the direction from the shown text, not a hidden link destination', async () => {
    const { assistant, panel } = await ask(
      'ما هو الوضع في سوريا اليوم؟',
      'سجلت سوريا 76 نقطة [المصدر](https://www.example-international-news-agency.com/world/middle-east/syria-instability-index-report-december-update)\n\n[1]: https://www.example-international-news-agency.com/world/middle-east/syria-weekly-security-briefing-archive',
    );
    expect(assistant.textContent).not.toContain('example-international');
    expect(assistant.getAttribute('dir')).toBe('rtl');
    panel.destroy();
  });

  it('renders an English answer left-to-right', async () => {
    const { user, assistant, panel } = await ask('How is Syria today?', '**SITUATION**\nSyria scores 76.');
    expect(user.getAttribute('dir')).toBe('ltr');
    expect(assistant.getAttribute('dir')).toBe('ltr');
    panel.destroy();
  });
});

describe('Sources list direction (#12017)', () => {
  it('lets each cited title take its own direction', () => {
    const list = buildCitationList([
      { n: 1, title: 'الأمم المتحدة تحذر من المجاعة في السودان', url: 'https://example.com/a', source: 'Al Jazeera', publishedAt: 0 },
      { n: 2, title: 'UN warns of famine in Sudan', url: 'https://example.com/b', source: 'Reuters', publishedAt: 0 },
    ], [1, 2])!;
    const links = [...list.querySelectorAll('.chat-citation-link')];
    expect(links).toHaveLength(2);
    for (const link of links) expect(link.getAttribute('dir')).toBe('auto');
  });
});
