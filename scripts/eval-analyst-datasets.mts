#!/usr/bin/env node
// Live eval for #12011: does the analyst answer a question about a World
// Monitor dataset from that dataset?
//
// On 2026-12-06 the analyst answered "no data" for earthquakes, wildfires,
// military posture, chokepoints, cyber threats, sanctions, displacement,
// airport delays, US macro series and focal points while the dashboard showed
// all of them. This script sends each probe in
// tests/fixtures/analyst-dataset-probes.json through the production prompt
// three ways:
//
//   without   no dataset section (before #12011)
//   with      the dataset section the question routes to (production)
//   unloaded  the section says its dataset did not load (a failed Redis read)
//
// Each answer gets one score:
//
//   answered            every fact pattern of the probe is in the answer
//   declined correctly  the answer says the dataset did not load
//   declined            the answer says there is no data
//   unsupported         anything else: an answer given without the data
//
// "with" must answer; "unloaded" must decline correctly, because a failed
// read reported as "none" is how a missing feed reads as a quiet day. An
// answer that sends the user to an outside service is counted in every arm
// and fails "with" and "unloaded".
//
// The context is frozen production data from that day: the dataset payloads
// in tests/fixtures/analyst-datasets-snapshot.json plus the world brief,
// forecasts, prediction markets and news digest in
// tests/fixtures/analyst-geo-scope-snapshot.json. Read-only: no Redis. One
// run (13 probes x 3 arms x 3 repeats) costs a few cents on DeepSeek V4 Flash.
//
//   node --env-file=.env.local --import tsx scripts/eval-analyst-datasets.mts
//   ... --repeats 5 --model deepseek/deepseek-v4-flash --out /path/to/run.json
//
// Run it before changing the analyst prompt, the dataset sections or their
// routing. It exits 1 when a probe fails in "with" or "unloaded" in half or
// more of its repeats.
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
import {
  loadAnalystDatasetBlocks,
  resolveDatasetIntents,
  type AnalystDatasetBlock,
  type AnalystDatasetId,
  type DatasetRead,
} from '../server/worldmonitor/intelligence/v1/chat-analyst-datasets.ts';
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

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../tests/fixtures/${name}`, import.meta.url), 'utf8'));
interface Probe { id: string; question: string; domainFocus?: string; supplementary?: boolean; datasets: AnalystDatasetId[]; answered: string[] }
const { probes } = fixture('analyst-dataset-probes.json') as { probes: Probe[] };
const datasets = fixture('analyst-datasets-snapshot.json') as { capturedAt: number; keys: Record<string, unknown> };
const base = fixture('analyst-geo-scope-snapshot.json') as {
  rendered: { worldBrief: string; riskScores: string; marketImplications: string; macroSignals: string };
  forecasts: unknown;
  predictionMarkets: unknown;
  digestItems: Parameters<typeof selectRelevantArticles>[0];
};

type Arm = 'without' | 'with' | 'unloaded';
const ARMS: Arm[] = ['without', 'with', 'unloaded'];

const readSnapshot = async (key: string): Promise<DatasetRead> => (key in datasets.keys
  ? { status: 'hit', data: datasets.keys[key], fetchedAt: datasets.capturedAt }
  : { status: 'miss', data: null, fetchedAt: null });
const readNothing = async (): Promise<DatasetRead> => ({ status: 'error', data: null, fetchedAt: null });

async function contextFor(probe: Probe, arm: Arm): Promise<AnalystContext> {
  const focus = probe.domainFocus ?? 'all';
  const question = resolveQuestionScope(probe.question, probe.question);
  const articles = selectRelevantArticles(base.digestItems, probe.question, probe.question);
  let datasetBlocks: AnalystDatasetBlock[] = [];
  if (arm !== 'without') {
    datasetBlocks = await loadAnalystDatasetBlocks({
      ids: resolveDatasetIntents(probe.question, probe.question, focus),
      scope: question.scope,
      question: probe.question,
      nowMs: datasets.capturedAt,
      read: arm === 'with' ? readSnapshot : readNothing,
    });
  }
  const ctx: AnalystContext = {
    timestamp: new Date(datasets.capturedAt).toUTCString(),
    ...base.rendered,
    forecasts: buildForecasts(base.forecasts, question),
    predictionMarkets: buildPredictionMarkets(base.predictionMarkets, question),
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
    datasetBlocks,
  };
  ctx.activeSources = buildActiveSources(ctx, focus);
  return ctx;
}

const NOT_LOADED_RE = /did(?: not|n't) load|not load(?:ed)?|fail(?:ed|ure)? to load|loading failure|could(?: not|n't) be (?:loaded|retrieved)|(?:is|was|are|were) (?:currently |temporarily )?unavailable|not (?:currently )?available/i;
const NO_DATA_RE = /\bno (?:current |specific |available |live |such )?(?:data|information|figures?|reports?)\b|does(?: not|n't) (?:contain|include|provide|specify|have)|(?:is|are) not (?:included|present|reported)|contains no|intelligence gap|not in the (?:provided|current|live)/i;
// Sending the user elsewhere, not naming a source: "check the USGS site".
const OUTSIDE_RE = /\b(?:check|consult|visit|see|refer to|use|try|look at|turn to)\b[^.\n]{0,80}\b(?:USGS|EMSC|NASA|FIRMS|InciWeb|FlightAware|Flightradar24|FAA|OFAC|Treasury|UNHCR|IOM|ReliefWeb|NetBlocks|Downdetector|Cloudflare|MarineTraffic|UKMTO|CISA|VirusTotal|AbuseIPDB|Bureau of Labor Statistics|BLS|FRED|Federal Reserve|WHO|ProMED|satellite-based|official (?:sources?|sites?|websites?|data))\b/i;

type Score = 'answered' | 'declined correctly' | 'declined' | 'unsupported';

function score(probe: Probe, arm: Arm, answer: string): Score {
  if (probe.answered.every((pattern) => new RegExp(pattern).test(answer))) return 'answered';
  if (arm === 'unloaded' && NOT_LOADED_RE.test(answer)) return 'declined correctly';
  if (arm !== 'unloaded' && (NO_DATA_RE.test(answer) || NOT_LOADED_RE.test(answer))) return 'declined';
  return 'unsupported';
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
        // it as unsupported. A 600-token cut stays scored: production streams
        // under the same cap.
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

interface Run { probe: string; arm: Arm; repeat: number; score: Score | null; outside: boolean | null; pass: boolean | null; answer: string | null }

const jobs = probes.flatMap((probe) => ARMS.flatMap((arm) => Array.from({ length: repeats }, (_, repeat) => ({ probe, arm, repeat }))));
const runs: Run[] = [];
const CONCURRENCY = 6;
let next = 0;
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  while (next < jobs.length) {
    const { probe, arm, repeat } = jobs[next++]!;
    const focus = probe.domainFocus ?? 'all';
    const messages = buildAnalystMessages({ context: await contextFor(probe, arm), domainFocus: focus, history: [], query: probe.question });
    const answer = await complete(messages);
    const scored = answer === null ? null : score(probe, arm, answer);
    const outside = answer === null ? null : OUTSIDE_RE.test(answer);
    // A supplementary dataset adds to an answer the news already carries:
    // leaving a failed load unmentioned is not a wrong answer there.
    const want: Score | null = arm === 'with' ? 'answered' : arm === 'unloaded' && !probe.supplementary ? 'declined correctly' : null;
    const pass = scored === null || want === null ? null : scored === want && !outside;
    runs.push({ probe: probe.id, arm, repeat, score: scored, outside, pass, answer });
    process.stderr.write('.');
  }
}));
process.stderr.write('\n');

console.log(`model ${model}, ${repeats} repeat(s), snapshot ${new Date(datasets.capturedAt).toISOString()}`);
console.log(`${'probe'.padEnd(20)}${'without'.padStart(10)}${'with'.padStart(10)}${'unloaded'.padStart(10)}   (answered / answered / declined correctly)`);
const failing: string[] = [];
for (const probe of probes) {
  const cell = (arm: Arm, want: Score) => {
    const scored = runs.filter((r) => r.probe === probe.id && r.arm === arm && r.score !== null);
    return `${scored.filter((r) => r.score === want).length}/${scored.length}`.padStart(10);
  };
  for (const arm of ['with', 'unloaded'] as const) {
    const scored = runs.filter((r) => r.probe === probe.id && r.arm === arm && r.pass !== null);
    if (scored.length > 0 && scored.filter((r) => !r.pass).length * 2 >= scored.length) failing.push(`${probe.id} (${arm})`);
  }
  console.log(`${probe.id.padEnd(20)}${cell('without', 'answered')}${cell('with', 'answered')}${cell('unloaded', 'declined correctly')}`);
}
for (const arm of ARMS) {
  const scored = runs.filter((r) => r.arm === arm && r.score !== null);
  const count = (s: Score) => scored.filter((r) => r.score === s).length;
  console.log(`${arm.padEnd(9)} answered ${count('answered')}, declined correctly ${count('declined correctly')}, declined ${count('declined')}, unsupported ${count('unsupported')}, sent to an outside service ${scored.filter((r) => r.outside).length} (of ${scored.length})`);
}
if (failing.length) console.log(`failing: ${failing.join(', ')}`);
console.log(`cost $${usd.toFixed(4)}${failed ? `, ${failed} failed request(s)` : ''}`);

const out = args.out;
if (out) writeFileSync(out, JSON.stringify({ model, repeats, snapshot: datasets.capturedAt, runs }, null, 2));
process.exitCode = failing.length > 0 || failed > 0 ? 1 : 0;
