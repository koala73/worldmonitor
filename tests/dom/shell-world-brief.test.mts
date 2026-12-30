/**
 * The boot skeleton shows the server World Brief once the fast bootstrap tier
 * lands, so first-screen LCP no longer waits for the App to build the panel
 * grid (#11588 put AI Insights and World News in the first screen).
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { variant } = vi.hoisted(() => ({
  variant: { value: 'full' },
}));

vi.mock('@/config/variant', () => ({
  get SITE_VARIANT() { return variant.value; },
}));

import {
  paintShellWorldBrief,
  paintShellWorldBriefFromResponse,
} from '@/bootstrap/shell-world-brief';
import { shellBriefText, SHELL_BRIEF_MAX_CHARS } from '../../shared/shell-brief';

const INDEX_HTML = readFileSync(resolve(__dirname, '../../index.html'), 'utf8');

function mountShippedSkeleton(): void {
  const app = INDEX_HTML.match(/<div id="app">[\s\S]*?<\/div>\s*<aside id="country-deep-dive-panel"/);
  if (!app) throw new Error('index.html skeleton not found');
  document.body.innerHTML = app[0].replace(/<aside id="country-deep-dive-panel"$/, '');
}

const firstPanel = (): HTMLElement => document.querySelector<HTMLElement>('.skeleton-grid .skeleton-panel')!;

describe('shellBriefText', () => {
  it('drops citations, emphasis, bullets and section headers', () => {
    const raw = [
      '**SITUATION NOW**',
      'Militants attacked a mining project in Pakistan, killing five [1][2][3]. A clearance operation is underway [8].',
      '- Talks resume **Monday** [E2].',
    ].join('\n');
    expect(shellBriefText(raw)).toBe(
      'Militants attacked a mining project in Pakistan, killing five. A clearance operation is underway. Talks resume Monday.',
    );
  });

  it('caps a long brief at a sentence boundary', () => {
    const sentence = 'Talks between the parties resumed after a week of strikes on energy sites. ';
    const text = shellBriefText(sentence.repeat(20));
    expect(text.length).toBeLessThanOrEqual(SHELL_BRIEF_MAX_CHARS);
    expect(text.endsWith('sites.')).toBe(true);
  });

  it('keeps the ellipsis cut within the cap', () => {
    const text = shellBriefText('x'.repeat(SHELL_BRIEF_MAX_CHARS * 2));
    expect(text.length).toBeLessThanOrEqual(SHELL_BRIEF_MAX_CHARS);
    expect(text.endsWith('…')).toBe(true);
  });

  it('keeps prose that starts like a section header', () => {
    const raw = ['WHAT THIS MEANS FOR MARKETS', 'What this means for oil transit is higher war-risk premiums.'].join('\n');
    expect(shellBriefText(raw)).toBe('What this means for oil transit is higher war-risk premiums.');
  });

  it('strips indented headings and bullets', () => {
    const raw = ['  ## SITUATION NOW', '  - Talks resume Monday.', '  * Shipping reroutes.'].join('\n');
    expect(shellBriefText(raw)).toBe('Talks resume Monday. Shipping reroutes.');
  });
});

describe('paintShellWorldBrief', () => {
  beforeEach(() => {
    mountShippedSkeleton();
    variant.value = 'full';
  });

  it('writes the brief into the first skeleton panel of the shipped shell', () => {
    expect(paintShellWorldBrief(document, 'Ceasefire holds in the north [1].')).toBe(true);
    const panel = firstPanel();
    expect(panel.querySelector('.skeleton-panel-title')?.textContent).toBe('AI Insights');
    expect(panel.querySelector('.skeleton-panel-kicker')?.textContent).toBe('World brief');
    const copy = panel.querySelector('.skeleton-panel-copy')!;
    expect(copy.textContent).toBe('Ceasefire holds in the north.');
    expect(copy.classList.contains('skeleton-panel-brief')).toBe(true);
    expect(panel.querySelectorAll('.skeleton-line')).toHaveLength(0);
    expect(panel.hasAttribute('data-shell-brief')).toBe(true);
  });

  it('renders brief text as text, never markup', () => {
    paintShellWorldBrief(document, '<img src=x onerror=alert(1)> Markets fell.');
    const copy = firstPanel().querySelector('.skeleton-panel-copy')!;
    expect(copy.querySelector('img')).toBeNull();
    expect(copy.textContent).toContain('<img src=x onerror=alert(1)>');
  });

  it('does nothing once the App has replaced the skeleton', () => {
    document.body.innerHTML = '<div id="app"><main id="main"></main></div>';
    expect(paintShellWorldBrief(document, 'Markets fell.')).toBe(false);
  });

  it('paints once', () => {
    expect(paintShellWorldBrief(document, 'First.')).toBe(true);
    expect(paintShellWorldBrief(document, 'Second.')).toBe(false);
    expect(firstPanel().querySelector('.skeleton-panel-copy')?.textContent).toBe('First.');
  });

  it('keeps the brief in the second skeleton panel on a variant site', () => {
    variant.value = 'finance';
    expect(paintShellWorldBrief(document, 'Markets fell [1].')).toBe(true);
    const panels = document.querySelectorAll<HTMLElement>('.skeleton-grid .skeleton-panel');
    expect(panels[0]!.hasAttribute('data-shell-brief')).toBe(false);
    expect(panels[1]!.querySelector('.skeleton-panel-title')?.textContent).toBe('AI Market Insights');
    expect(panels[1]!.querySelector('.skeleton-panel-copy')?.textContent).toBe('Markets fell.');
  });

});

describe('paintShellWorldBriefFromResponse', () => {
  const fastTier = (insights: unknown, init: ResponseInit = { status: 200 }): Response =>
    new Response(JSON.stringify({ data: { insights } }), init);
  const freshInsights = (worldBrief = 'Ceasefire holds [1].') => ({
    worldBrief,
    topStories: [{ primaryTitle: 'Ceasefire holds' }],
    generatedAt: new Date(Date.now() - 60_000).toISOString(),
    status: 'ok',
  });

  beforeEach(() => {
    mountShippedSkeleton();
    variant.value = 'full';
    localStorage.clear();
  });
  afterEach(() => localStorage.clear());

  it('paints a fresh brief from the fast-tier response', async () => {
    expect(await paintShellWorldBriefFromResponse(fastTier(freshInsights()))).toBe(true);
    expect(firstPanel().querySelector('.skeleton-panel-copy')?.textContent).toBe('Ceasefire holds.');
  });

  it('rejects a stale snapshot', async () => {
    const stale = { ...freshInsights(), generatedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString() };
    expect(await paintShellWorldBriefFromResponse(fastTier(stale))).toBe(false);
    expect(firstPanel().hasAttribute('data-shell-brief')).toBe(false);
  });

  it('ignores an error response', async () => {
    expect(await paintShellWorldBriefFromResponse(fastTier(freshInsights(), { status: 503 }))).toBe(false);
  });

  it('skips variants without the AI Insights panel', async () => {
    variant.value = 'happy';
    expect(await paintShellWorldBriefFromResponse(fastTier(freshInsights()))).toBe(false);
  });

  it.each([
    ['tech', 'AI Insights'],
    ['finance', 'AI Market Insights'],
    ['commodity', 'AI Commodity Insights'],
    ['energy', 'AI Energy Insights'],
  ])('paints the %s brief into the second skeleton panel with its panel title', async (variantName, title) => {
    variant.value = variantName;
    expect(await paintShellWorldBriefFromResponse(fastTier(freshInsights()))).toBe(true);
    const panels = document.querySelectorAll<HTMLElement>('.skeleton-grid .skeleton-panel');
    expect(panels[0]!.hasAttribute('data-shell-brief')).toBe(false);
    expect(panels[1]!.querySelector('.skeleton-panel-title')?.textContent).toBe(title);
    expect(panels[1]!.querySelector('.skeleton-panel-kicker')?.textContent).toBe('World brief');
    expect(panels[1]!.getAttribute('aria-label')).toBe(`${title} world brief`);
    expect(panels[1]!.querySelector('.skeleton-panel-copy')?.textContent).toBe('Ceasefire holds.');
  });

  it('skips visitors who turned AI Insights off', async () => {
    localStorage.setItem('worldmonitor-panels', JSON.stringify({ insights: { enabled: false } }));
    expect(await paintShellWorldBriefFromResponse(fastTier(freshInsights()))).toBe(false);
  });

  it('paints for a saved layout that keeps AI Insights', async () => {
    localStorage.setItem('worldmonitor-panels', JSON.stringify({ insights: { enabled: true } }));
    expect(await paintShellWorldBriefFromResponse(fastTier(freshInsights()))).toBe(true);
  });

  it('re-checks the AI Insights setting after the body is read', async () => {
    let release!: () => void;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        release = () => {
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ data: { insights: freshInsights() } })));
          controller.close();
        };
      },
    });
    const pending = paintShellWorldBriefFromResponse(new Response(body, { status: 200 }));
    localStorage.setItem('worldmonitor-panels', JSON.stringify({ insights: { enabled: false } }));
    release();
    expect(await pending).toBe(false);
    expect(firstPanel().hasAttribute('data-shell-brief')).toBe(false);
  });

  it('cancels a body it will not read', async () => {
    variant.value = 'happy';
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
    expect(await paintShellWorldBriefFromResponse(new Response(body, { status: 200 }))).toBe(false);
    expect(cancelled).toBe(true);
  });
});

describe('paintShellWorldBrief LCP eligibility', () => {
  beforeEach(() => {
    mountShippedSkeleton();
    variant.value = 'full';
  });

  it('paints the brief into a new element, not the already-painted placeholder', () => {
    const placeholder = firstPanel().querySelector('.skeleton-panel-copy')!;
    paintShellWorldBrief(document, 'Markets fell.');
    const brief = firstPanel().querySelector('.skeleton-panel-brief')!;
    expect(brief).not.toBe(placeholder);
    expect(placeholder.isConnected).toBe(false);
  });
});
