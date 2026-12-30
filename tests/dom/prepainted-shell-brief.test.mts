/**
 * The World Brief arrives inside the dashboard HTML as a small script
 * (shared/shell-brief.ts). These tests run that script against the shipped
 * skeleton, then check that the entry script leaves the result alone.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { reported, variant } = vi.hoisted(() => ({
  reported: vi.fn(),
  variant: { value: 'full' },
}));

vi.mock('@/config/variant', () => ({
  get SITE_VARIANT() { return variant.value; },
}));
vi.mock('@/bootstrap/first-data-mark', () => ({ reportFirstData: reported }));

import { resetFirstHeadlinesForTests } from '@/services/first-headlines-prefetch';
import { setShellHeadlinesExpected } from '@/bootstrap/shell-headlines';
import {
  adoptPrepaintedShellBrief,
  isShellBriefWanted,
  paintShellWorldBrief,
} from '@/bootstrap/shell-world-brief';
import { SHELL_BRIEF_MARKER, SHELL_BRIEF_PAINTED_MARK, shellBriefScript } from '../../shared/shell-brief';

const INDEX_HTML = readFileSync(resolve(__dirname, '../../index.html'), 'utf8');
const TEXT = 'Ceasefire holds in the north.';

function mountShippedSkeleton(): void {
  const app = INDEX_HTML.match(/<div id="app">[\s\S]*?<\/div>\s*<aside id="country-deep-dive-panel"/);
  if (!app) throw new Error('index.html skeleton not found');
  document.body.innerHTML = app[0].replace(/<aside id="country-deep-dive-panel"$/, '');
}

/** Runs the script where the server puts it, the way a parser would. */
function runInjectedScript(text = TEXT, generatedAt = Date.now() - 60_000, panelTitle = 'AI Insights'): void {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_COMMENT);
  let marker: Node | null = null;
  while (walker.nextNode()) {
    if (`<!--${walker.currentNode.nodeValue}-->` === SHELL_BRIEF_MARKER) marker = walker.currentNode;
  }
  if (!marker) throw new Error('marker not found');
  const source = shellBriefScript(text, generatedAt, panelTitle).match(/^<script nonce="wm-static-bootstrap" data-wm-shell-brief>([\s\S]*)<\/script>$/);
  if (!source) throw new Error('unexpected script markup');
  marker.parentNode!.removeChild(marker);
  new Function(source[1]!)();
}

const panels = () => [...document.querySelectorAll<HTMLElement>('.skeleton-grid .skeleton-panel')];

beforeEach(() => {
  mountShippedSkeleton();
  variant.value = 'full';
  reported.mockClear();
  resetFirstHeadlinesForTests();
  localStorage.clear();
  window.history.replaceState(null, '', '/dashboard');
});
afterEach(() => {
  resetFirstHeadlinesForTests();
  localStorage.clear();
  window.history.replaceState(null, '', '/');
});

describe('the script in the page', () => {
  it('writes the same panel the entry script would, marked as the page\'s own', () => {
    setShellHeadlinesExpected(true);
    paintShellWorldBrief(document, TEXT);
    const expected = panels()[1]!.outerHTML.replace('data-shell-brief=""', 'data-shell-brief="page"');

    mountShippedSkeleton();
    runInjectedScript();
    expect(panels()[1]!.outerHTML).toBe(expected);
    expect(panels()[0]!.hasAttribute('data-shell-brief')).toBe(false);
  });

  it('writes the variant panel title the page was built for', () => {
    variant.value = 'finance';
    paintShellWorldBrief(document, TEXT);
    const expected = panels()[1]!.outerHTML.replace('data-shell-brief=""', 'data-shell-brief="page"');

    mountShippedSkeleton();
    runInjectedScript(TEXT, Date.now() - 60_000, 'AI Market Insights');
    expect(panels()[1]!.outerHTML).toBe(expected);
    expect(panels()[1]!.querySelector('.skeleton-panel-title')?.textContent).toBe('AI Market Insights');
    expect(panels()[1]!.getAttribute('aria-label')).toBe('AI Market Insights world brief');
  });

  it('writes brief text as text, never markup', () => {
    const hostile = '<img src=x onerror=alert(1)></script> Markets fell.';
    runInjectedScript(hostile);
    const copy = panels()[1]!.querySelector('.skeleton-panel-brief')!;
    expect(copy.querySelector('img')).toBeNull();
    expect(copy.textContent).toBe(hostile);
  });

  it('stays blank for a visitor who turned AI Insights off', () => {
    localStorage.setItem('worldmonitor-panels', JSON.stringify({ insights: { enabled: false } }));
    runInjectedScript();
    expect(document.querySelector('[data-shell-brief]')).toBeNull();
  });

  it('paints when the saved panel settings cannot be read', () => {
    localStorage.setItem('worldmonitor-panels', '{broken');
    runInjectedScript();
    expect(document.querySelector('[data-shell-brief]')).not.toBeNull();
  });

  it('does not show a brief past the age the dashboard accepts', () => {
    runInjectedScript(TEXT, Date.now() - 60 * 60_000);
    expect(document.querySelector('[data-shell-brief]')).toBeNull();
  });

  it.each(['?settings=1', '?foo=1&live-channels=1', '?settings=%31'])('does nothing in the %s window', (search) => {
    window.history.replaceState(null, '', `/dashboard${search}`);
    runInjectedScript();
    expect(document.querySelector('[data-shell-brief]')).toBeNull();
  });
});

describe('when the brief was painted', () => {
  const marks = () => performance.getEntriesByName(SHELL_BRIEF_PAINTED_MARK, 'mark');
  const afterPaint = () => new Promise<void>((done) => requestAnimationFrame(() => setTimeout(done, 0)));
  const place = (top: number) => vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    .mockReturnValue({ top, bottom: top + 100, left: 0, right: 100, width: 100, height: 100 } as DOMRect);

  beforeEach(async () => {
    // Let the frames queued by earlier tests run before counting marks.
    await afterPaint();
    performance.clearMarks(SHELL_BRIEF_PAINTED_MARK);
  });
  afterEach(() => vi.restoreAllMocks());

  it('is recorded by the page, not by the entry script that loads later', async () => {
    place(10);
    runInjectedScript();
    await afterPaint();
    expect(marks()).toHaveLength(1);
    await new Promise((done) => setTimeout(done, 40));
    adoptPrepaintedShellBrief();
    expect(reported).toHaveBeenCalledWith('shell-brief', expect.anything(), marks()[0]!.startTime);
  });

  it('is not recorded for a brief below the first screen', async () => {
    place(window.innerHeight + 10);
    runInjectedScript();
    await afterPaint();
    expect(marks()).toHaveLength(0);
  });
});

describe('the entry script after the page painted the brief', () => {
  it('counts it as the first data on screen', () => {
    runInjectedScript();
    adoptPrepaintedShellBrief();
    expect(reported).toHaveBeenCalledTimes(1);
    expect(reported).toHaveBeenCalledWith('shell-brief', panels()[1]!.querySelector('.skeleton-panel-brief'), undefined);
  });

  it('reports nothing when the page has no brief', () => {
    adoptPrepaintedShellBrief();
    expect(reported).not.toHaveBeenCalled();
  });

  it('never paints a second brief, whether or not headlines are coming', () => {
    runInjectedScript();
    for (const expected of [false, true]) {
      setShellHeadlinesExpected(expected);
      expect(paintShellWorldBrief(document, 'A newer brief.')).toBe(false);
    }
    expect(document.querySelectorAll('[data-shell-brief]')).toHaveLength(1);
  });

  it('keeps the brief where the page put it when the headlines fail', () => {
    runInjectedScript();
    const before = panels();
    setShellHeadlinesExpected(true);
    setShellHeadlinesExpected(false);
    expect(panels()).toEqual(before);
    expect(panels()[1]!.querySelector('.skeleton-panel-brief')?.textContent).toBe(TEXT);
  });

  it('does not read the fast tier a second time for a brief already shown', () => {
    expect(isShellBriefWanted()).toBe(true);
    runInjectedScript();
    expect(isShellBriefWanted()).toBe(false);
  });

  it.each(['full', 'tech', 'finance', 'commodity', 'energy'])('wants the brief on %s', (variantName) => {
    variant.value = variantName;
    expect(isShellBriefWanted()).toBe(true);
  });

  it('does not want the brief on happy', () => {
    variant.value = 'happy';
    expect(isShellBriefWanted()).toBe(false);
  });
});
