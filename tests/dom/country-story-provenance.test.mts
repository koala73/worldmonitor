import { describe, expect, it } from 'vitest';
import { withoutOwnSourceSuffix } from '@/utils/headline-title';
import { itemAttribution } from '@/components/news/source-provenance';
import { readFileSync } from 'node:fs';
import { URL as FileURL } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { collectBriefSources, renderBriefSourcesFooter } from '@/utils/brief-sources';
import { formatIntelBrief, renderBriefEvidenceFooter } from '@/utils/format-intel-brief';
import { trustedHtml, setTrustedHtml } from '@/utils/dom-utils';
import { validateUrl } from '@/utils/sanitize';
import { createCountryBriefOutput, freezeBriefContent, type BriefOutputSnapshot } from '@/components/CountryBriefOutput';
import { briefSectionState, summarizeCountryBrief, BRIEF_SECTIONS } from '@/components/country-brief-presentation';

const source = readFileSync(new FileURL('../../src/components/CountryDeepDivePanel.ts', import.meta.url), 'utf8');
const syntax = ts.createSourceFile('panel.ts', source, ts.ScriptTarget.Latest, true);
const declaration = syntax.statements.find(statement => ts.isClassDeclaration(statement) && statement.name?.text === 'CountryDeepDivePanel') as ts.ClassDeclaration;
const methods = ['openOutput', 'restoreActionFocus', 'keepFocusInside', 'show', 'resetPanelContent', 'updateBrief', 'renderBriefContent', 'appendBriefHeadlines', 'renderBriefHeadlines', 'focusedBriefHeadline', 'restoreBriefHeadlineFocus', 'formatBrief', 'isSignalRowsBrief'].map(name => declaration.members.find(member => ts.isMethodDeclaration(member) && member.name.getText(syntax) === name)!.getText(syntax));
const executable = ts.transpileModule(`class Harness {${methods.join('\n')}} exports.Harness=Harness;`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;

function element(tag: string, className = '', text = ''): HTMLElement {
  const node = document.createElement(tag); node.className = className; node.textContent = text; return node;
}

function fixture() {
  let captured: BriefOutputSnapshot | undefined;
  const failures: unknown[] = [];
  const outputModule = { freezeBriefContent, createCountryBriefOutput: (...args: Parameters<typeof createCountryBriefOutput>) => {
    captured = args[0]; return createCountryBriefOutput(...args);
  } };
  const context = { exports: {} as { Harness?: new () => any }, Date, Array, AbortController, clearTimeout, document,
    console: { error: (...args: unknown[]) => failures.push(args) }, BRIEF_SECTIONS, briefSectionState, summarizeCountryBrief,
    collectBriefSources, renderBriefSourcesFooter, renderBriefEvidenceFooter, formatIntelBrief, trustedHtml, setTrustedHtml,
    validateUrl, decodeHtmlEntities: (value: string) => value, withoutOwnSourceSuffix, itemAttribution, t: (key: string) => key, getLocale: () => 'en-US', showToast: (message: string) => failures.push(message), require: () => outputModule };
  vm.runInNewContext(executable, context);
  const panel = new context.exports.Harness!();
  panel.abortController = new AbortController(); Object.defineProperty(panel, 'signal', { get: () => panel.abortController.signal });
  Object.assign(panel, { currentCode: 'CA', currentName: 'Canada', currentHeadlineCount: 0, currentHeadlines: [], formatRelativeTime: () => '1h ago', outputClose: null, outputRequestSignal: null,
    panel: element('div'), content: element('div'), sections: [], infrastructureByType: new Map(), isVisible: () => true, el: element,
    makeEmpty: (message: string) => element('div', 'cdp-empty', message), open: () => {}, tearDownFiveFactorScorecard: () => {},
    destroyResilienceWidget: () => {}, destroyIntelMemory: () => {}, tearDownFollowButton: () => {}, imageryContext: element('div') });
  document.body.replaceChildren(panel.content);
  const shell = element('div', 'cdp-shell'); panel.content.append(shell);
  const assessment = element('section', 'cdp-card'); panel.briefBody = element('div', 'cdp-card-body'); assessment.append(panel.briefBody); shell.append(assessment);
  panel.sections.push({ id: 'assessment', title: 'Assessment', card: assessment, body: panel.briefBody });
  panel.newsBody = element('div'); shell.append(panel.newsBody);
  panel.renderSkeleton = () => { panel.resetPanelContent(); panel.content.append(element('div', 'cdp-shell')); };
  panel.updateBrief({ code: 'CA', brief: 'The assessment cites [wm:fixture-evidence] and a news report [1]. Missing observations remain unknown.',
    generatedAt: '2026-10-04T11:22:33Z', cached: true,
    sources: [{ title: 'News observation', source: 'Fixture News Agency', url: 'https://example.com/news', publishedAt: '2026-10-02T05:06:07Z' }],
    evidence: [{ id: 'fixture-evidence', label: 'Fixture evidence observation', value: 'Unknown coverage', asOf: '2026-10-03T09:12:34Z', url: 'https://example.com/data' }] });
  return { panel, failures, snapshot: () => captured!, paper: () => panel.content.querySelector('.cdp-output-paper') as HTMLElement };
}

describe('Actual assessment renderer to captured story provenance', () => {
  it('retains cited evidence, Unknown, original dates and metadata alongside news without duplicate footers', async () => {
    const { panel, failures, snapshot, paper } = fixture();
    const metadata = panel.briefBody.querySelector('.cdp-assessment-meta').textContent;
    expect(metadata).toContain('Cached'); expect(metadata).toContain('Updated');
    await panel.openOutput('story', element('button'));
    expect(failures).toEqual([]);
    expect(paper().textContent, 'Story must preserve the evidence cited by its assessment').toContain('Fixture evidence observation');
    for (const text of ['[wm:fixture-evidence]', 'Unknown coverage', '2026-10-03', 'Fixture News Agency', '2026-10-02', metadata]) expect(paper().textContent).toContain(text);
    expect(paper().querySelectorAll('.cdp-brief-evidence')).toHaveLength(1);
    expect(paper().querySelectorAll('.cdp-brief-sources')).toHaveLength(2);
    expect(paper().querySelector('.cdp-assessment-meta')?.textContent).toBe(metadata);
    const report = createCountryBriefOutput(snapshot(), 'report', () => {});
    for (const text of ['Fixture evidence observation', 'Unknown coverage', '2026-10-03', 'Fixture News Agency', '2026-10-02', metadata]) expect(report.textContent).toContain(text);
  });

  it('keeps captured country, footers and original metadata frozen after live assessment and country changes', async () => {
    const { panel, snapshot } = fixture(); await panel.openOutput('story', element('button'));
    const captured = snapshot(); const before = captured.story[0]!.content.outerHTML;
    panel.updateBrief({ code: 'CA', brief: 'Replacement assessment', generatedAt: '2026-10-06T01:02:03Z', cached: false, sources: [], evidence: [] });
    panel.show('France', 'FR', null, null);
    expect(panel.currentCode).toBe('FR'); expect(captured.code).toBe('CA'); expect(captured.country).toBe('Canada');
    expect(captured.story[0]!.content.outerHTML).toBe(before);
    const story = createCountryBriefOutput(captured, 'story', () => {});
    expect(story.textContent).toContain('Fixture evidence observation'); expect(story.textContent).toContain('2026-10-03');
    expect(story.textContent).not.toContain('Replacement assessment'); expect(story.textContent).not.toContain('France');
  });

  it('keeps each fallback signal on its own row in the summary view', () => {
    const { panel } = fixture();
    panel.updateBrief({ code: 'CA', fallback: true, signalRows: true, brief: '**Instability Index: 52/100** (Elevated, Rising)\nActive protests: 1\nMilitary aircraft tracked: 3' });
    const summary = panel.briefBody.querySelector('.cdp-assessment-text.cdp-summary-only') as HTMLElement;
    const rows = [...summary.querySelectorAll('.brief-para, .brief-section-header')].map((row) => row.textContent?.trim());
    expect(rows).toEqual(expect.arrayContaining(['Active protests: 1', 'Military aircraft tracked: 3']));
  });

  it('keeps a local-model prose fallback on the three-sentence summary', () => {
    const { panel } = fixture();
    const prose = 'One happened. Two followed. Three came next. Four was later. Five closed it. Six was extra.';
    panel.updateBrief({ code: 'CA', fallback: true, brief: prose });
    const summary = panel.briefBody.querySelector('.cdp-assessment-text.cdp-summary-only') as HTMLElement;
    expect(summary.textContent).toContain('Three came next.');
    expect(summary.textContent).not.toContain('Four was later.');
  });

  // A signal refresh rewrites only a signal-row brief; it must not replace
  // local-model prose (and its sources), which also carries the Fallback badge.
  it('reports signal rows only for signal-row briefs, not local-model prose', () => {
    const { panel } = fixture();
    panel.updateBrief({ code: 'CA', fallback: true, brief: 'One happened. Two followed.' });
    expect(panel.isSignalRowsBrief()).toBe(false);
    panel.updateBrief({ code: 'CA', fallback: true, signalRows: true, brief: 'Active protests: 1' });
    expect(panel.isSignalRowsBrief()).toBe(true);
    panel.updateBrief({ code: 'CA', brief: 'A full AI brief.' });
    expect(panel.isSignalRowsBrief()).toBe(false);
    // Closing the page (hide) clears the brief but leaves the flag set.
    panel.updateBrief({ code: 'CA', fallback: true, signalRows: true, brief: 'Active protests: 1' });
    panel.currentBrief = null;
    expect(panel.isSignalRowsBrief()).toBe(false);
  });

  describe('what a visitor without the written brief sees first', () => {
    const headline = (n: number) => ({ title: `Headline ${n}`, source: 'Reuters', link: `https://example.com/${n}`, pubDate: new Date() });
    const order = (body: HTMLElement) => [...body.children].filter(node => !(node as HTMLElement).hidden).map(node => node.className.split(' ')[0]);

    it('puts headlines before the only sign-in prompt when there are no signals', () => {
      const { panel } = fixture();
      panel.currentHeadlines = [1, 2, 3, 4].map(headline);
      panel.updateBrief({ code: 'CA', brief: '', signalRows: true, accessNotice: 'sign-in' });
      expect(order(panel.briefBody)).toEqual(['cdp-brief-headlines', 'cdp-brief-access']);
      const rows = [...panel.briefBody.querySelectorAll('.cdp-brief-headline')] as HTMLAnchorElement[];
      expect(rows.map(row => row.getAttribute('href'))).toEqual(['https://example.com/1', 'https://example.com/2', 'https://example.com/3']);
      expect(rows[0]!.textContent).toContain('Reuters • 1h ago');
      expect(panel.briefBody.querySelectorAll('.panel-locked-cta')).toHaveLength(1);
    });

    it('puts signal rows and headlines before the upgrade link', () => {
      const { panel } = fixture();
      panel.currentHeadlines = [headline(1)];
      panel.updateBrief({ code: 'CA', brief: 'Active protests: 1', fallback: true, signalRows: true, accessNotice: 'pro' });
      const shown = order(panel.briefBody);
      expect(shown[0]).toBe('cdp-assessment-text');
      expect(shown.slice(-2)).toEqual(['cdp-brief-headlines', 'cdp-brief-access']);
      expect(panel.briefBody.querySelector('a.panel-locked-cta')?.getAttribute('href')).toBe('/pro#pricing');
      expect(panel.briefBody.textContent).not.toContain('Fallback');
    });

    it('adds headlines that load after the brief, and drops them when they clear', () => {
      const { panel } = fixture();
      panel.updateBrief({ code: 'CA', brief: '', signalRows: true, accessNotice: 'sign-in' });
      expect(order(panel.briefBody)).toEqual(['cdp-brief-access']);
      panel.currentHeadlines = [headline(1)]; panel.renderBriefHeadlines();
      expect(order(panel.briefBody)).toEqual(['cdp-brief-headlines', 'cdp-brief-access']);
      panel.currentHeadlines = []; panel.renderBriefHeadlines();
      expect(order(panel.briefBody)).toEqual(['cdp-brief-access']);
    });

    it('keeps the query string of a headline link', () => {
      const { panel } = fixture();
      panel.currentHeadlines = [{ ...headline(1), link: 'https://example.com/read?edition=world&id=42' }];
      panel.updateBrief({ code: 'CA', brief: '', signalRows: true, accessNotice: 'sign-in' });
      expect(panel.briefBody.querySelector('.cdp-brief-headline')?.getAttribute('href')).toBe('https://example.com/read?edition=world&id=42');
    });

    it('keeps keyboard focus on a headline when the list is redrawn', () => {
      const { panel } = fixture();
      const focused = () => (document.activeElement as HTMLElement | null)?.getAttribute('href');
      panel.closeButton = element('button'); document.body.append(panel.closeButton);
      panel.currentHeadlines = [headline(1), headline(2)];
      panel.updateBrief({ code: 'CA', brief: '', signalRows: true, accessNotice: 'sign-in' });
      (panel.briefBody.querySelectorAll('.cdp-brief-headline')[1] as HTMLElement).focus();
      panel.currentHeadlines = [headline(3), headline(2)]; panel.renderBriefHeadlines();
      expect(focused()).toBe('https://example.com/2');
      // A signal refresh rebuilds the whole brief, not just the list.
      panel.updateBrief({ code: 'CA', brief: 'Active protests: 1', fallback: true, signalRows: true, accessNotice: 'sign-in' });
      expect(focused()).toBe('https://example.com/2');
      panel.currentHeadlines = [headline(3)]; panel.renderBriefHeadlines();
      expect(focused()).toBe('https://example.com/3');
      panel.currentHeadlines = []; panel.renderBriefHeadlines();
      expect(document.activeElement).toBe(panel.closeButton);
    });

    it('keeps keyboard focus on the sign-in button when the brief is rebuilt', () => {
      const { panel } = fixture();
      panel.closeButton = element('button');
      panel.panel.classList.add('active'); panel.panel.append(panel.closeButton, panel.content); document.body.append(panel.panel);
      panel.updateBrief({ code: 'CA', brief: '', signalRows: true, accessNotice: 'sign-in' });
      const signIn = () => panel.briefBody.querySelector('.panel-locked-cta') as HTMLElement;
      const first = signIn(); first.focus();
      panel.updateBrief({ code: 'CA', brief: 'Active protests: 1', fallback: true, signalRows: true, accessNotice: 'sign-in' });
      expect(signIn()).not.toBe(first);
      expect(document.activeElement).toBe(signIn());
      // Signed in since: the button is gone, so focus moves to the close button.
      panel.updateBrief({ code: 'CA', brief: 'A full AI brief.' });
      expect(document.activeElement).toBe(panel.closeButton);
    });

    it('leaves a written brief alone', () => {
      const { panel } = fixture();
      panel.currentHeadlines = [headline(1)];
      panel.updateBrief({ code: 'CA', brief: 'A full AI brief.' });
      expect(panel.briefBody.querySelector('.cdp-brief-headlines')).toBeNull();
    });
  });

  it('preserves actual unavailable assessment state without stale footers or invented clocks', async () => {
    const { panel, failures, paper } = fixture();
    panel.updateBrief({ code: 'CA', error: 'Assessment source unavailable' });
    await panel.openOutput('story', element('button'));
    expect(failures).toEqual([]); expect(paper().textContent).toContain('Assessment is not available in this snapshot.');
    expect(paper().querySelector('.cdp-brief-sources, .cdp-assessment-meta')).toBeNull();
    expect(paper().textContent).not.toContain('2026-10-03'); expect(paper().textContent).not.toContain('Updated');
  });
});
