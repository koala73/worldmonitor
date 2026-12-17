import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, describe, it } from 'node:test';

import {
  describeHeadDrift,
  experimentPaths,
  findHeadDrift,
  frontMatterHead,
  headDigest,
  pageFamily,
  readPins,
  renderHeads,
  servedHead,
  unrenderedScopes,
} from '../scripts/seo-frozen-heads.mjs';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const VALID_STATUSES = new Set(['active', 'completed', 'aborted']);
const VALID_VERDICTS = new Set(['pass', 'fail', 'inconclusive', 'void']);

function assertValidIsoDate(value, label) {
  assert.match(value, DATE_PATTERN, `${label} must be YYYY-MM-DD`);
  const parsed = Date.parse(`${value}T00:00:00Z`);
  assert.ok(Number.isFinite(parsed), `${label} must be a parseable date`);
  assert.equal(new Date(parsed).toISOString().slice(0, 10), value, `${label} must be a valid calendar date`);
  return parsed;
}

const registry = JSON.parse(
  readFileSync(
    new URL('../docs/research/seo-ai-visibility/experiments.json', import.meta.url),
    'utf8',
  ),
);

/** Active experiments whose freeze covers a family that `exp` changes named pages in. */
function overlappingExperiments(exp, experiments) {
  const families = new Set(exp.pages.map(pageFamily));
  return experiments.filter((other) => (
    other.id !== exp.id && other.status === 'active'
    && (families.has(other.family) || families.has(other.controlFamily))
    && other.shippedAt <= exp.freezeUntil && exp.shippedAt <= other.freezeUntil
  ));
}

describe('SEO experiment register and freeze guardrails', () => {
  it('validates schema, required fields, and minimum freeze window', () => {
    assert.equal(registry.schemaVersion, 1);
    assertValidIsoDate(registry.updatedAt, 'updatedAt');
    assert.ok(Array.isArray(registry.experiments) && registry.experiments.length >= 1);
    assert.ok(registry.rules.minFreezeDays >= 14, 'minimum freeze window must be at least 14 days');

    const ids = new Set();
    for (const exp of registry.experiments) {
      assert.ok(typeof exp.id === 'string' && exp.id.length > 0, 'experiment id required');
      assert.ok(!ids.has(exp.id), `duplicate experiment id: ${exp.id}`);
      ids.add(exp.id);
      assert.ok(typeof exp.family === 'string' && exp.family.length > 0, `${exp.id}: family required`);
      assert.ok(VALID_STATUSES.has(exp.status), `${exp.id}: invalid status ${exp.status}`);
      const shippedMs = assertValidIsoDate(exp.shippedAt, `${exp.id}: shippedAt`);
      const freezeMs = assertValidIsoDate(exp.freezeUntil, `${exp.id}: freezeUntil`);
      const freezeDays = (freezeMs - shippedMs) / 86_400_000;
      assert.ok(
        freezeDays >= registry.rules.minFreezeDays,
        `${exp.id}: freeze window (${freezeDays}d) is shorter than ${registry.rules.minFreezeDays}d minimum`,
      );
      assert.ok(typeof exp.hypothesis === 'string' && exp.hypothesis.trim().length >= 20, `${exp.id}: hypothesis required`);
      assert.ok(typeof exp.controlFamily === 'string' && exp.controlFamily !== exp.family, `${exp.id}: distinct controlFamily required`);
      assert.ok(typeof exp.primaryMetric === 'string' && exp.primaryMetric.length > 0, `${exp.id}: primaryMetric required`);
      assert.ok(typeof exp.passCriteria === 'string' && exp.passCriteria.trim().length >= 10, `${exp.id}: passCriteria required`);
    }
  });

  it('records a readout on every completed experiment and on no active one', () => {
    for (const exp of registry.experiments) {
      if (exp.status === 'active') {
        assert.equal(exp.readout, undefined, `${exp.id}: set status to completed when you record its readout`);
        continue;
      }
      if (exp.status !== 'completed') continue;
      const { readout } = exp;
      assert.ok(readout, `${exp.id}: a completed experiment needs a readout`);
      assertValidIsoDate(readout.recordedAt, `${exp.id}: readout.recordedAt`);
      assert.ok(readout.recordedAt > exp.freezeUntil, `${exp.id}: readout recorded before the freeze ended`);
      assert.ok(Array.isArray(readout.results) && readout.results.length > 0, `${exp.id}: readout.results required`);
      for (const result of readout.results) {
        assert.ok(VALID_VERDICTS.has(result.verdict), `${exp.id}: invalid verdict ${result.verdict}`);
        for (const field of ['prediction', 'measured']) {
          assert.ok(typeof result[field] === 'string' && result[field].trim().length >= 10, `${exp.id}: result ${field} required`);
        }
      }
      for (const field of ['source', 'conclusion']) {
        assert.ok(typeof readout[field] === 'string' && readout[field].trim().length >= 20, `${exp.id}: readout.${field} required`);
      }
    }
  });

  it('prevents overlapping active experiments on the same page family or named page', () => {
    const activeByScope = new Map();
    for (const exp of registry.experiments) {
      if (exp.status !== 'active') continue;
      for (const scope of exp.pages ?? [exp.family]) {
        const list = activeByScope.get(scope) ?? [];
        for (const other of list) {
          const overlaps = !(exp.freezeUntil < other.shippedAt || other.freezeUntil < exp.shippedAt);
          assert.ok(
            !overlaps,
            `overlapping active experiments on "${scope}": ${other.id} (${other.shippedAt}..${other.freezeUntil}) and ${exp.id} (${exp.shippedAt}..${exp.freezeUntil})`,
          );
        }
        list.push(exp);
        activeByScope.set(scope, list);
      }
    }
  });

  it('declares every overlap that an experiment on named pages has with a page family', () => {
    for (const exp of registry.experiments) {
      if (exp.pages === undefined) continue;
      assert.ok(Array.isArray(exp.pages) && exp.pages.length > 0, `${exp.id}: pages must be a non-empty list`);
      const overlapping = overlappingExperiments(exp, registry.experiments);
      assert.deepEqual([...(exp.overlapsWith ?? [])].sort(), overlapping.map((other) => other.id).sort(), `${exp.id}: overlapsWith`);
      for (const other of overlapping) {
        assert.ok(other.readoutNotes?.includes(exp.id), `${other.id}: readoutNotes must say how to read it beside ${exp.id}`);
      }
    }
  });

  it('counts a changed control page as an overlap, and an unrelated family as none', () => {
    const freeze = { status: 'active', shippedAt: '2026-12-12', freezeUntil: '2027-01-11' };
    const others = [
      { ...freeze, id: 'same-family', family: 'tools', controlFamily: 'crises' },
      { ...freeze, id: 'same-control', family: 'crises', controlFamily: 'tools' },
      { ...freeze, id: 'unrelated', family: 'blog', controlFamily: 'crises' },
      { ...freeze, id: 'ended', family: 'tools', controlFamily: 'crises', freezeUntil: '2026-12-14' },
    ];
    const exp = { ...freeze, id: 'mixed', pages: ['/tools/internet-outages/'], controlFamily: 'chokepoints', shippedAt: '2026-12-15' };
    assert.deepEqual(overlappingExperiments(exp, others).map((other) => other.id), ['same-family', 'same-control']);
  });
});

describe('frozen titles and descriptions (#12620)', () => {
  const pins = readPins();
  let heads;
  before(async () => {
    heads = await renderHeads();
  });

  it('holds every title and description an active experiment freezes', () => {
    const today = new Date().toISOString().slice(0, 10);
    const drift = findHeadDrift({ register: registry, pins, heads, today });
    assert.equal(drift.length, 0, `\n${describeHeadDrift(drift, { register: registry, today })}\n`);
  });

  it('keeps each recorded change dated, referenced and explained', () => {
    for (const exp of registry.experiments) {
      const pinned = pins.experiments[exp.id]?.heads ?? {};
      for (const path of exp.pages ?? []) assert.ok(pinned[path], `${exp.id}: ${path} has no recorded head`);
      for (const change of exp.headChanges ?? []) {
        assertValidIsoDate(change.date, `${exp.id}: headChanges date`);
        assert.ok(exp.shippedAt <= change.date && change.date <= exp.freezeUntil, `${exp.id}: headChanges date is outside the freeze`);
        assert.match(change.ref, /^#\d+$/, `${exp.id}: headChanges ref must be a pull request or issue`);
        assert.ok(change.note?.trim().length >= 40 && !/^</.test(change.note), `${exp.id}: headChanges note must explain the change and the readout`);
        const paths = Object.keys(change.heads ?? {});
        assert.ok(paths.length > 0, `${exp.id}: headChanges heads required`);
        for (const path of paths) assert.ok(pinned[path], `${exp.id}: ${path} is not a page this experiment froze`);
      }
    }
  });

  it('holds every wording a country description can take, whatever its standing this week', () => {
    const monaco = heads.get('/countries/monaco/').map((row) => row.description);
    for (const wording of [/ranked #|: #/, /a low-confidence/, /an unpublished/]) {
      assert.ok(monaco.some((description) => wording.test(description)), `no Monaco description matches ${wording}`);
    }
  });

  it('reads glossary heads as the page prints them, without the weekly counts', () => {
    const [cri] = heads.get('/blog/glossary/country-resilience-index/');
    assert.equal(cri.title, 'CRI Definition | World Monitor');
    assert.match(cri.description, /ranking # of # countries\.$/);
    const [risk] = heads.get('/blog/glossary/strategic-risk/');
    assert.equal(risk.title, 'Strategic Risk Definition | World Monitor');
    assert.ok(risk.description.length <= 160 && risk.description.endsWith('...'), risk.description);
  });

  it('reads a folded description whole', () => {
    const post = (description) => `---\ntitle: "A title"\ndescription: ${description}\n---\nBody\n`;
    const head = { title: 'A title', description: 'First half, second half.' };
    assert.deepEqual(frontMatterHead(post('"First half, second half."'), '/blog/posts/a/'), head);
    assert.deepEqual(frontMatterHead(post('>-\n  First half,\n  second half.'), '/blog/posts/a/'), head);
  });

  it('samples the one-outage, many-outage and no-outage wordings', () => {
    const titles = heads.get('/tools/internet-outages/').map((row) => row.title);
    for (const wording of [/1 Ongoing \(1 Country\)/, /2 Ongoing \(2 Countries\)/, /None Ongoing/]) {
      assert.ok(titles.some((title) => wording.test(title)), `no outages title matches ${wording}`);
    }
  });

  it('fails when a built page would not take its request-time head', () => {
    const html = '<title>Built</title><meta name="description" content="Built.">';
    const live = { title: 'Live & now', description: 'Live.' };
    const rewrite = () => '<title>Live &amp; now</title><meta name="description" content="Live.">';
    assert.deepEqual(servedHead(html, live, rewrite, '/tools/x/'), live);
    assert.throws(() => servedHead(html, live, () => html, '/tools/x/'), /\/tools\/x\/: the built page would not take/);
    assert.throws(() => servedHead(html, live, () => null, '/tools/x/'), /would not take/);
  });

  it('refuses to record an experiment with a page or family it cannot render', () => {
    assert.deepEqual(unrenderedScopes({ family: 'tools', controlFamily: 'chokepoints' }, heads), []);
    assert.deepEqual(unrenderedScopes({ family: 'tools', controlFamily: 'homepage' }, heads), ['homepage']);
    assert.deepEqual(unrenderedScopes({ family: 'homepage', controlFamily: 'tools' }, heads), ['homepage']);
    assert.deepEqual(
      unrenderedScopes({ family: 'mixed', pages: ['/crises/', '/pro'], controlFamily: 'tools' }, heads),
      ['/pro'],
    );
  });

  describe('replays', () => {
    const experiment = (id, family) => ({ id, family, controlFamily: 'chokepoints', status: 'active', shippedAt: '2026-12-12', freezeUntil: '2027-01-11' });
    const register = { experiments: [experiment('tools', 'tools'), experiment('blog', 'blog'), experiment('crises', 'crises')] };
    const today = '2026-12-15';

    function drift(path, edit, options = {}) {
      const pinned = Object.fromEntries(register.experiments.map((exp) => [exp.id, {
        heads: Object.fromEntries(experimentPaths(exp, heads).map((page) => [page, headDigest(heads.get(page))])),
      }]));
      const edited = new Map(heads);
      const rows = edit(structuredClone(heads.get(path) ?? []));
      if (rows) edited.set(path, rows);
      else edited.delete(path);
      return findHeadDrift({ register, pins: { experiments: pinned }, heads: edited, today, ...options });
    }
    const found = (rows) => rows.map((row) => `${row.experiment} ${row.path}`);

    it('catches each head #12576 and #12626 changed inside a freeze', () => {
      const retitle = (index, title) => (rows) => {
        assert.notEqual(rows[index].title, title);
        rows[index].title = title;
        return rows;
      };
      assert.deepEqual(found(drift('/tools/fear-and-greed-index/', retitle(1, 'Fear & Greed Index: 56.8 (Neutral) | World Monitor'))), ['tools /tools/fear-and-greed-index/']);
      assert.deepEqual(found(drift('/tools/internet-outages/', retitle(3, 'Internet Outages Worldwide: 0 Ongoing | World Monitor'))), ['tools /tools/internet-outages/']);
      assert.deepEqual(found(drift('/blog/glossary/pentagon-pizza-index/', (rows) => rows.slice(0, 1))), ['blog /blog/glossary/pentagon-pizza-index/']);
      assert.deepEqual(found(drift('/monitor-the-situation/', retitle(0, 'Monitor the Situation: World Monitor Live Conflict Board'))), ['crises /monitor-the-situation/']);
    });

    it('catches a changed description, a control page and a removed page', () => {
      const reword = (rows) => rows.map((row) => ({ ...row, description: `${row.description} More.` }));
      assert.deepEqual(found(drift('/crises/', reword)), ['crises /crises/']);
      assert.deepEqual(found(drift('/chokepoints/', reword)), ['tools /chokepoints/', 'blog /chokepoints/', 'crises /chokepoints/']);
      assert.deepEqual(found(drift('/tools/national-debt-clock/', () => null)), ['tools /tools/national-debt-clock/']);
    });

    it('leaves other families, new pages and ended freezes alone', () => {
      const retitle = (rows) => [...rows, { title: 'New', description: 'New' }];
      assert.deepEqual(drift('/compare/', retitle), []);
      assert.deepEqual(drift('/tools/a-new-tool/', retitle), []);
      assert.deepEqual(found(drift('/crises/', retitle, { today: '2027-01-11' })), ['crises /crises/']);
      assert.deepEqual(drift('/crises/', retitle, { today: '2027-01-12' }), []);
    });

    it('accepts a change the register records, and nothing after it', () => {
      const retitled = [{ title: 'Second', description: 'Second' }];
      const [row] = drift('/crises/', () => retitled);
      const recorded = {
        experiments: register.experiments.map((exp) => (exp.id === 'crises'
          ? { ...exp, headChanges: [{ date: today, ref: '#1', note: '', heads: { '/crises/': row.digest } }] }
          : exp)),
      };
      assert.deepEqual(drift('/crises/', () => retitled, { register: recorded }), []);
      assert.deepEqual(found(drift('/crises/', () => [{ title: 'Third', description: 'Third' }], { register: recorded })), ['crises /crises/']);
    });

    it('requires recorded heads before a freeze can pass, and says how to clear a failure', () => {
      const unpinned = findHeadDrift({ register, pins: { experiments: {} }, heads, today });
      assert.equal(unpinned.length, 3);
      assert.match(describeHeadDrift(unpinned, { register, today }), /--capture tools/);

      const message = describeHeadDrift(drift('/crises/', () => [{ title: 'Second', description: 'Second' }]), { register, today });
      assert.match(message, /crises freezes these titles and descriptions until 2027-01-11/);
      assert.match(message, /"title":"Second"/);
      assert.match(message, /"headChanges".*experiments\.json/);
      assert.match(message, /"\/crises\/": "[0-9a-f]{12}"/);
    });
  });
});
