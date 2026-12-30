import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { score, verdict } from '../scripts/eval-critical-followup-gate.mjs';

const { FOLLOW_UP_MIN, FOLLOW_UP_QUESTION, MODELS, findFollowUps } = createRequire(import.meta.url)('../scripts/lib/critical-followup-gate.cjs');

const RECAP = 'Catch up on the AP’s coverage of the US airstrikes on Cuba - AP News';
const STRIKE = 'Trump announces first strike on Cuba, vows more if Havana retaliates';
const ON = { NEWS_CRITICAL_CONSENSUS: '1', OPENROUTER_API_KEY: 'test-key' };
const answer = (p) => ({ ok: true, status: 200, json: async () => ({ answers: { follow_up: { type: 'noul', noul: p } } }) });

async function run(titles, { env = ON, jev = () => answer(0.95), gemini = () => answer(0.95) } = {}) {
  const calls = [];
  const warnings = [];
  const lines = [];
  const fetchFn = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headline: body.state.headline, model: body.model });
    return (body.model.startsWith('typesafe/') ? jev : gemini)(body.state.headline);
  };
  const found = await findFollowUps(titles, { env, fetchFn, log: (l) => lines.push(l), warn: (l) => warnings.push(l) });
  return { found: [...found], calls, warnings, lines };
}

describe('critical follow-up gate', () => {
  it('names a headline only when both models call it a follow-up', async () => {
    const by = (h) => answer(h === RECAP ? 0.97 : 0.05);
    const { found, calls } = await run([RECAP, STRIKE], { jev: by, gemini: by });
    assert.deepEqual(found, [RECAP]);
    assert.equal(calls.length, 4);
  });

  it('keeps the label when the models disagree or one is just under the bar', async () => {
    assert.deepEqual((await run([RECAP], { jev: () => answer(0.1) })).found, []);
    assert.deepEqual((await run([RECAP], { gemini: () => answer(FOLLOW_UP_MIN - 0.01) })).found, []);
  });

  for (const [name, reply, reason] of [
    ['a refusal', () => ({ ok: false, status: 402 }), 'gemini http_402 x1'],
    ['a network error', () => { throw new Error('down'); }, 'gemini network x1'],
    ['a reply with no probability', () => ({ ok: true, json: async () => ({ answers: { follow_up: { type: 'refusal' } } }) }), 'gemini invalid x1'],
    ['a probability out of range', () => answer(7), 'gemini invalid x1'],
  ]) {
    it(`keeps the label and says why on ${name}`, async () => {
      const { found, warnings } = await run([RECAP], { gemini: reply });
      assert.deepEqual(found, []);
      assert.match(warnings.join('\n'), new RegExp(reason));
    });
  }

  it('keeps every label when a model never answers, once the batch time is up', async () => {
    const hang = (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      if (signal.aborted) reject(signal.reason);
    });
    const warnings = [];
    const titles = Array.from({ length: 8 }, (_, i) => `${RECAP} ${i}`);
    const keepAlive = setTimeout(() => {}, 10_000);
    const found = await findFollowUps(titles, { env: ON, fetchFn: hang, budgetMs: 50, log() {}, warn: (line) => warnings.push(line) });
    clearTimeout(keepAlive);
    assert.deepEqual([...found], []);
    assert.match(warnings.join('\n'), /jev timeout x8, gemini timeout x8/);
  });

  it('asks nothing unless the flag is exactly 1 and a key is set', async () => {
    for (const env of [{}, { OPENROUTER_API_KEY: 'k' }, { ...ON, NEWS_CRITICAL_CONSENSUS: 'true' }, { NEWS_CRITICAL_CONSENSUS: '1' }]) {
      const { found, calls } = await run([RECAP], { env });
      assert.deepEqual([found, calls], [[], []]);
    }
  });

  it('says so when the flag is on and the key is missing', async () => {
    assert.match((await run([RECAP], { env: { NEWS_CRITICAL_CONSENSUS: '1' } })).warnings.join('\n'), /OPENROUTER_API_KEY is not set/);
    assert.deepEqual((await run([RECAP], { env: {} })).warnings, []);
  });

  it('never asks about another script or a title too long to send whole', async () => {
    const { found, calls } = await run(['الدفاع المدني: سقوط شظايا صاروخ', `Catch up on ${'x'.repeat(300)}`]);
    assert.deepEqual([found, calls], [[], []]);
  });
});

describe('critical follow-up gate, held-out headlines', () => {
  const rows = JSON.parse(readFileSync(new URL('./fixtures/critical-followup-heldout.json', import.meta.url), 'utf8'));

  it('passes the rule fixed before the run, with no clear event demoted', () => {
    const { go, results } = verdict(rows);
    assert.equal(go, true);
    for (const s of results) {
      assert.deepEqual([s.clearEvents, s.clearEventsDemoted, s.clearFollowUps, s.clearFollowUpsCaught], [361, [], 13, 8]);
    }
  });

  it('was measured with the models and the question the gate asks now', () => {
    // A change here makes the stored answers describe another gate. Capture new
    // ones with scripts/eval-critical-followup-gate.mjs, then update the hash.
    const asked = createHash('sha256').update(JSON.stringify([MODELS, FOLLOW_UP_QUESTION])).digest('hex').slice(0, 16);
    assert.equal(asked, '19f5a5aa8ee7216c');
  });

  it('fails when one more broadcast event is demoted', () => {
    const changed = structuredClone(rows);
    const event = changed.find((r) => r.sent >= 15 && r.labels.every((l) => l === 'E'));
    for (const run of Object.values(event.runs)) Object.assign(run, { jev: { p: 0.9 }, gemini: { p: 0.9 } });
    assert.equal(score(changed, 'run-1').broadcastEventsDemoted.length, 1);
    assert.equal(verdict(changed).go, false);
  });
});
