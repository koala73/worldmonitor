import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { SITE_VARIANTS } from '../src/config/variant.ts';
import { getAnalystLockedPreview } from '../src/components/analyst-locked-preview.ts';
import { buildActionEvents } from '../server/worldmonitor/intelligence/v1/chat-analyst-actions.ts';
import { ALL_TOPIC_IDS, SOURCE_LABELS } from '../server/worldmonitor/intelligence/v1/chat-analyst-context.ts';
import { VARIANT_FEEDS } from '../server/worldmonitor/news/v1/_feeds.ts';
import { getAnalystActionExecutionTier } from '../shared/agent-bus-actions.ts';

const REPLY_FORMATS = [
  ['SITUATION', 'ANALYSIS', 'WATCH'],
  ['SIGNAL', 'THESIS', 'RISK'],
];
const REAL_SOURCE_LABELS = new Set(SOURCE_LABELS.map(([, label]) => label));

const emittedLabels = (question: string): string[] =>
  buildActionEvents(question).map((action) => action.label ?? '');

/** A sample is a command when the server acts on its question, whatever the preview claims. */
function samplesByKind(variant: string) {
  const samples = getAnalystLockedPreview(variant).samples;
  return {
    commands: samples.filter((s) => emittedLabels(s.question).length > 0),
    analyses: samples.filter((s) => emittedLabels(s.question).length === 0),
  };
}

describe('analyst-locked-preview', () => {
  it('provides a complete preview with 3 distinct samples for every variant', () => {
    for (const variant of SITE_VARIANTS) {
      const preview = getAnalystLockedPreview(variant);
      assert.ok(preview.headline.trim().length > 0, `${variant}: headline must be non-empty`);
      assert.ok(preview.summary.trim().length > 0, `${variant}: summary must be non-empty`);
      assert.equal(preview.capabilities.length, 3, `${variant}: expected 3 concise capability bullets`);
      assert.equal(preview.samples.length, 3, `${variant}: expected 3 sample briefs`);

      const ids = new Set(preview.samples.map((s) => s.id));
      assert.equal(ids.size, 3, `${variant}: sample ids must be unique`);

      for (const sample of preview.samples) {
        assert.ok(sample.tabLabel.trim().length > 0, `${variant}/${sample.id}: tabLabel required`);
        assert.ok(sample.question.trim().length > 0, `${variant}/${sample.id}: question required`);
        assert.ok(sample.sections.length >= 1, `${variant}/${sample.id}: at least 1 section`);
      }
    }
  });

  it('shows the dashboard actions the server emits for each sample question, and no others', () => {
    for (const variant of SITE_VARIANTS) {
      for (const sample of getAnalystLockedPreview(variant).samples) {
        assert.deepEqual(
          [...sample.actions],
          emittedLabels(sample.question),
          `${variant}/${sample.id}: "${sample.question}"`,
        );
      }
    }
  });

  it('shows one dashboard command per variant, with no report headers and no source chips', () => {
    for (const variant of SITE_VARIANTS) {
      const { commands } = samplesByKind(variant);
      assert.equal(commands.length, 1, `${variant}: expected one command sample`);
      const [command] = commands;
      assert.deepEqual(command!.sections.map((s) => s.heading), [undefined], `${variant}/${command!.id}`);
      assert.deepEqual([...command!.sources], [], `${variant}/${command!.id}`);
    }
  });

  it('tells the visitor how each command applies, matching the tier of the actions it emits', () => {
    for (const variant of SITE_VARIANTS) {
      const { commands, analyses } = samplesByKind(variant);
      for (const sample of analyses) assert.equal(sample.note, undefined, `${variant}/${sample.id}`);
      for (const sample of commands) {
        const tiers = new Set(buildActionEvents(sample.question).map(getAnalystActionExecutionTier));
        assert.ok(tiers.has('auto_undo'), `${variant}/${sample.id}: expected a change that applies at once`);
        assert.equal(
          /wait for one click/.test(sample.note ?? ''),
          tiers.has('confirm'),
          `${variant}/${sample.id}: note "${sample.note}" against tiers ${[...tiers].join(', ')}`,
        );
        assert.match(sample.note ?? '', /apply at once and can be undone/, `${variant}/${sample.id}`);
      }
    }
  });

  it('lays out each analysis sample in a format the analyst prompt asks for', () => {
    for (const variant of SITE_VARIANTS) {
      const { analyses } = samplesByKind(variant);
      assert.equal(analyses.length, 2, `${variant}: expected two analysis samples`);
      for (const sample of analyses) {
        const headings = sample.sections.map((s) => s.heading);
        assert.ok(
          REPLY_FORMATS.some((format) => format.join() === headings.join()),
          `${variant}/${sample.id}: headings ${headings.join(' / ')}`,
        );
      }
    }
  });

  it('labels analysis samples only with source chips the server can send', () => {
    for (const variant of SITE_VARIANTS) {
      for (const sample of samplesByKind(variant).analyses) {
        assert.ok(sample.sources.length >= 2, `${variant}/${sample.id}: at least 2 sources`);
        for (const source of sample.sources) {
          assert.ok(REAL_SOURCE_LABELS.has(source), `${variant}/${sample.id}: "${source}" is not a real source label`);
        }
      }
    }
  });

  it('does not promise source citations, which the analyst prompt forbids', () => {
    for (const variant of SITE_VARIANTS) {
      const preview = getAnalystLockedPreview(variant);
      const copy = [preview.headline, preview.summary, ...preview.capabilities].join(' ');
      assert.doesNotMatch(copy, /citation|\bcite[sd]?\b/i, variant);
    }
  });

  // The analyst reads one context for every variant: the full news digest, the
  // materialized headline topics and the sources in SOURCE_LABELS.
  it('names only feeds the analyst reads', () => {
    const digestCategories = new Set(Object.keys(VARIANT_FEEDS.full ?? {}));
    const headlineTopics = new Set<string>(ALL_TOPIC_IDS);
    for (const variant of SITE_VARIANTS) {
      const preview = getAnalystLockedPreview(variant);
      assert.ok(preview.feeds.length >= 2, `${variant}: expected at least two feeds`);
      for (const feed of preview.feeds) {
        const where = `${variant}: "${feed.phrase}"`;
        assert.ok(REAL_SOURCE_LABELS.has(feed.label), `${where} rests on unknown source label ${feed.label}`);
        for (const category of feed.digestCategories ?? []) {
          assert.ok(digestCategories.has(category), `${where} rests on digest category ${category}, which the full digest lacks`);
        }
        if (feed.headlineTopic) {
          assert.ok(headlineTopics.has(feed.headlineTopic), `${where} rests on unknown headline topic ${feed.headlineTopic}`);
        }
        assert.ok(preview.summary.includes(feed.phrase), `${where} is missing from the summary`);
      }
      assert.equal(preview.capabilities[0], 'Answers show which live dashboard feeds they used', variant);
    }
  });

  // The summary is two lines of the floating window. A third line pushes the preview past the cap.
  it('keeps every summary to two lines of the floating window', () => {
    const TWO_LINES = 124;
    for (const variant of SITE_VARIANTS) {
      const { summary } = getAnalystLockedPreview(variant);
      assert.ok(summary.length <= TWO_LINES, `${variant}: summary is ${summary.length} characters`);
    }
  });

  // The floating window is 394px wide inside and capped at 560px tall. A
  // capability line longer than this wraps and pushes the preview past the cap.
  it('keeps every capability on one line of the floating window', () => {
    const ONE_LINE = 67;
    for (const variant of SITE_VARIANTS) {
      for (const capability of getAnalystLockedPreview(variant).capabilities) {
        assert.ok(capability.length <= ONE_LINE, `${variant}: "${capability}" is ${capability.length} characters`);
      }
    }
  });

  it('falls back to the full variant preview for unknown variants', () => {
    assert.deepEqual(getAnalystLockedPreview('unknown-variant'), getAnalystLockedPreview('full'));
  });

  it('falls back to the full variant preview for names every object inherits', () => {
    for (const inherited of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      assert.strictEqual(getAnalystLockedPreview(inherited), getAnalystLockedPreview('full'), inherited);
    }
  });
});
