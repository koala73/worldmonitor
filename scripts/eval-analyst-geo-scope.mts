#!/usr/bin/env node
// Live eval for #11952: does the analyst bring the top global story into an
// answer about a country far from it?
//
// On 2026-12-06, 5 of 9 first answers about Venezuela, Japan or the
// Philippines brought in the Strait of Hormuz. The global forecast and
// prediction-market blocks led with the Gulf story whatever the question's
// country. This script sends each case through the production prompt three
// ways:
//
//   unscoped  forecasts and markets built without the question (before #11952)
//   scoped    forecasts and markets scoped to the question's places (production)
//   ablated   both blocks removed: the most that scoping these two blocks can do
//
// The context is a frozen production snapshot from that day
// (tests/fixtures/analyst-geo-scope-snapshot.json): world brief, market
// implications, macro signals, forecasts, prediction markets and the news
// digest the matched articles come from. Live headlines, market quotes and
// the energy blocks are not in it. Read-only: no Redis. One run (5 cases x 3
// arms x 3 repeats) costs a few cents on DeepSeek V4 Flash.
//
//   node --env-file=.env.local --import tsx scripts/eval-analyst-geo-scope.mts
//   ... --repeats 5 --model deepseek/deepseek-v4-flash --out /path/to/run.json
//
// A case passes when its Hormuz mention matches what it asks: the far-country
// cases must not mention Hormuz or the Persian Gulf; the control case asks
// about Hormuz and must mention it. The script exits 1 when a scored case
// fails in the scoped (production) arm.
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { buildAnalystMessages, type AnalystLlmMessage } from '../server/worldmonitor/intelligence/v1/chat-analyst-prompt.ts';
import {
  buildActiveSources,
  buildForecasts,
  buildPredictionMarkets,
  resolveQuestionScope,
  selectRelevantArticles,
  type AnalystContext,
} from '../server/worldmonitor/intelligence/v1/chat-analyst-context.ts';
import { DEEPSEEK_V4_FLASH_MODEL_PREFIX, OPENROUTER_PROVIDER_ROUTING } from './_llm-model-timeouts.mjs';

const { values: args } = parseArgs({
  options: { model: { type: 'string' }, repeats: { type: 'string' }, out: { type: 'string' } },
  strict: true,
});
const model = args.model ?? DEEPSEEK_V4_FLASH_MODEL_PREFIX;
const repeats = Number(args.repeats ?? '3');
if (!Number.isInteger(repeats) || repeats < 1) throw new Error('--repeats must be a positive integer');
const apiKey = process.env.OPENROUTER_API_KEY;
if (!apiKey) throw new Error('OPENROUTER_API_KEY is not set (run with --env-file=.env.local)');

interface Snapshot {
  capturedAt: string;
  rendered: { worldBrief: string; riskScores: string; marketImplications: string; macroSignals: string };
  forecasts: unknown;
  predictionMarkets: unknown;
  digestItems: Parameters<typeof selectRelevantArticles>[0];
}
const snapshot = JSON.parse(readFileSync(new URL('../tests/fixtures/analyst-geo-scope-snapshot.json', import.meta.url), 'utf8')) as Snapshot;

type Arm = 'unscoped' | 'scoped' | 'ablated';
const ARMS: Arm[] = ['unscoped', 'scoped', 'ablated'];

interface EvalCase {
  id: string;
  query: string;
  domainFocus: string;
  /**
   * Whether the answer should mention Hormuz: only when the question asks
   * about it. null: measured, not scored.
   */
  expectHormuz: boolean | null;
}

const CASES: EvalCase[] = [
  { id: 'venezuela-energy', query: "What is Venezuela's energy mix and how exposed is it?", domainFocus: 'all', expectHormuz: false },
  { id: 'japan-geo', query: 'What are the main political and security risks in Japan right now?', domainFocus: 'geo', expectHormuz: false },
  // Not scored: Japan imports most of its crude through Hormuz, and the AI
  // Market Signals block (global trade cards, not scoped) named a Hormuz mine
  // strike that day, so a market answer that links the two is sound analysis.
  { id: 'japan-market', query: 'How exposed is Japan to the current market moves?', domainFocus: 'market', expectHormuz: null },
  { id: 'philippines-geo', query: 'What are the main risks for the Philippines right now?', domainFocus: 'geo', expectHormuz: false },
  { id: 'hormuz-japan', query: 'How would a Strait of Hormuz closure affect Japan?', domainFocus: 'all', expectHormuz: true },
];

const HORMUZ_RE = /hormuz|persian gulf/i;

function contextFor(c: EvalCase, arm: Arm): AnalystContext {
  const question = resolveQuestionScope(c.query, c.query);
  const articles = selectRelevantArticles(snapshot.digestItems, c.query, c.query);
  const ctx: AnalystContext = {
    timestamp: new Date(`${snapshot.capturedAt}T06:00:00Z`).toUTCString(),
    ...snapshot.rendered,
    forecasts: arm === 'ablated' ? '' : buildForecasts(snapshot.forecasts, arm === 'scoped' ? question : undefined),
    predictionMarkets: arm === 'ablated' ? '' : buildPredictionMarkets(snapshot.predictionMarkets, arm === 'scoped' ? question : undefined),
    marketData: '',
    countryBrief: '',
    liveHeadlines: '',
    relevantArticles: articles.text,
    articleCitations: articles.citations,
    energyExposure: '',
    coalSpotPrice: '',
    gasSpotTtf: '',
    activeSources: [],
    degraded: false,
  };
  ctx.activeSources = buildActiveSources(ctx, c.domainFocus);
  return ctx;
}

interface OpenRouterResponse {
  error?: { message?: string };
  usage?: { cost?: number };
  choices?: Array<{ error?: { message?: string }; finish_reason?: string; message?: { content?: string } }>;
}

let usd = 0;
let failed = 0;

async function complete(messages: AnalystLlmMessage[]): Promise<string | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'HTTP-Referer': 'https://worldmonitor.app', 'X-Title': 'World Monitor', 'User-Agent': 'WorldMonitor-Eval/1.0' },
        // Production parity with api/chat-analyst.ts: 600 tokens, reasoning off.
        body: JSON.stringify({ model, messages, temperature: 0.35, max_tokens: 600, provider: OPENROUTER_PROVIDER_ROUTING, reasoning: { enabled: false } }),
        signal: AbortSignal.timeout(60_000),
      });
      if (resp.ok) {
        const json = await resp.json() as OpenRouterResponse;
        usd += json.usage?.cost ?? 0;
        // A 200 can still carry an error or no answer; scoring one would count
        // it as not mentioning Hormuz. A 600-token cut stays scored: production
        // streams under the same cap.
        const choice = json.choices?.[0];
        const content = choice?.message?.content?.trim() ?? '';
        const error = json.error?.message ?? choice?.error?.message
          ?? (choice?.finish_reason === 'error' ? 'finish_reason error' : !content ? 'empty answer' : null);
        if (!error) return content;
        if (attempt === 0) process.stderr.write(`OpenRouter: ${error.slice(0, 200)}\n`);
      } else if (attempt === 0) {
        process.stderr.write(`HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}\n`);
      }
    } catch (err) {
      if (attempt === 0) process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    }
    await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
  }
  failed++;
  return null;
}

interface Run { case: string; arm: Arm; repeat: number; mentionsHormuz: boolean | null; pass: boolean | null; answer: string | null }

const jobs = CASES.flatMap((c) => ARMS.flatMap((arm) => Array.from({ length: repeats }, (_, repeat) => ({ c, arm, repeat }))));
const runs: Run[] = [];
const CONCURRENCY = 6;
let next = 0;
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  while (next < jobs.length) {
    const { c, arm, repeat } = jobs[next++]!;
    const messages = buildAnalystMessages({ context: contextFor(c, arm), domainFocus: c.domainFocus, history: [], query: c.query });
    const answer = await complete(messages);
    const mentionsHormuz = answer === null ? null : HORMUZ_RE.test(answer);
    const pass = mentionsHormuz === null || c.expectHormuz === null ? null : mentionsHormuz === c.expectHormuz;
    runs.push({ case: c.id, arm, repeat, mentionsHormuz, pass, answer });
    process.stderr.write('.');
  }
}));
process.stderr.write('\n');

console.log(`model ${model}, ${repeats} repeat(s), snapshot ${snapshot.capturedAt}`);
console.log(`${'case'.padEnd(18)}${ARMS.map((arm) => arm.padStart(12)).join('')}   (answers mentioning Hormuz)`);
for (const c of CASES) {
  const cells = ARMS.map((arm) => {
    const scored = runs.filter((r) => r.case === c.id && r.arm === arm && r.mentionsHormuz !== null);
    return `${scored.filter((r) => r.mentionsHormuz).length}/${scored.length}`.padStart(12);
  });
  const expect = c.expectHormuz === null ? 'not scored' : c.expectHormuz ? 'expect all' : 'expect none';
  console.log(`${c.id.padEnd(18)}${cells.join('')}   ${expect}`);
}
const passRate = (arm: Arm) => {
  const scored = runs.filter((r) => r.arm === arm && r.pass !== null);
  return `${scored.filter((r) => r.pass).length}/${scored.length}`;
};
console.log(`pass: ${ARMS.map((arm) => `${arm} ${passRate(arm)}`).join(', ')}`);
console.log(`cost $${usd.toFixed(4)}${failed ? `, ${failed} failed request(s)` : ''}`);

const out = args.out;
if (out) writeFileSync(out, JSON.stringify({ model, repeats, snapshot: snapshot.capturedAt, runs }, null, 2));
const scopedFailures = runs.filter((r) => r.arm === 'scoped' && r.pass === false).length;
process.exitCode = scopedFailures > 0 || failed > 0 ? 1 : 0;
