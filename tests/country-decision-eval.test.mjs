// The decision-model go/no-go on country attribution. The questions, rule and
// judged set are frozen; these tests pin the freeze and the scoring, and replay
// the committed captures so the recorded verdict cannot drift.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ALL_COUNTRIES, ARMS, CANDIDATE_RUNS, FROZEN, NONE, PANEL_COUNTRIES, PRIMARY_ARM, QUESTION_SHA, REGION_CHOICES, RULE_SHA, UNIVERSES,
  assertFrozen, buildCountryRequest, buildRegionRequest, candidatePredictions, countryChoices, fixtureShaOf, loadEvalSet,
  matcherPredictions, parseChoice, lockCapture, readCapture, readCaptureFile, scoreRow, scoreRun, verdict,
} from '../scripts/lib/country-decision-eval.mjs';

const rows = loadEvalSet();
const row = (first, second = first) => ({ annotators: { first, second } });

describe('country decision eval: freeze', () => {
  it('the questions, rule and judged set are the frozen ones', () => {
    assert.deepEqual({ questionSha: QUESTION_SHA, ruleSha: RULE_SHA, fixtureSha: fixtureShaOf(rows) }, FROZEN);
    assert.doesNotThrow(() => assertFrozen(rows));
  });

  it('a changed annotation or a changed matcher answer is refused', () => {
    const relabelled = rows.map((r, i) => (i === 0 ? { ...r, annotators: { ...r.annotators, first: ['ZZ'] } } : r));
    assert.throws(() => assertFrozen(relabelled), /fixtureSha/);
    const rematched = rows.map((r, i) => (i === 0 ? { ...r, matchers: { ...r.matchers, mention: ['ZZ'] } } : r));
    assert.throws(() => assertFrozen(rematched), /fixtureSha/);
  });

  it('names one primary arm and two runs for every arm', () => {
    assert.deepEqual(ARMS.filter((arm) => arm.primary).map((arm) => arm.name), [PRIMARY_ARM]);
    for (const arm of ARMS) assert.equal(CANDIDATE_RUNS[arm.name].length, 2);
  });

  it('the regions hold every country once, and the panel is inside them', () => {
    assert.equal(new Set(ALL_COUNTRIES).size, ALL_COUNTRIES.length);
    assert.equal(ALL_COUNTRIES.length, 249);
    assert.equal(PANEL_COUNTRIES.length, 23);
    assert.deepEqual(PANEL_COUNTRIES.filter((code) => !ALL_COUNTRIES.includes(code)), []);
    assert.deepEqual(rows.flatMap((r) => [...r.annotators.first, ...r.annotators.second]).filter((code) => !ALL_COUNTRIES.includes(code)), []);
  });
});

describe('country decision eval: request and reply', () => {
  it('asks for the region with the headline alone, then for a country of that region', () => {
    const region = buildRegionRequest({ title: 'Flood closes highway' }, 'typesafe/jev-1.14');
    assert.deepEqual(region.state, { headline: 'Flood closes highway' });
    assert.deepEqual(Object.keys(region.questions.region.criteria), REGION_CHOICES);
    assert.equal(REGION_CHOICES.length, 23, '22 regions and none');
    const country = buildCountryRequest({ title: 'Flood closes highway' }, 'typesafe/jev-1.14', 'south_america');
    assert.ok(Object.keys(country.questions.country.criteria).includes('PE'));
    assert.equal(countryChoices('south_america').at(-1), NONE);
  });

  it('reads a choice among the options asked, and nothing else', () => {
    const reply = (choice) => ({ answers: { country: { type: 'choice', choice } } });
    assert.equal(parseChoice(reply('PE'), 'country', countryChoices('south_america')), 'PE');
    assert.equal(parseChoice(reply('none'), 'country', countryChoices('south_america')), NONE);
    assert.equal(parseChoice(reply('FR'), 'country', countryChoices('south_america')), null, 'a country of another region');
    assert.equal(parseChoice(reply('PE'), 'region', REGION_CHOICES), null, 'the other question');
    assert.equal(parseChoice(null, 'country', countryChoices('south_america')), null);
    assert.deepEqual(countryChoices('atlantis'), []);
  });
});

describe('country decision eval: scoring', () => {
  const all = ['DE', 'RU', 'US', 'FR'];
  it('accepts a country either annotator listed', () => {
    assert.equal(scoreRow(row(['DE', 'RU'], ['RU']), ['DE'], all), 'correct');
    assert.equal(scoreRow(row(['DE', 'RU'], ['RU']), ['RU'], all), 'correct');
  });
  it('a country neither listed is wrong, whatever else was right', () => {
    assert.equal(scoreRow(row(['DE', 'RU']), ['RU', 'US'], all), 'wrong');
    assert.equal(scoreRow(row([]), ['US'], all), 'wrong');
  });
  it('no answer is a miss only when the annotators share a country', () => {
    assert.equal(scoreRow(row(['RU']), [], all), 'missed');
    assert.equal(scoreRow(row(['US'], []), [], all), 'correct', 'the annotators split on whether any country applies');
    assert.equal(scoreRow(row([]), [], all), 'correct');
  });
  it('inside a smaller universe, a listed answer outside it is neither wrong nor a miss', () => {
    assert.equal(scoreRow(row(['DE', 'RU']), ['DE'], ['RU', 'US']), 'correct');
    assert.equal(scoreRow(row(['DE', 'RU']), [], ['RU', 'US']), 'missed');
    assert.equal(scoreRow(row(['DE', 'RU']), ['FR'], ['RU', 'US']), 'missed', 'an unlisted answer outside the universe attributes nothing');
    assert.equal(scoreRow(row(['DE']), [], ['RU', 'US']), 'correct', 'nothing to find in this universe');
  });
  it('an unanswered row takes the matcher answer, none attributes nothing', () => {
    assert.deepEqual(candidatePredictions(['RU', NONE, ''], [['US'], ['US'], ['US', 'FR']]), [['RU'], [], ['US', 'FR']]);
  });
});

describe('country decision eval: the committed measurement', () => {
  const { runs } = readCapture();
  const score = (name, universe) => scoreRun(rows, matcherPredictions(rows, name), UNIVERSES.find((u) => u.name === universe).countries);

  it('the matchers score what the result note says', () => {
    assert.deepEqual(score('panel', 'panel'), { n: 200, correct: 176, wrong: 5, missed: 19 });
    assert.deepEqual(score('mention', 'all'), { n: 200, correct: 161, wrong: 10, missed: 29 });
  });

  it('record GO for both arms, as captured on 2026-12-17', () => {
    const jev = verdict(rows, runs, 'jev');
    assert.equal(jev.complete, true);
    assert.equal(jev.pass, true);
    assert.deepEqual(jev.universes.map((u) => [u.universe, Math.min(...u.candidate.map((s) => s.correct)), Math.max(...u.candidate.map((s) => s.wrong))]), [['panel', 195, 3], ['all', 194, 4]]);
    const gemini = verdict(rows, runs, 'gemini');
    assert.equal(gemini.pass, true);
    for (const u of gemini.universes) assert.deepEqual(u.candidate.map((s) => s.correct), [200, 200]);
  });

  it('no captured row went unanswered, so no row leans on the matcher fallback', () => {
    for (const name of Object.values(CANDIDATE_RUNS).flat()) assert.equal(runs[name].filter((answer) => answer === '').length, 0, name);
  });
});

describe('country decision eval: a damaged capture', () => {
  const dir = mkdtempSync(join(tmpdir(), 'country-capture-'));

  it('a missing capture is an empty one', () => {
    const missing = pathToFileURL(join(dir, 'none.json'));
    assert.equal(readCaptureFile(missing), null);
    assert.deepEqual(readCapture(missing), { runs: {}, meta: {} });
  });

  it('a capture that does not parse stops the read: treating it as empty would repeat paid runs and drop the saved ones', () => {
    const broken = join(dir, 'broken.json');
    writeFileSync(broken, '{"frozen": {');
    assert.throws(() => readCaptureFile(pathToFileURL(broken)), /broken\.json/);
    assert.throws(() => readCapture(pathToFileURL(broken)), /broken\.json/);
  });

  it('a capture that parses but is not a capture stops the read', () => {
    for (const [file, body] of [['null.json', 'null'], ['false.json', 'false'], ['list.json', '[]'], ['noruns.json', '{"frozen":{}}'], ['runslist.json', '{"frozen":{},"runs":[]}']]) {
      writeFileSync(join(dir, file), body);
      assert.throws(() => readCaptureFile(pathToFileURL(join(dir, file))), /not a capture/, file);
    }
    writeFileSync(join(dir, 'empty.json'), '{"frozen":{},"runs":{}}');
    assert.deepEqual(readCaptureFile(pathToFileURL(join(dir, 'empty.json'))), { frozen: {}, runs: {} });
  });

  it('one collection holds the capture at a time', () => {
    const url = pathToFileURL(join(dir, 'locked.json'));
    const release = lockCapture(url);
    assert.throws(() => lockCapture(url), /another collection/);
    release();
    assert.doesNotThrow(() => lockCapture(url)());
  });

  it('a capture that cannot be read stops the read', () => {
    assert.throws(() => readCaptureFile(pathToFileURL(dir)), /EISDIR|capture/);
  });
});
