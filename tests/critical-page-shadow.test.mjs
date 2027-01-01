import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';

import { deliveredCount, deliveredText, groupRows, parseLabels, sampleToLabel, scoreTrial } from '../scripts/report-critical-page-shadow.mjs';

const { LOG_KEY, MODELS, QUESTIONS, QUESTION_SET, createPageShadow, pageDecision, pagesToday } = createRequire(import.meta.url)('../scripts/lib/critical-page-shadow.cjs');

const PAGE = { grave: 0.9, happened: 0.9, followup: 0.1, total: 0.1 };
const QUIET = { grave: 0.1, happened: 0.1, followup: 0.1, total: 0.1 };
const NOW = Date.parse('2027-01-02T12:00:00Z');
const ENV = { NEWS_PAGE_SHADOW_UNTIL: '2027-01-14T00:00:00Z', OPENROUTER_API_KEY: 'test-key' };
const reply = (p) => Response.json({ answers: Object.fromEntries(Object.entries(p).map(([name, noul]) => [name, { noul }])) });

function harness({ env = ENV, answer = () => reply(QUIET), total = (n) => n, random = () => 0.9 } = {}) {
  const calls = [];
  const writes = [];
  const warnings = [];
  const clock = { now: NOW };
  let asked = 0;
  const shadow = createPageShadow({
    env, random, now: () => clock.now, log() {}, warn: (line) => warnings.push(line),
    fetchFn: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push({ url, init, body });
      return answer(body);
    },
    evalCommand: async (_script, keys, args) => {
      // The day's first call only reads the total Redis holds.
      if (args.slice(3, 6).some((n) => n !== '0')) {
        writes.push({ keys, asked: Number(args[3]), failed: Number(args[4]), skipped: Number(args[5]), rows: args.slice(6).map((row) => JSON.parse(row)) });
      }
      asked += Number(args[3]);
      return total(asked);
    },
  });
  return { shadow, calls, writes, warnings, clock };
}
const entry = (title, llm = 'high', guarded = false) => ({ title, source: 'AP News', llm, guarded });

describe('the page decision', () => {
  it('needs a grave event that happened, is new, and is more than a total, from both models', () => {
    assert.equal(pageDecision({ jev: PAGE, gemini: PAGE }), true);
    for (const change of [{ grave: 0.49 }, { happened: 0.49 }, { followup: 0.5 }, { total: 0.5 }]) {
      assert.equal(pageDecision({ jev: PAGE, gemini: { ...PAGE, ...change } }), false, JSON.stringify(change));
      assert.equal(pageDecision({ jev: { ...PAGE, ...change }, gemini: PAGE }), false, JSON.stringify(change));
    }
  });

  it('is no decision when a required model gave no answer, and false when Jev already said no', () => {
    assert.equal(pageDecision({ jev: PAGE, gemini: { error: 'timeout' } }), null);
    assert.equal(pageDecision({ jev: PAGE, gemini: null }), null);
    assert.equal(pageDecision({ jev: { error: 'http_500' }, gemini: null }), null);
    assert.equal(pageDecision({ jev: QUIET, gemini: null }), false);
    assert.equal(pageDecision({ jev: QUIET, gemini: { error: 'timeout' } }), false);
  });

  it("reads today's decision as the label after the hand-written rules", () => {
    assert.equal(pagesToday({ llm: 'critical', guarded: false }), true);
    assert.equal(pagesToday({ llm: 'critical', guarded: true }), false);
    assert.equal(pagesToday({ llm: 'high', guarded: false }), false);
  });

  it('keeps the questions frozen for the trial', () => {
    const hash = createHash('sha256').update(JSON.stringify([MODELS, QUESTIONS])).digest('hex').slice(0, 16);
    assert.deepEqual([QUESTION_SET, hash], ['page-v1', 'd446793bd5f7b952'], 'a changed question needs a new QUESTION_SET, a new log key and a new practice run');
  });
});

describe('the practice set behind the trial', () => {
  const rows = JSON.parse(readFileSync(new URL('./fixtures/critical-page-practice.json', import.meta.url), 'utf8'));
  const tally = (kind, decide) => {
    const clear = rows.filter((row) => (row.set === 'past-fix') === (kind === 'past-fix') && row.labels[0] === row.labels[1] && !row.labels[0].includes('?'));
    const pages = clear.filter((row) => row.labels[0] === 'P');
    const others = clear.filter((row) => row.labels[0] === 'N');
    return { missed: pages.filter((row) => !decide(row)).length, pages: pages.length, wrong: others.filter(decide).length, others: others.length };
  };

  it('misses fewer live events than today without sending more wrong pages', () => {
    assert.deepEqual(tally('live', pagesToday), { missed: 13, pages: 103, wrong: 2, others: 150 });
    assert.deepEqual(tally('live', pageDecision), { missed: 4, pages: 103, wrong: 2, others: 150 });
  });

  it('sends fewer wrong pages and misses fewer events on the past fixes without their rules', () => {
    assert.deepEqual(tally('past-fix', pagesToday), { missed: 16, pages: 128, wrong: 7, others: 161 });
    assert.deepEqual(tally('past-fix', pageDecision), { missed: 4, pages: 128, wrong: 2, others: 161 });
  });
});

describe('the shadow observer', () => {
  it('asks Jev first and calls Gemini only when Jev votes to page', async () => {
    const both = harness({ answer: () => reply(PAGE) });
    assert.equal(both.shadow.observe('full', [entry('Missile hits  tanker in Hormuz')]), undefined);
    await both.shadow.idle();
    assert.deepEqual(both.calls.map((call) => call.body.model), [MODELS.jev, MODELS.gemini]);
    assert.deepEqual(both.calls[0].body.state, { headline: 'Missile hits tanker in Hormuz' });
    assert.deepEqual(both.calls[0].body.questions, QUESTIONS);
    assert.equal(both.calls[0].init.redirect, 'error');
    assert.equal(both.writes[0].keys[0], LOG_KEY);
    assert.deepEqual(both.writes[0].rows, [{ at: NOW, variant: 'full', title: 'Missile hits tanker in Hormuz', source: 'AP News', llm: 'high', guarded: false, jev: PAGE, gemini: PAGE, q: 'page-v1' }]);

    const quiet = harness({ random: () => 0, answer: () => reply(QUIET) });
    quiet.shadow.observe('full', [entry('Local festival opens')]);
    await quiet.shadow.idle();
    assert.deepEqual(quiet.calls.map((call) => call.body.model), [MODELS.jev]);
    assert.deepEqual(quiet.writes[0].rows, [{ at: NOW, variant: 'full', title: 'Local festival opens', source: 'AP News', llm: 'high', guarded: false, jev: QUIET, gemini: null, q: 'page-v1' }]);

    const gemFail = harness({
      answer: (body) => (body.model === MODELS.jev ? reply(PAGE) : new Response('no', { status: 402 })),
    });
    gemFail.shadow.observe('full', [entry('Missile hits tanker')]);
    await gemFail.shadow.idle();
    assert.deepEqual(gemFail.calls.map((call) => call.body.model), [MODELS.jev, MODELS.gemini]);
    assert.equal(gemFail.writes[0].failed, 1);
    assert.equal(pageDecision(gemFail.writes[0].rows[0]), null);
    assert.match(gemFail.warnings.at(-1), /http_402.*pausing 360 min/);
  });

  it('asks nothing without a future end time and a key, and says why', async () => {
    for (const env of [{}, { ...ENV, OPENROUTER_API_KEY: '' }, { ...ENV, NEWS_PAGE_SHADOW_UNTIL: 'soon' }, { ...ENV, NEWS_PAGE_SHADOW_UNTIL: '2027-01-01T00:00:00Z' }]) {
      const { shadow, calls, warnings } = harness({ env });
      shadow.observe('full', [entry('Missile hits tanker')]);
      await shadow.idle();
      assert.equal(calls.length, 0);
      assert.equal(warnings.length, env.NEWS_PAGE_SHADOW_UNTIL ? 1 : 0);
    }
  });

  it('stops when the end time passes', async () => {
    const { shadow, calls, clock } = harness();
    clock.now = Date.parse(ENV.NEWS_PAGE_SHADOW_UNTIL);
    shadow.observe('full', [entry('Missile hits tanker')]);
    await shadow.idle();
    assert.equal(calls.length, 0);
  });

  it('asks a headline once, and skips other scripts', async () => {
    const { shadow, calls } = harness();
    shadow.observe('full', [entry('Missile hits tanker'), entry('ضربة صاروخية')]);
    shadow.observe('energy', [entry('Missile hits tanker')]);
    await shadow.idle();
    assert.equal(calls.length, 1);
  });

  it('counts every headline but keeps a quiet one only when sampled', async () => {
    const quiet = harness();
    quiet.shadow.observe('full', [entry('Shares rise'), entry('Label says critical', 'critical'), entry('A rule lowered it', 'critical', true)]);
    await quiet.shadow.idle();
    assert.equal(quiet.writes[0].asked, 3);
    assert.deepEqual(quiet.writes[0].rows.map((row) => row.title), ['Label says critical', 'A rule lowered it']);
    const sampled = harness({ random: () => 0.005 });
    sampled.shadow.observe('full', [entry('Shares rise')]);
    await sampled.shadow.idle();
    assert.equal(sampled.writes[0].rows.length, 1);
  });

  it('never asks past the daily limit, after a restart or in a part batch', async () => {
    const full = harness({ total: () => 40_000 });
    full.shadow.observe('full', [entry('One')]);
    await full.shadow.idle();
    assert.equal(full.calls.length, 0);
    assert.equal(full.writes[0].skipped, 1);

    const almost = harness({ total: (asked) => 39_998 + asked });
    almost.shadow.observe('full', Array.from({ length: 5 }, (_, i) => entry(`Story ${i}`)));
    await almost.shadow.idle();
    assert.equal(almost.calls.length, 2);
    assert.deepEqual(almost.writes.map((write) => [write.asked, write.skipped]), [[2, 0], [0, 3]]);
  });

  it('asks nothing while Redis cannot give the total, and counts those headlines later', async () => {
    let up = false;
    const { shadow, calls, writes } = harness({ total: (asked) => (up ? asked : null) });
    shadow.observe('full', [entry('One'), entry('Two')]);
    await shadow.idle();
    assert.equal(calls.length, 0);
    up = true;
    shadow.observe('full', [entry('Three')]);
    await shadow.idle();
    assert.equal(calls.length, 1);
    assert.equal(writes.reduce((sum, write) => sum + write.skipped, 0), 2);
  });

  it('asks again the next day', async () => {
    let total = 40_000;
    const { shadow, calls, clock } = harness({ total: () => total });
    shadow.observe('full', [entry('One')]);
    await shadow.idle();
    clock.now += 86_400_000;
    total = 0;
    shadow.observe('full', [entry('Two')]);
    await shadow.idle();
    assert.equal(calls.length, 1);
  });

  it('pauses in an outage, at once when the key is refused, and counts what it skips', async () => {
    for (const [status, rows, resumesAfterMin] of [[500, 10, 10], [402, 1, 360]]) {
      const { shadow, calls, writes, warnings, clock } = harness({ answer: () => new Response('no', { status }) });
      shadow.observe('full', Array.from({ length: rows }, (_, i) => entry(`Outage ${i}`)));
      await shadow.idle();
      assert.equal(writes[0].failed, rows);
      assert.match(warnings.at(-1), new RegExp(`http_${status}.*pausing ${resumesAfterMin} min`));
      const before = calls.length;
      clock.now += (resumesAfterMin - 1) * 60_000;
      shadow.observe('full', [entry('Two'), entry('Three')]);
      await shadow.idle();
      assert.equal(calls.length, before);
      assert.deepEqual([writes[1].asked, writes[1].skipped], [0, 2]);
      clock.now += 60_000;
      shadow.observe('full', [entry('Four')]);
      await shadow.idle();
      assert.ok(calls.length > before);
    }
  });

  it('pauses on a run of failures inside a batch, and not on one refused headline', async () => {
    const mixed = harness({ answer: (body) => (body.state.headline === 'Good' ? reply(PAGE) : new Response('no', { status: 503 })) });
    mixed.shadow.observe('full', [entry('Good'), ...Array.from({ length: 49 }, (_, i) => entry(`Outage ${i}`))]);
    await mixed.shadow.idle();
    assert.match(mixed.warnings.at(-1), /pausing 10 min/);
    // OpenRouter answers 403 for one input its moderation flags.
    const flagged = harness({ answer: () => new Response('no', { status: 403 }) });
    flagged.shadow.observe('full', [entry('One')]);
    await flagged.shadow.idle();
    assert.deepEqual(flagged.warnings, []);
  });

  it('retries one failed call and does not pause for one lost headline', async () => {
    let first = true;
    const flaky = harness({ answer: () => { if (!first) return reply(PAGE); first = false; return new Response('no', { status: 503 }); } });
    flaky.shadow.observe('full', [entry('One')]);
    await flaky.shadow.idle();
    assert.equal(flaky.writes[0].failed, 0);
    const lost = harness({ answer: (body) => (body.state.headline === 'One' ? new Response('no', { status: 503 }) : reply(PAGE)) });
    lost.shadow.observe('full', [entry('One')]);
    await lost.shadow.idle();
    lost.shadow.observe('full', [entry('Two')]);
    await lost.shadow.idle();
    assert.deepEqual(lost.writes.map((write) => write.failed), [1, 0]);
  });

  it('counts a batch whose write was not confirmed as lost, once Redis answers again', async () => {
    let up = true;
    const { shadow, writes } = harness({ total: (asked) => (up || asked === 0 ? asked : null) });
    up = false;
    shadow.observe('full', [entry('One'), entry('Two')]);
    await shadow.idle();
    up = true;
    shadow.observe('full', [entry('Three')]);
    await shadow.idle();
    shadow.observe('full', [entry('Four')]);
    await shadow.idle();
    assert.deepEqual(writes.map((write) => write.skipped), [0, 2, 0]);
  });

  it('applies the bar to the exact answer, not a rounded one', async () => {
    const jevCut = harness({ random: () => 0, answer: () => reply({ ...PAGE, grave: 0.499 }) });
    jevCut.shadow.observe('full', [entry('One')]);
    await jevCut.shadow.idle();
    assert.equal(jevCut.writes[0].rows[0].jev.grave, 0.499);
    assert.equal(jevCut.writes[0].rows[0].gemini, null);
    assert.equal(pageDecision(jevCut.writes[0].rows[0]), false);

    const gemCut = harness({
      random: () => 0,
      answer: (body) => reply(body.model === MODELS.jev ? PAGE : { ...PAGE, grave: 0.499 }),
    });
    gemCut.shadow.observe('full', [entry('Two')]);
    await gemCut.shadow.idle();
    assert.equal(gemCut.writes[0].rows[0].gemini.grave, 0.499);
    assert.equal(pageDecision(gemCut.writes[0].rows[0]), false);
  });

  it('prefers the key kept for shadows', async () => {
    const { shadow, calls } = harness({ env: { ...ENV, JEV_SHADOW_OPENROUTER_API_KEY: 'shadow-key' } });
    shadow.observe('full', [entry('One')]);
    await shadow.idle();
    assert.equal(calls[0].init.headers.Authorization, 'Bearer shadow-key');
  });

  it('survives a thrown request, a malformed answer and a failed write', async () => {
    const { shadow, writes, warnings } = harness({
      total: (asked) => (asked === 0 ? 0 : null),
      answer: (body) => {
        if (body.state.headline === 'One') throw new Error('socket');
        return body.state.headline === 'Two' ? reply({ ...PAGE, grave: 7 }) : reply(PAGE);
      },
    });
    shadow.observe('full', [entry('One', 'critical'), entry('Two', 'critical'), entry('Three')]);
    await shadow.idle();
    assert.deepEqual(writes[0].rows.map((row) => row.jev.error).sort(), ['invalid', 'network', undefined].sort());
    assert.ok(warnings.some((line) => line.includes('not confirmed')));
  });
});

describe('the trial report', () => {
  const row = (title, llm, models, extra = {}) => ({ at: NOW, title, llm, guarded: false, q: QUESTION_SET, ...models, ...extra });
  const both = { jev: PAGE, gemini: PAGE };
  const none = { jev: QUIET, gemini: null };

  it('groups each title once and leaves out other question sets', () => {
    const groups = groupRows([
      row('a', 'critical', both), row('b', 'critical', none), row('c', 'high', both), row('d', 'high', { jev: PAGE, gemini: QUIET }),
      row('e', 'low', none), row('f', 'critical', { jev: PAGE, gemini: { error: 'timeout' } }), row('g', 'critical', both, { q: 'page-v0' }),
      row('a', 'high', none, { at: NOW + 1 }),
    ]);
    assert.deepEqual(Object.fromEntries(Object.entries(groups).map(([name, rows]) => [name, rows.map((r) => r.title).join()])),
      { bothPage: 'a', todayOnly: 'b', modelsOnly: 'c', oneModel: 'd', nobody: 'e', failed: 'f' });
  });

  it('weights a capped sample back to its group', () => {
    const groups = groupRows(Array.from({ length: 300 }, (_, i) => row(`t${i}`, 'critical', both)));
    const sample = sampleToLabel(groups);
    assert.equal(sample.length, 150);
    assert.equal(sample.reduce((sum, r) => sum + r.weight, 0), 300);
  });

  it('finds a delivered headline the score log cut at 160 characters', () => {
    const long = `Missile hits tanker ${'x'.repeat(200)}`;
    const log = [{ title: long.slice(0, 160), severity: 'critical', importanceScore: 85 }, { title: 'High one', severity: 'high', importanceScore: 90 }, { title: 'Low score', severity: 'critical', importanceScore: 81 }];
    assert.equal(deliveredCount([{ title: long }, { title: 'High one' }, { title: 'Low score' }], log), 1);
    // The log cuts the raw title; the shadow collapsed its spaces first.
    const spaced = `Missile  hits  tanker ${'y'.repeat(200)}`;
    const strike = { severity: 'critical', importanceScore: 85 };
    assert.equal(deliveredCount([{ title: spaced.replace(/\s+/g, ' ') }], [{ ...strike, title: spaced.slice(0, 160) }]), 1);
    assert.equal(deliveredCount([{ title: 'Missile hits tanker in Hormuz' }], [{ ...strike, title: 'Missile hits tanker' }]), 0);
  });

  it('counts delivery only over the days the score log still holds', () => {
    const log = [{ title: 'New', severity: 'critical', importanceScore: 85 }];
    const rows = [{ title: 'Old', at: NOW - 9 * 86_400_000 }, { title: 'New', at: NOW }, { title: 'Quiet', at: NOW }];
    assert.equal(deliveredText(rows, log, NOW), '1 of 2 in the last 8 days met the critical alert rule');
  });

  it('refuses a label file with a gap, a repeat or an unknown label', () => {
    assert.deepEqual(parseLabels('0|P\n1|N?\n', 2), ['P', 'N?']);
    for (const text of ['0|P', '0|P\n0|N', '0|P\n1|yes', '0|P\n2|N']) assert.throws(() => parseLabels(text, 2));
  });

  const trial = (parts, extra = {}) => {
    const sample = parts.flatMap(([group, n, label]) => Array.from({ length: n }, () => ({
      title: '', group, weight: 1, today: group === 'bothPage' || group === 'todayOnly', models: group === 'bothPage' || group === 'modelsOnly', label,
    })));
    const labels = sample.map((r) => r.label);
    return scoreTrial({ sample, days: 10, failedShare: 0.01, ...extra }, labels, labels);
  };
  const won = [['bothPage', 90, 'P'], ['modelsOnly', 30, 'P'], ['todayOnly', 20, 'N'], ['modelsOnly', 3, 'N']];

  it('replaces only when the models are no worse on either error and better overall', () => {
    const result = trial(won);
    assert.equal(result.verdict, 'replace');
    assert.deepEqual([result.today, result.models], [{ missed: 30, wrong: 20 }, { missed: 0, wrong: 3 }]);
    assert.equal(trial([['bothPage', 90, 'P'], ['modelsOnly', 30, 'P'], ['modelsOnly', 5, 'N']]).verdict, 'keep-today');
  });

  it('only holds pages back when that is all the models get right', () => {
    assert.equal(trial([['bothPage', 120, 'P'], ['todayOnly', 28, 'N'], ['todayOnly', 2, 'P'], ['modelsOnly', 30, 'N']]).verdict, 'hold-back-only');
    assert.equal(trial([['bothPage', 120, 'P'], ['todayOnly', 28, 'N'], ['todayOnly', 1, 'P'], ['modelsOnly', 30, 'N']]).verdict, 'keep-today');
    assert.equal(trial([['bothPage', 120, 'P'], ['todayOnly', 5, 'N'], ['todayOnly', 5, 'P']]).verdict, 'keep-today');
  });

  it('lets the clear labels stand in for the unclear ones in their group', () => {
    const result = trial([...won, ['todayOnly', 20, 'N?']]);
    assert.deepEqual([result.clear, result.today.wrong], [143, 40]);
  });

  it('gives no verdict on a short, thin or failing trial', () => {
    assert.equal(trial(won, { days: 6 }).verdict, 'not-enough-evidence');
    assert.equal(trial(won, { failedShare: 0.2 }).verdict, 'not-enough-evidence');
    assert.equal(trial([['bothPage', 99, 'P']]).verdict, 'not-enough-evidence');
    // A group nobody could label would otherwise count as free of errors.
    assert.deepEqual(trial([['bothPage', 120, 'P'], ['modelsOnly', 30, 'P'], ['todayOnly', 1, 'P?']]).short, ['no clear label in todayOnly']);
  });
});
