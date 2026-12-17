// The decision-model go/no-go on the media-framing judged set. The question,
// rule and set are frozen; these tests pin the freeze and the scoring, and
// replay the committed captures so the recorded verdict cannot drift.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ARMS, CANDIDATE_RUNS, FROZEN, INCUMBENT_RUNS, PRIMARY_ARM, QUESTION_SHA, RULE_SHA,
  assertFrozen, buildFramingDecisionRequest, fixtureShaOf, loadEvalSet, parseFramingDecision,
  lockCapture, readCapture, readCaptureFile, scoreRun, verdict, withFallback,
} from '../scripts/lib/framing-decision-eval.mjs';

const rows = loadEvalSet();
const reference = rows.map((row) => row.reference);

describe('framing decision eval: freeze', () => {
  it('the question, rule and judged set are the frozen ones', () => {
    assert.deepEqual({ questionSha: QUESTION_SHA, ruleSha: RULE_SHA, fixtureSha: fixtureShaOf(rows) }, FROZEN);
    assert.doesNotThrow(() => assertFrozen(rows));
  });

  it('a changed judged label is refused', () => {
    const moved = rows.map((row, i) => (i === 0 ? { ...row, reference: row.reference === 'neutral' ? 'critical' : 'neutral' } : row));
    assert.throws(() => assertFrozen(moved), /fixtureSha/);
  });

  it('names one primary arm and two paired runs for every arm', () => {
    assert.deepEqual(ARMS.filter((arm) => arm.primary).map((arm) => arm.name), [PRIMARY_ARM]);
    assert.equal(INCUMBENT_RUNS.length, 2);
    for (const arm of ARMS) assert.equal(CANDIDATE_RUNS[arm.name].length, INCUMBENT_RUNS.length);
  });
});

describe('framing decision eval: request and reply', () => {
  it('sends one headline, its language and its subject country, with the four labels', () => {
    const request = buildFramingDecisionRequest({ subject: 'BR', language: 'pt', title: 'Brasil critica tarifa' }, 'typesafe/jev-1.14');
    assert.deepEqual(request.state, { subject_country: 'Brazil (BR)', language: 'pt', headline: 'Brasil critica tarifa' });
    assert.deepEqual(Object.keys(request.questions.framing.criteria), ['favorable', 'neutral', 'critical', 'hostile']);
    assert.equal(request.model, 'typesafe/jev-1.14');
  });

  it('reads a choice and drops anything else', () => {
    assert.equal(parseFramingDecision({ answers: { framing: { type: 'choice', choice: 'critical' } } }), 'critical');
    assert.equal(parseFramingDecision({ answers: { framing: { type: 'choice', choice: 'angry' } } }), null);
    assert.equal(parseFramingDecision({ answers: {} }), null);
    assert.equal(parseFramingDecision(null), null);
  });
});

describe('framing decision eval: scoring', () => {
  const ref = ['neutral', 'neutral', 'critical', 'favorable', 'hostile'];

  it('counts a false slant and a missed slant separately', () => {
    const s = scoreRun(ref, ['critical', 'neutral', 'neutral', 'favorable', '']);
    assert.equal(s.falseSlant, 1);
    assert.equal(s.missedSlant, 2, 'neutral for a critical row, and no label for a hostile one');
    assert.equal(s.unlabelled, 1);
    assert.equal(s.accuracy, 2 / 5);
  });

  it('fills an unanswered candidate row from the paired incumbent run', () => {
    assert.deepEqual(withFallback(['', 'critical'], ['neutral', 'neutral']), ['neutral', 'critical']);
  });

  it('is INCOMPLETE until both incumbent runs and both runs of the arm exist', () => {
    const v = verdict(ref, { 'incumbent-1': ref, 'incumbent-2': ref, 'jev-1': ref });
    assert.equal(v.complete, false);
    assert.match(v.reason, /jev-2/);
  });

  it('a candidate that only matches the incumbent is NO-GO: it has to beat it', () => {
    const run = ['neutral', 'critical', 'critical', 'favorable', 'hostile'];
    const v = verdict(ref, { 'incumbent-1': run, 'incumbent-2': run, 'jev-1': run, 'jev-2': run });
    assert.equal(v.pass, false);
    assert.deepEqual(v.conditions, { macroF1Beat: false, falseSlantHold: true, missedSlantHold: true });
  });

  it('one good run does not carry a bad one: the worst candidate run decides', () => {
    const incumbent = ['neutral', 'critical', 'critical', 'favorable', 'hostile'];
    const v = verdict(ref, { 'incumbent-1': incumbent, 'incumbent-2': incumbent, 'jev-1': ref, 'jev-2': ['critical', 'critical', 'neutral', 'neutral', 'neutral'] });
    assert.equal(v.pass, false);
  });

  it('a candidate better on every run is GO', () => {
    const incumbent = ['neutral', 'critical', 'critical', 'favorable', 'hostile'];
    assert.equal(verdict(ref, { 'incumbent-1': incumbent, 'incumbent-2': incumbent, 'jev-1': ref, 'jev-2': ref }).pass, true);
  });
});

describe('framing decision eval: the committed captures', () => {
  const { runs } = readCapture();

  it('hold both incumbent runs, taken before any candidate answered', () => {
    for (const name of INCUMBENT_RUNS) assert.equal(runs[name]?.length, rows.length, name);
  });

  it('record NO-GO for both arms, as captured on 2026-12-17', () => {
    const jev = verdict(reference, runs, 'jev');
    assert.equal(jev.complete, true);
    assert.equal(jev.pass, false);
    assert.deepEqual(jev.conditions, { macroF1Beat: false, falseSlantHold: true, missedSlantHold: false });
    const gemini = verdict(reference, runs, 'gemini');
    assert.equal(gemini.pass, false);
    assert.equal(Math.max(...gemini.candidate.map((s) => s.falseSlant)), 0, 'Gemini Decision 2 called no neutral row slanted');
    assert.equal(Math.min(...gemini.candidate.map((s) => s.missedSlant)), 27, 'and missed 27 of the 36 slanted ones');
  });

  it('the rule is winnable: the incumbent is at no ceiling on any condition', () => {
    for (const name of INCUMBENT_RUNS) {
      const s = scoreRun(reference, runs[name]);
      assert.ok(s.macroF1 < 0.95 && s.falseSlant > 0, `${name} leaves room to beat`);
    }
  });
});

describe('framing decision eval: a damaged capture', () => {
  const dir = mkdtempSync(join(tmpdir(), 'framing-capture-'));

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
