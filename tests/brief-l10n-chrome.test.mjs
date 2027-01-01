import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { renderDigestEmailHtml, injectBriefCta } from '../scripts/lib/digest-email-html.mjs';
import { buildDigestDeliveryPlan } from '../scripts/lib/digest-delivery-plan.mjs';
import { injectEmailSummary } from '../scripts/lib/email-summary-html.mjs';
import { subjectForBrief } from '../scripts/lib/digest-orchestration-helpers.mjs';
import { buildDigestWebhookPayload } from '../scripts/lib/digest-corroboration.mjs';
import { briefPlural, briefT } from '../shared/brief-strings.js';
import { BRIEF_STRINGS } from '../shared/brief-strings.data.js';

// English dates are formatted in the host time zone; pin it so fixed-date assertions hold.
process.env.TZ = 'UTC';

const require = createRequire(import.meta.url);
const { buildTeamsDigestPayload } = require('../scripts/lib/notification-teams.cjs');

const NOW = Date.UTC(2026, 10, 17, 7, 0, 0);
const stories = [
  { title: 'Story one', severity: 'critical', sources: ['Reuters'], link: 'https://news.example/1' },
  { title: 'Story two', severity: 'high', sources: ['AP'], link: 'https://news.example/2' },
];
const synthesis = { lead: 'Lead text.', threads: [{ tag: 'Energy', teaser: 'Oil' }], signals: ['Watch this'] };

describe('localized email chrome', () => {
  it('renders French labels and keeps English as the default', () => {
    const fr = renderDigestEmailHtml({ stories, nowMs: NOW, synthesis, magazineUrl: 'https://worldmonitor.app/brief/x', lang: 'fr' }).html;
    for (const label of [briefT('fr', 'email.execSummary'), briefT('fr', 'email.signalsToWatch'), briefT('fr', 'email.openDashboard'), '17 novembre 2026', briefT('fr', 'threat.critical')]) {
      assert.ok(fr.includes(label), label);
    }
    assert.ok(fr.includes('WorldMonitor Brief'));
    const en = renderDigestEmailHtml({ stories, nowMs: NOW, synthesis, magazineUrl: 'https://worldmonitor.app/brief/x' }).html;
    for (const label of ['Executive Summary', 'Signals to watch:', 'Open Dashboard', 'November 17, 2026', 'Open your WorldMonitor Brief →']) {
      assert.ok(en.includes(label), label);
    }
  });

  it('marks a story and a thread left in English, and nothing else', () => {
    const [localizedOne, englishTwo] = buildDigestDeliveryPlan({
      briefStories: [{}, {}], rawStories: [],
      localizedBriefStories: [
        { headline: 'عنوان', threatLevel: 'high', description: 'وصف' },
        { headline: 'Port shut.', threatLevel: 'high', description: 'U.S. officials said so.', lang: 'en' },
      ],
    }).formatterStories;
    assert.equal('lang' in localizedOne, false);
    const mixed = { lead: 'ملخص', threads: [{ tag: 'طاقة', teaser: 'نفط' }, { tag: 'Energy', teaser: 'Oil.', lang: 'en' }], signals: [] };
    const render = (lang) => renderDigestEmailHtml({ stories: [localizedOne, englishTwo], nowMs: NOW, synthesis: mixed, lang }).html;
    const ar = render('ar');
    assert.equal(ar.match(/lang="en" dir="ltr"/g).length, 2);
    assert.match(ar, /<div lang="en" dir="ltr"><span[^>]*>Port shut\.<\/span><div[^>]*>U\.S\. officials said so\.<\/div><\/div>/);
    assert.match(ar, /<div lang="en" dir="ltr"[^>]*><b[^>]*>Energy<\/b> — Oil\.<\/div>/);
    assert.equal(render('fr').match(/<div lang="en"[ >]/g).length, 2);
    assert.equal(render('fr').includes('dir="ltr"'), false);
  });

  it('localizes story phase and coverage labels, English unchanged', () => {
    const tagged = [{ ...stories[0], phase: 'sustained', corroboration: { state: 'corroborated', publishers: 3 } }];
    const fr = renderDigestEmailHtml({ stories: tagged, nowMs: NOW, synthesis, lang: 'fr' }).html;
    assert.ok(fr.includes(briefT('fr', 'phase.sustained')));
    assert.ok(fr.includes(briefT('fr', 'coverage.label', { text: briefPlural('fr', 'coverage.independent', 3) })));
    assert.ok(!fr.includes('Coverage:'));
    const en = renderDigestEmailHtml({ stories: tagged, nowMs: NOW, synthesis }).html;
    assert.ok(en.includes('Sustained'));
    assert.ok(en.includes('Coverage: 3 independent publishers'));
  });

  // Every French string gets the four HTML delimiters appended, so a call
  // site that stops escaping a translation shows them raw.
  it('escapes HTML delimiters in translated strings', () => {
    const MARK = 'A & B <b> "c"';
    const ENCODED = 'A &amp; B &lt;b&gt; &quot;c&quot;';
    const original = BRIEF_STRINGS.fr;
    const tainted = (value) => (typeof value === 'string'
      ? `${value} ${MARK}`
      : Object.fromEntries(Object.entries(value).map(([form, text]) => [form, `${text} ${MARK}`])));
    BRIEF_STRINGS.fr = Object.fromEntries(Object.entries(original).map(([key, value]) => [key, tainted(value)]));
    try {
      const tagged = [{ ...stories[0], phase: 'sustained', corroboration: { state: 'corroborated', publishers: 3 } }, stories[1]];
      const many = Array.from({ length: 40 }, (_, i) => ({ ...stories[1], title: `Story ${i} ${'x'.repeat(400)}` }));
      const outputs = {
        email: renderDigestEmailHtml({ stories: tagged, nowMs: NOW, synthesis, magazineUrl: 'https://worldmonitor.app/brief/x', lang: 'fr' }).html,
        shortened: renderDigestEmailHtml({ stories: many, nowMs: NOW, magazineUrl: 'https://worldmonitor.app/b', maxBytes: 12_000, lang: 'fr' }).html,
        cta: injectBriefCta('<div data-brief-cta-slot></div>', 'https://worldmonitor.app/b', 'fr'),
        summary: injectEmailSummary('<div data-ai-summary-slot></div>', synthesis, 'fr'),
      };
      for (const [name, html] of Object.entries(outputs)) {
        assert.ok(html.includes(ENCODED), `${name}: the translated text is present, encoded`);
        assert.ok(!html.includes(MARK) && !html.includes('<b> "c"'), `${name}: a translation reached the HTML unescaped`);
      }
    } finally {
      BRIEF_STRINGS.fr = original;
    }
    assert.equal(briefT('fr', 'email.execSummary'), original['email.execSummary']);
    assert.ok(injectEmailSummary('<div data-ai-summary-slot></div>', 'x', 'en').includes('Executive Summary'));
  });

  it('localizes the truncation notice', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ ...stories[1], title: `Story ${i} ${'x'.repeat(400)}` }));
    const { html, truncated } = renderDigestEmailHtml({ stories: many, nowMs: NOW, magazineUrl: 'https://worldmonitor.app/b', maxBytes: 12_000, lang: 'de' });
    assert.equal(truncated, true);
    assert.ok(html.includes(briefT('de', 'email.shortened')));
    assert.ok(html.includes(briefT('de', 'email.readFullBrief')));
  });
});

describe('localized subjects', () => {
  it('keeps English byte-identical and translates the rest', () => {
    assert.equal(subjectForBrief({ briefLead: 'x', synthesisLevel: 1, shortDate: 'Nov 17' }), 'WorldMonitor Intelligence Brief — Nov 17');
    assert.equal(subjectForBrief({ briefLead: null, synthesisLevel: 3, shortDate: 'Nov 17' }), 'WorldMonitor Digest — Nov 17');
    const fr = subjectForBrief({ briefLead: 'x', synthesisLevel: 1, shortDate: '17 nov.', lang: 'fr' });
    assert.ok(fr.startsWith('WorldMonitor') && fr.endsWith('17 nov.') && fr !== 'WorldMonitor Intelligence Brief — 17 nov.');
  });
});

describe('Teams digest labels', () => {
  const texts = (payload) => JSON.stringify(payload);
  it('defaults to English and accepts localized labels', () => {
    const en = texts(buildTeamsDigestPayload({ title: 't', summary: 's', stories, briefUrl: 'https://worldmonitor.app/b' }));
    for (const label of ['Open your WorldMonitor Brief', 'Open dashboard', 'Executive summary', '2 stories']) assert.ok(en.includes(label), label);
    const fr = texts(buildTeamsDigestPayload({
      title: 't', summary: 's', stories, briefUrl: 'https://worldmonitor.app/b',
      labels: {
        openBrief: briefT('fr', 'teams.openBrief'),
        openDashboard: briefT('fr', 'teams.openDashboard'),
        execSummary: briefT('fr', 'teams.execSummary'),
        stories: (n) => briefPlural('fr', 'teams.stories', n),
        more: (n) => briefT('fr', 'teams.more', { n }),
      },
    }));
    assert.ok(fr.includes(briefT('fr', 'teams.execSummary')));
    assert.ok(fr.includes(briefPlural('fr', 'teams.stories', 2)));
    assert.ok(!fr.includes('Executive summary'));
  });
});

describe('digest webhook payload', () => {
  it('reports lang "en" and carries the canonical stories', () => {
    const payload = buildDigestWebhookPayload(stories, 'English lead');
    assert.deepEqual(Object.keys(payload), ['version', 'eventType', 'lang', 'stories', 'summary', 'storyCount']);
    assert.equal(payload.lang, 'en');
    assert.equal(payload.summary, 'English lead');
    assert.equal(payload.storyCount, 2);
    assert.equal(buildDigestWebhookPayload([], undefined).summary, null);
  });
});
