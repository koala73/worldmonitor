// Decision models on country attribution: the frozen questions, arms, runs and
// go/no-go, and the pure scoring behind scripts/eval-country-decision.mjs.
//
// Asks whether a typed-decision model (Jev, Gemini Decision) names the country
// a headline is about better than the two matchers the repo already has:
//   panel    isCountryHeadline (shared/country-headline-match.ts), 23 countries
//   mention  mentionsCountry (scripts/shared/country-mention.js), every M49 country
// A decision model cannot pick from 249 options in one question, so it answers
// two: the M49 leaf region, then the country inside it (#8336).
//
// The judged set is 200 alert headlines from the production score log, labelled
// by two model annotators working blind from one rubric. It is not hand-labelled:
// a GO here would still need a human pass over the rows the annotators split on.
//
// FROZEN before any decision model answered a row of that set, following
// docs/solutions/best-practices/pre-register-a-classifier-go-no-go-before-the-candidate-answers.md.
// readCapture refuses a capture taken under any other question, rule or set.
//
// Both the questions and the matchers' answers are committed renderings, not
// computed here: the country names come from ICU and the matchers' alias lists
// are edited for other reasons, and neither may move a frozen verdict. Each row
// of the judged set carries what the two matchers answered on 2026-12-17
// (`--render` in the CLI wrote both files).
//
// Two tilts, both stated in the pre-registration:
//   - a decision model gives one country and is right when either annotator
//     listed it, while a matcher is wrong for any extra country it returns;
//   - in the panel universe a listed answer outside the 23 countries is not a
//     miss, though it attributes the headline to no panel country.
import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const QUESTIONS_URL = new URL('../../tests/fixtures/country-attribution-questions.json', import.meta.url);
export const EVAL_SET_URL = new URL('../../tests/fixtures/country-attribution-judged.json', import.meta.url);
export const CAPTURE_URL = new URL('../../docs/research/country-attribution-eval/decision-runs.json', import.meta.url);
export const DECISIONS_ENDPOINT = 'https://openrouter.ai/api/v1/decisions';

export const FROZEN = { questionSha: 'ffde4087c56103d0', ruleSha: 'a3f857ed29f852a5', fixtureSha: '5c1139a5d81bb9e7' };

const sha = (text) => createHash('sha256').update(text).digest('hex').slice(0, 16);

const QUESTIONS = JSON.parse(readFileSync(QUESTIONS_URL, 'utf8'));
export const NONE = 'none';
export const REGION_QUESTION = QUESTIONS.region;
export const countryQuestion = (regionKey) => QUESTIONS.countries[regionKey] ?? null;
export const REGION_CHOICES = Object.keys(REGION_QUESTION.criteria);
export const countryChoices = (regionKey) => Object.keys(countryQuestion(regionKey)?.criteria ?? {});
export const ALL_COUNTRIES = Object.values(QUESTIONS.countries).flatMap((question) => Object.keys(question.criteria)).filter((code) => code !== NONE).sort();
export const PANEL_COUNTRIES = QUESTIONS.panelCountries;

export const buildRegionRequest = (row, model) => ({ model, state: { headline: row.title }, questions: { region: REGION_QUESTION } });
export const buildCountryRequest = (row, model, regionKey) => ({ model, state: { headline: row.title }, questions: { country: countryQuestion(regionKey) } });

/** The chosen option of `question`, or null for any reply this reader does not understand. */
export function parseChoice(body, question, allowed) {
  const answer = body?.answers?.[question];
  return answer?.type === 'choice' && allowed.includes(answer.choice) ? answer.choice : null;
}

export const ARMS = [
  { name: 'jev', model: 'typesafe/jev-1.14', primary: true },
  { name: 'gemini', model: 'google/gemini-decision-2', primary: false },
];
export const PRIMARY_ARM = 'jev';
export const CANDIDATE_RUNS = { jev: ['jev-1', 'jev-2'], gemini: ['gemini-1', 'gemini-2'] };
// A capture with more unanswered rows than this is a transport failure, not a measurement.
export const MAX_UNANSWERED_SHARE = 0.05;
// A stored answer is NONE, an ISO code, or '' when either question went unanswered.

export function loadEvalSet(url = EVAL_SET_URL) {
  return JSON.parse(readFileSync(url, 'utf8')).rows;
}
export const fixtureShaOf = (rows) => sha(JSON.stringify(rows.map((r) => [r.id, r.title, r.annotators.first, r.annotators.second, r.matchers.panel, r.matchers.mention])));

// Each universe is scored against the matcher that already works in it.
export const UNIVERSES = [
  { name: 'panel', countries: PANEL_COUNTRIES, matcher: 'panel' },
  { name: 'all', countries: ALL_COUNTRIES, matcher: 'mention' },
];

/**
 * One row. A country either annotator listed is an accepted answer, and a row
 * needs an answer only when the two annotators share a country of the universe.
 *   wrong:   the arm attributed a country of the universe neither annotator listed.
 *   missed:  the row needs an answer and the arm gave none, inside the universe or out.
 *   correct: neither. A listed answer outside the universe is not a miss.
 */
export function scoreRow(row, predicted, countries) {
  const { first, second } = row.annotators;
  const listed = (code) => first.includes(code) || second.includes(code);
  const answer = predicted.filter((code) => countries.includes(code));
  if (answer.some((code) => !listed(code))) return 'wrong';
  const needsAnswer = first.some((code) => second.includes(code) && countries.includes(code));
  if (needsAnswer && answer.length === 0 && !predicted.some(listed)) return 'missed';
  return 'correct';
}

/** predictions: one string[] of countries per row, in eval-set order. */
export function scoreRun(rows, predictions, countries) {
  const tally = { n: rows.length, correct: 0, wrong: 0, missed: 0 };
  rows.forEach((row, i) => { tally[scoreRow(row, predictions[i], countries)] += 1; });
  return tally;
}

export const matcherPredictions = (rows, matcher) => rows.map((row) => row.matchers[matcher]);

/** A candidate run as predictions, an unanswered row taking the matcher's answer as a production fallback would. */
export function candidatePredictions(answers, fallback) {
  return answers.map((answer, i) => (answer === '' ? fallback[i] : answer === NONE ? [] : [answer]));
}

/**
 * runs: { [runName]: string[] } of stored answers in eval-set order.
 * GO needs both, in BOTH universes, on the arm's WORST run:
 *   beat: more correct rows than the universe's matcher;
 *   hold: no more wrong rows than the universe's matcher.
 * Beat, not match: the matcher is free and instant, and a decision model costs
 * two paid calls a headline.
 */
export function verdict(rows, runs, armName = PRIMARY_ARM) {
  const candidateRuns = CANDIDATE_RUNS[armName];
  const missing = candidateRuns.filter((name) => !Array.isArray(runs[name]));
  if (missing.length) return { arm: armName, complete: false, reason: `missing runs: ${missing.join(', ')}` };
  const universes = UNIVERSES.map(({ name, countries, matcher }) => {
    const fallback = matcherPredictions(rows, matcher);
    const incumbent = scoreRun(rows, fallback, countries);
    const candidate = candidateRuns.map((run) => scoreRun(rows, candidatePredictions(runs[run], fallback), countries));
    return {
      universe: name, matcher, incumbent, candidate,
      correctBeat: Math.min(...candidate.map((s) => s.correct)) > incumbent.correct,
      wrongHold: Math.max(...candidate.map((s) => s.wrong)) <= incumbent.wrong,
    };
  });
  return { arm: armName, complete: true, pass: universes.every((u) => u.correctBeat && u.wrongHold), universes };
}

export const QUESTION_SHA = sha(JSON.stringify({ questions: QUESTIONS, requests: [buildRegionRequest, buildCountryRequest].map(String) }));
// The rule is the text of everything the verdict reads besides the questions and the set.
export const RULE_SHA = sha(JSON.stringify({
  ARMS, PRIMARY_ARM, CANDIDATE_RUNS, MAX_UNANSWERED_SHARE,
  universes: UNIVERSES.map(({ name, matcher }) => [name, matcher]),
  code: [scoreRow, scoreRun, matcherPredictions, candidatePredictions, verdict, parseChoice].map(String),
}));

export function assertFrozen(rows = loadEvalSet()) {
  const actual = { questionSha: QUESTION_SHA, ruleSha: RULE_SHA, fixtureSha: fixtureShaOf(rows) };
  for (const key of Object.keys(FROZEN)) {
    if (actual[key] !== FROZEN[key]) throw new Error(`country-decision-eval: ${key} is ${actual[key]}, frozen at ${FROZEN[key]}. The questions, rule and judged set do not change once a candidate has answered.`);
  }
  return actual;
}

/**
 * The capture file as stored, or null when there is none yet. Anything else
 * that goes wrong throws: reading a damaged capture as empty would repeat paid
 * runs and write over the ones already saved.
 */
export function readCaptureFile(url = CAPTURE_URL) {
  let text;
  try { text = readFileSync(url, 'utf8'); } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw new Error(`cannot read the capture ${url}: ${error?.message}`);
  }
  let capture;
  try { capture = JSON.parse(text); } catch (error) { throw new Error(`the capture ${url} does not parse: ${error?.message}`); }
  const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!isMap(capture) || !isMap(capture.runs)) throw new Error(`${url} is not a capture: it needs an object with a runs map`);
  return capture;
}

/**
 * Takes the capture for one collection and returns the release. A second
 * collection started meanwhile would pass the already-captured check, pay for
 * the same run and write over the first.
 */
export function lockCapture(url = CAPTURE_URL) {
  const lock = `${fileURLToPath(url)}.lock`;
  try { writeFileSync(lock, String(process.pid), { flag: 'wx' }); } catch (error) {
    if (error?.code === 'EEXIST') throw new Error(`another collection holds ${lock}; remove it if that run is gone`);
    throw error;
  }
  return () => rmSync(lock, { force: true });
}

/** The captured runs, refusing any taken under another question, rule or set. */
export function readCapture(url = CAPTURE_URL, rows = loadEvalSet()) {
  const capture = readCaptureFile(url);
  if (!capture) return { runs: {}, meta: {} };
  for (const key of Object.keys(FROZEN)) {
    if (capture.frozen?.[key] !== FROZEN[key]) throw new Error(`country-decision-eval: capture ${key} ${capture.frozen?.[key]} is not the frozen ${FROZEN[key]}`);
  }
  for (const [name, run] of Object.entries(capture.runs ?? {})) {
    if (!Array.isArray(run.answers) || run.answers.length !== rows.length) throw new Error(`country-decision-eval: run ${name} does not hold one answer per judged row`);
    if (run.answers.some((answer) => answer !== '' && answer !== NONE && !ALL_COUNTRIES.includes(answer))) throw new Error(`country-decision-eval: run ${name} holds an unknown answer`);
  }
  return { runs: Object.fromEntries(Object.entries(capture.runs ?? {}).map(([name, run]) => [name, run.answers])), meta: capture.runs ?? {} };
}
