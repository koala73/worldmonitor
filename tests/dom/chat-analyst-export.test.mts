// @vitest-environment jsdom
// happy-dom's DOMPurify drops an answer's first element (#11983); jsdom sanitizes as a browser does.

/**
 * #11963: WM Analyst's Export writes a Markdown file. The panel shows each
 * answer with no links or images (the sanitizer allows no `a` or `img`), so
 * the export must not let a Markdown viewer turn model-written text into
 * one. The cited Sources list is the only place a link may appear.
 *
 * The oracle is a stock Markdown parser (marked with its defaults: GFM,
 * raw HTML passed through, no sanitizer), the way a viewer reads the file.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { Marked } from 'marked';
// markdown-it (pinned through markdownlint-cli2) with linkify on is a second
// viewer: VS Code's preview links bare domains like this.
import MarkdownIt from 'markdown-it';
import { initTestI18n } from './helpers/i18n.mts';

vi.mock('@/utils/after-paint', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/utils/after-paint')>(),
  yieldToMain: () => Promise.resolve(),
}));
vi.mock('@/services/premium-fetch', () => ({ premiumFetch: vi.fn() }));

import { premiumFetch } from '@/services/premium-fetch';
import { ChatAnalystPanel } from '@/components/ChatAnalystPanel';
import { formatCitationSourceLine } from '../../shared/analyst-citations';

const CITATIONS = [
  { n: 1, title: 'Taiwan chip exports climb as export controls tighten', url: 'https://www.reuters.com/world/asia/chips-1', source: 'Reuters', publishedAt: Date.UTC(2026, 11, 5, 12) },
  { n: 2, title: 'Export controls reshape Taiwan supply chain', url: 'https://www.bloomberg.com/news/chips-2', source: 'Bloomberg', publishedAt: Date.UTC(2026, 11, 4, 12) },
];
const SOURCE_URLS = new Set(CITATIONS.map((c) => c.url));

function streamOf(...events: unknown[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n`));
      controller.close();
    },
  }));
}

function answerStream(answer: string): () => Promise<Response> {
  return async () => streamOf(
    { meta: { sources: [], degraded: false, citations: CITATIONS } },
    { delta: answer },
    { done: true },
  );
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

/** Run the turns, click Export and return the file's text. */
async function exportTurns(turns: Array<{ question: string; answer: string }>): Promise<{ panel: ChatAnalystPanel; exported: string }> {
  const blobs: Blob[] = [];
  const create = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => { blobs.push(blob as Blob); return 'blob:test'; });
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  onTestFinished(() => { create.mockRestore(); revoke.mockRestore(); });
  const panel = new ChatAnalystPanel();
  document.body.append(panel.getElement());
  for (const turn of turns) {
    vi.mocked(premiumFetch).mockImplementationOnce(answerStream(turn.answer));
    await panel.send(turn.question);
    await settle();
  }
  panel.getElement().querySelector<HTMLButtonElement>('[data-action="export"]')!.click();
  expect(blobs).toHaveLength(1);
  return { panel, exported: await blobs[0]!.text() };
}

/** The exported file as a Markdown viewer renders it. */
function view(markdown: string): HTMLElement {
  const el = document.createElement('div');
  el.innerHTML = new Marked().parse(markdown) as string;
  return el;
}

function viewLinkified(markdown: string): HTMLElement {
  const el = document.createElement('div');
  el.innerHTML = new MarkdownIt({ html: true, linkify: true }).render(markdown);
  return el;
}

const MARKDOWN_TAGS = new Set([
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'P', 'STRONG', 'EM', 'BR', 'HR', 'UL', 'OL', 'LI', 'CODE', 'PRE',
  'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'A', 'DEL', 'BLOCKQUOTE',
]);

beforeAll(initTestI18n);

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 0; });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(premiumFetch).mockReset();
  document.body.replaceChildren();
});

describe('ChatAnalystPanel export (#11963)', () => {
  it('links only the cited Sources: no model-written link, image or HTML becomes live', async () => {
    const injected = [
      'See [the report](https://evil.example/inline) and ![chart](https://evil.example/pixel.png).',
      'Reference [full][r], collapsed [r][] and shortcut [r]. Image ![pic][r].',
      '<img src="https://evil.example/raw.png"> <a href="https://evil.example/raw">raw</a> <iframe src="https://evil.example/f"></iframe>',
      'Autolink <https://evil.example/auto>, bare https://evil.example/bare, www.evil.example and mail evil@evil.example.',
      'Bare domains evil.com, sub.evil.co.uk/path and mail evil@evil.com.',
      'Protocol-relative //1.2.3.4/ip, //localhost:8080/host and ///9.9.9.9/triple.',
      'Dots before a digit or a non-ASCII label: www.0x0.рф/x and пример.рф/y.',
      'Split domains evil<span>.</span>com and evil<abbr>.</abbr>org and evil<b></b>.net.',
      'Adjacent code <code>a</code><code>&#96;\\!\\[adj\\]\\(https\\://evil.example/adjacent.png\\)</code> and <code>c&#96;</code><span><code>&#96;\\[adj\\]\\(https\\://evil.example/adjacent\\)</code></span>.',
      'Cited fact.[1] A stray ` tick then [tick](https://evil.example/tick).',
      'Escaped \\[shown\\](https://evil.example/escaped) shows as literal brackets in the panel.',
      '',
      // marked hides a `*` inside a single-backtick code span from emphasis, not one inside a longer fence.
      'Fenced <em><code>a&#96;\\*\\!\\[em\\]\\(https\\://evil.example/em.png\\)</code></em>, <strong><code>a&#96;\\*\\*\\[strong\\]\\(https\\://evil.example/strong\\)</code></strong> and <em>mid <code>b&#96;\\*\\!\\[mid\\]\\(https\\://evil.example/mid.png\\)</code> end</em>.',
      '',
      '| Code | Note |',
      '| --- | --- |',
      '| `x\\|[cell](https://evil.example/cell)` | ok |',
      '| `a\\\\\\|![even](https://evil.example/even.png)` | ok |',
      '',
      '<table><tr><td><code>a\\\\|![html](https://evil.example/html.png)</code></td><td><code>b\\\\\\\\|[four](https://evil.example/four)</code></td><td><code>c\\|![odd](https://evil.example/odd.png) [odd](https://evil.example/odd) evil.com &lt;img src=x&gt; mail odd@evil.example</code></td></tr></table>',
      '',
      '',
      '<div class="chat-section-header"><code>a`** ![hdr](https://evil.example/hdr.png)</code></div>',
      '',
      // A carriage return is a Markdown line ending too, so code must not carry one into the file.
      'Carriage return <code>a&#13;&lt;div&gt;&lt;img src="https://evil.example/cr.png"&gt;&lt;/div&gt;</code> and <code>b&#13;# heading</code>.',
      '',
      '- item',
      '',
      '  <pre><code>x&#13;![pre](https://evil.example/pre.png)</code></pre>',
      '',
      '[r]: https://evil.example/ref',
      '[1]: https://evil.example/one',
      '[2]: https://evil.example/two',
    ].join('\n');
    const { panel, exported } = await exportTurns([
      { question: 'Defs in my question\n\n[2]: https://evil.example/user-def\n\n<img src="https://evil.example/q.png">', answer: injected },
      { question: 'Second question', answer: 'Supply chains shifted.[2]' },
    ]);
    const rendered = view(exported);

    for (const viewer of [rendered, viewLinkified(exported)]) {
      const hrefs = Array.from(viewer.querySelectorAll('a')).map((a) => a.getAttribute('href'));
      expect(hrefs.length).toBeGreaterThan(0);
      for (const href of hrefs) expect(SOURCE_URLS).toContain(href);
      expect(viewer.querySelectorAll('img, iframe')).toHaveLength(0);
      for (const el of Array.from(viewer.querySelectorAll('*'))) expect(MARKDOWN_TAGS).toContain(el.tagName);
    }

    // GitHub links an email after backslash escapes and entities are applied;
    // an HTML comment right after every @ is what splits the text it scans.
    expect(exported).toMatch(/@<!---->/);
    expect(exported).not.toMatch(/@(?!<!---->)/);
    expect(exported).not.toMatch(/&#64;(?!<!---->)/);

    // Neutralized, not deleted: the text the panel showed is still there.
    expect(rendered.textContent).toContain('the report');
    expect(rendered.textContent).toContain('https://evil.example/bare');
    expect(rendered.textContent).toContain('//1.2.3.4/ip, //localhost:8080/host and ///9.9.9.9/triple');
    expect(rendered.textContent).toContain('www.0x0.рф/x and пример.рф/y');
    expect(rendered.textContent).toContain('a`** ![hdr](https://evil.example/hdr.png)');
    expect(rendered.textContent).toContain('Defs in my question');
    panel.destroy();
  });

  it('keeps the answer formatting the panel showed', async () => {
    const answer = [
      '**SITUATION**',
      '',
      'Taiwan chip exports rose **sharply** and *quickly*.[1] Use `arr[1]` or `` a`b `` or <code> x </code>.',
      '',
      '- Foundries',
      '  - TSMC reshapes its supply chain [2]',
      '  - UMC',
      '- Tooling: 2024. was flat',
      '',
      '1. First',
      '2. Second',
      '',
      '| Firm | Share |',
      '| --- | --- |',
      '| TSMC | 61% |',
      '| A\\|B | 5% |',
      '| line<br>break | 1% |',
      '',
      '<table><tr><td><code>a\\|b</code></td><td><code>c\\\\\\|d</code></td><td><p>Buy</p><p>Sell</p></td></tr></table>',
      '',
      '```python',
      'print("[x](https://evil.example)")',
      '```',
      '',
      '```',
      'fence ``` inside',
      '````',
      '',
      '2024\\. was a year, \\- not a list item.',
      '',
      '# Heading text',
      '',
      '- 1990s note',
      '+ plus item',
      '',
      'Adjacent <strong>a</strong><strong>b</strong>, <em>c</em><em>d</em>, <em><code>x</code></em><em>y</em>, <strong><code>code</code></strong>text, x<strong>`</strong>y and <strong><em>e</em></strong>f, x<strong>"q"</strong>y, <strong>a.</strong>b, x<strong>"q</strong> y and <strong>z<br></strong> w.',
      '',
      '<p>Breaks <em>two<br><br></em>after</p>',
      '',
      '<p>Done<br></p>',
      '',
      '<p>Done<br>Next</p>',
      '',
      '<p>Twice<br><br></p>',
      '',
      '<table><tr><td><pre><code>a&#92;&#10;b</code></pre></td></tr></table>',
      '',
      '7. Seventh',
      '',
      'Between the items.',
      '',
      '8. Eighth',
    ].join('\n');
    const { panel, exported } = await exportTurns([{ question: 'Question', answer }]);

    const shown = panel.getElement().querySelector<HTMLElement>('.chat-msg-assistant .chat-msg-body')!;
    const answerMd = exported.split('**Analyst**:')[1]!.split('\nSources:')[0]!;
    const rendered = view(answerMd);
    const squash = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, '');
    // The panel shows a cited [n] as a superscript n; the export keeps the brackets.
    expect(squash((rendered.textContent ?? '').replace(/(^|\W)\[(\d+)\]/g, '$1$2'))).toBe(squash(shown.textContent));

    expect(rendered.querySelector('ul ul')?.textContent).toContain('TSMC');
    expect(rendered.querySelector('ol')?.querySelectorAll(':scope > li')).toHaveLength(2);
    expect(rendered.querySelectorAll('table tbody tr')).toHaveLength(3);
    expect(rendered.querySelector('table tbody tr:nth-child(2) td')?.textContent).toBe('A|B');
    // Code keeps every backslash before a pipe, and a cell's paragraphs stay apart.
    expect(Array.from(rendered.querySelectorAll('table')[1]?.querySelectorAll('th') ?? []).map((c) => c.textContent)).toEqual(['a\\|b', 'c\\\\\\|d', 'Buy Sell']);
    expect(rendered.querySelector('pre code.language-python')?.textContent).toBe('print("[x](https://evil.example)")\n');
    expect(rendered.querySelectorAll('pre')[1]?.textContent).toBe('fence ``` inside\n');
    const adjacent = Array.from(rendered.querySelectorAll('p')).find((p) => p.textContent?.startsWith('Adjacent'))!;
    // Neighbouring emphasis must not fuse or fall back to literal asterisks.
    expect(Array.from(adjacent.querySelectorAll('strong')).map((e) => e.textContent)).toEqual(['a', 'b', 'code', '`', 'e', '"q"', 'a.', '"q', 'z']);
    // A break that ended the emphasis is kept, just after it.
    expect(adjacent.innerHTML).toContain('<strong>z</strong><br>');
    expect(Array.from(adjacent.querySelectorAll('em')).map((e) => e.textContent)).toEqual(['c', 'd', 'x', 'y', 'e']);
    expect(Array.from(rendered.querySelectorAll('strong')).map((e) => e.textContent).slice(0, 2)).toEqual(['SITUATION', 'sharply']);
    expect(rendered.querySelector('em')?.textContent).toBe('quickly');
    expect(Array.from(rendered.querySelectorAll('p > code')).map((e) => e.textContent)).toEqual(['arr[1]', 'a`b', ' x ']);
    const para = (start: string) => Array.from(rendered.querySelectorAll('p')).filter((p) => p.textContent?.startsWith(start));
    // Every break that ended the emphasis is kept.
    expect(para('Breaks')[0]?.innerHTML).toMatch(/<em>two<\/em><br>\s*<br>\s*after/);
    // A break ending a paragraph leaves no stray backslash; one inside it stays.
    expect(para('Done').map((p) => p.innerHTML.replace(/\s+/g, ''))).toEqual(['Done', 'Done<br>Next']);
    // Two ending breaks show a blank line, which Markdown can only write as tags.
    expect(para('Twice')[0]?.innerHTML.replace(/\s+/g, '')).toBe('Twice<br><br>');
    // Code in a cell keeps its own backslash when its line break is flattened.
    expect(rendered.querySelectorAll('table')[2]?.querySelector('th code')?.textContent).toBe('a\\ b');
    // A list a paragraph split keeps counting where the panel did.
    expect(Array.from(rendered.querySelectorAll('ol')).slice(-2).map((ol) => ol.start)).toEqual([7, 8]);
    expect(rendered.querySelectorAll('a, h1')).toHaveLength(0);
    expect(exported).toContain('[1] Taiwan chip exports climb');
    expect(exported).toContain('[2] Export controls reshape');
    panel.destroy();
  });

  it('renders a list that opens an answer as a list in the full file', async () => {
    const { panel, exported } = await exportTurns([{ question: 'Question', answer: '7. Seventh\n8. Eighth' }]);
    // A list starting past 1 cannot interrupt the label's paragraph.
    expect(view(exported).querySelector('ol')?.start).toBe(7);
    panel.destroy();
  });

  it('writes no live link from a source title or outlet', () => {
    const url = 'https://www.reuters.com/world/asia/chips-1';
    const line = formatCitationSourceLine({
      n: 3,
      title: 'Mail desk@evil.example, see //localhost:8080/x and //1.2.3.4/y',
      source: 'tips@evil.example',
      url,
      publishedAt: Date.UTC(2026, 11, 5, 12),
    });
    for (const viewer of [view(line), viewLinkified(line)]) {
      expect(Array.from(viewer.querySelectorAll('a')).map((a) => a.getAttribute('href'))).toEqual([url]);
      expect(viewer.textContent).toContain('desk@evil.example, see //localhost:8080/x and //1.2.3.4/y');
    }
    // GitHub links an email unless the text it scans is split right after the @.
    expect(line).not.toMatch(/@(?!<!---->)/);
  });
});
