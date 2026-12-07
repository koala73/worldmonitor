#!/usr/bin/env node
// Measures what WM Analyst can reach and say for a fixed set of questions
// (#12102). It runs the real context assembly (and in answer mode the real
// prompt and model) against live data, so a change to routing, a dataset
// block or the data router is judged on numbers instead of on a hunch.
//
//   WM_SEED_ENV_FILE=/path/to/.env.local node --import tsx scripts/eval-analyst-battery.mts [options]
//
//   --mode route|answer   route (default): assemble the context and score it.
//                         answer: also ask the answer model, --n times.
//   --n <count>           answers per question in answer mode (default 2).
//   --filter <regex>      only questions whose id matches.
//   --battery <file>      read the questions from this file instead of the
//                         committed battery, to judge a block on a question
//                         the battery does not hold.
//   --root <dir>          the checkout to measure (default: this one). Point
//                         it at an origin/main worktree for the other arm.
//   --baseline-root <dir> a second checkout. Each question is assembled in
//                         both, in alternating order, and the difference in
//                         assembly time is reported as p50 and p90.
//   --answer-model <id>   sets LLM_REASONING_MODEL for answer mode.
//   --out <file>          write one JSON row per question.
//   --pool <count>        questions in flight at once (default 4).
//   --drop-keys <regex>   answer a single-key Redis read of a matching key as
//                         a miss. A dataset block then takes its "did not
//                         load" path (every key dropped) or its partial path
//                         (one key of several), so those can be judged too.
//
// Production Redis is read-only here. Every Upstash request passes a guard
// that forwards read commands and answers a write locally without sending it.
// The guard also answers the data router's own cache key as a miss, so every
// question reaches the routing model and a rerun measures the model again.
//
// The battery is tests/fixtures/analyst-battery.json. Each question has:
//   class      dataset: a phrase list in chat-analyst-datasets.ts covers it.
//              fixed: a block of the standing context covers it.
//              gap: only an MCP tool held the answer when the battery was
//              written (2026-12-07).
//              paraphrase: a gap question reworded. These were written before
//              the router was first measured and no router wording was tuned
//              on them, so their score is the held-out one.
//              control: a question no data tool answers.
//   blocks     dataset blocks that must load for the answer's data to be in
//              the prompt. A gap question without it has no block yet.
//   field      for class fixed: context field -> pattern that must match.
//   pick       tools the data router should pick: any one of them is a hit,
//              and [] means it should pick nothing.
//   tool       the MCP tool that holds the answer.
//   keys       Redis keys an answer judge may read as ground truth.
//   prior      the user's earlier turns, oldest first, for a follow-up
//              question. Route mode only: the battery holds no assistant
//              turns to replay to the answer model.
//
// Reported: data reach (the data a question needs was in the prompt), router
// status counts, pick accuracy per class, false picks on controls, the routing
// model's response time, and prompt size. A block that loaded without one of
// its payloads is reported as partial and does not count as reached. The run
// fails when the router ran for no question at all: a harness that never calls
// it measures nothing. It also fails when any answer came back empty, or when
// the stream broke with an error after text had arrived. A provider that ends
// its stream early without an error is not caught: the stream client reports
// that answer as done (#12121).
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

import { loadEnvFile } from './_seed-utils.mjs';

const { values } = parseArgs({
  options: {
    mode: { type: 'string', default: 'route' },
    n: { type: 'string', default: '2' },
    filter: { type: 'string', default: '' },
    battery: { type: 'string' },
    root: { type: 'string', default: resolve(import.meta.dirname, '..') },
    'baseline-root': { type: 'string' },
    'answer-model': { type: 'string' },
    out: { type: 'string' },
    pool: { type: 'string', default: '4' },
    'drop-keys': { type: 'string' },
  },
});
if (values.mode !== 'route' && values.mode !== 'answer') throw new Error('--mode must be route or answer');
// `--n 0` or `--pool 0` would run nothing and still exit 0.
function wholeNumberOption(name: 'n' | 'pool'): number {
  const value = Number(values[name]);
  if (!Number.isInteger(value) || value < 1) throw new Error(`--${name} must be a whole number, 1 or more`);
  return value;
}
const answersPerQuestion = wholeNumberOption('n');
const poolSize = wholeNumberOption('pool');

loadEnvFile(import.meta.url);
if (values['answer-model']) process.env.LLM_REASONING_MODEL = values['answer-model'];
// A local run must not take the deployment key prefix of a Vercel build.
delete process.env.VERCEL_ENV;

const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;
if (!redisUrl || !redisToken) throw new Error('UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN are required (set WM_SEED_ENV_FILE)');

// ── Read-only Redis guard ────────────────────────────────────────────────────

const READ_COMMANDS = new Set(['GET', 'MGET', 'SMEMBERS', 'SISMEMBER', 'ZRANGE', 'ZREVRANGE', 'ZRANGEBYSCORE', 'ZREVRANGEBYSCORE', 'ZSCORE', 'ZCARD', 'HGET', 'HGETALL', 'HMGET', 'EXISTS', 'TTL', 'PTTL', 'LRANGE', 'LLEN', 'SCARD', 'STRLEN', 'TYPE']);
const ROUTE_CACHE_MARK = 'chat-analyst:data-route:';
const ROUTER_PROMPT_MARK = 'You route a question to World Monitor data tools';
const dropKeys = values['drop-keys'] ? new RegExp(values['drop-keys']) : null;
let droppedReads = 0;
const realFetch = globalThis.fetch;
let blockedWrites = 0;
const routerCallMs: number[] = [];
// Set while the baseline checkout assembles a context. A baseline that has a
// router of its own must not add its calls to the measured checkout's timings.
const baselineCall = new AsyncLocalStorage<boolean>();

function localReply(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  const bodyText = async () => String(init?.body ?? (input instanceof Request ? await input.clone().text() : ''));
  if (url.startsWith(redisUrl)) {
    const path = url.slice(redisUrl.length);
    if (path.startsWith('/get/')) {
      const key = decodeURIComponent(path.slice('/get/'.length));
      if (dropKeys?.test(key)) {
        droppedReads += 1;
        return localReply({ result: null });
      }
      return key.includes(ROUTE_CACHE_MARK) ? localReply({ result: null }) : realFetch(input, init);
    }
    if (path === '' || path === '/' || path.startsWith('/pipeline')) {
      const parsed = JSON.parse((await bodyText()) || '[]');
      const commands: unknown[][] = Array.isArray(parsed[0]) ? parsed : [parsed];
      const readOnly = commands.every((c) => READ_COMMANDS.has(String(c[0]).toUpperCase()));
      if (readOnly && !JSON.stringify(commands).includes(ROUTE_CACHE_MARK)) return realFetch(input, init);
      if (!readOnly) blockedWrites += 1;
      // A quota INCR answers 1 so a quota-gated read path still runs.
      const replies = commands.map((c) => ({ result: /^(INCR|EXPIRE|DECR)$/i.test(String(c[0])) ? 1 : null }));
      return localReply(Array.isArray(parsed[0]) ? replies : replies[0]);
    }
    blockedWrites += 1;
    return localReply({ result: null });
  }
  if (init?.method === 'POST' && typeof init.body === 'string' && init.body.includes(ROUTER_PROMPT_MARK)) {
    const started = Date.now();
    try {
      return await realFetch(input, init);
    } finally {
      if (!baselineCall.getStore()) routerCallMs.push(Date.now() - started);
    }
  }
  return realFetch(input, init);
}) as typeof fetch;

// ── The code under test ──────────────────────────────────────────────────────

interface Arm {
  root: string;
  assemble: (geo: undefined, focus: string, query: string, turn: string, options: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

async function loadArm(root: string): Promise<Arm> {
  const mod = await import(pathToFileURL(resolve(root, 'server/worldmonitor/intelligence/v1/chat-analyst-context.ts')).href);
  return { root, assemble: mod.assembleAnalystContext };
}

const arm = await loadArm(values.root!);
const baseline = values['baseline-root'] ? await loadArm(values['baseline-root']) : null;
const at = (file: string) => pathToFileURL(resolve(values.root!, file)).href;
const promptMod = await import(at('server/worldmonitor/intelligence/v1/chat-analyst-prompt.ts'));
const actionsMod = await import(at('server/worldmonitor/intelligence/v1/chat-analyst-actions.ts'));
const helpMod = await import(at('server/worldmonitor/intelligence/v1/chat-analyst-product-help.ts'));
const styleMod = await import(at('server/worldmonitor/intelligence/v1/chat-analyst-reply-style.ts'));
const llmMod = await import(at('server/_shared/llm.ts'));

interface Question {
  id: string;
  q: string;
  class: 'dataset' | 'fixed' | 'gap' | 'paraphrase' | 'control';
  blocks?: string[];
  field?: Record<string, string>;
  pick?: string[];
  tool?: string;
  keys: string[];
  prior?: string[];
}

const batteryFile = values.battery ? resolve(values.battery) : new URL('../tests/fixtures/analyst-battery.json', import.meta.url);
const battery: Question[] = JSON.parse(readFileSync(batteryFile, 'utf8')).questions;
const questions = battery.filter((item) => !values.filter || new RegExp(values.filter).test(item.id));
if (questions.length === 0) throw new Error('--filter matched no question');
if (values.mode === 'answer' && questions.some((item) => item.prior?.length)) throw new Error('a question with prior turns can be routed, not answered');

function assemble(target: Arm, item: Question): Promise<Record<string, unknown>> {
  // The edge route passes the current turn followed by the one before it.
  const previous = item.prior?.[item.prior.length - 1];
  // It always passes a routing decision too; without one the data router,
  // the translation and the history retrieval all stay off.
  return target.assemble(undefined, 'all', previous ? `${item.q} ${previous}` : item.q, item.q, {
    routingDecisionPromise: Promise.resolve({ kind: 'default' }),
    stockTechnicalsQuotaUserId: 'analyst-battery',
    ...(item.prior?.length ? { priorUserTurns: item.prior } : {}),
  });
}

function fieldHit(context: Record<string, unknown>, spec: Record<string, string>): boolean {
  return Object.entries(spec).every(([fields, pattern]) => {
    const re = new RegExp(pattern.replace('(?i)', ''), pattern.startsWith('(?i)') ? 'i' : '');
    return fields.split('|').some((field) => typeof context[field] === 'string' && re.test(context[field] as string));
  });
}

async function keyLength(key: string): Promise<number | null> {
  try {
    const res = await realFetch(`${redisUrl}/get/${encodeURIComponent(key)}`, { headers: { Authorization: `Bearer ${redisToken}` } });
    const { result } = (await res.json()) as { result: string | null };
    return result ? result.length : null;
  } catch {
    return null;
  }
}

let cutOffAnswers = 0;

async function ask(messages: Array<{ role: string; content: string }>, question: string): Promise<string> {
  const stream = llmMod.callLlmReasoningStream({
    messages,
    maxTokens: styleMod.analystMaxTokens(question),
    enableReasoning: false,
    temperature: 0.35,
    timeoutMs: 25_000,
    stage: 'chat-analyst',
  });
  let text = '';
  let done = false;
  for (const line of (await new Response(stream).text()).split('\n')) {
    if (!line.startsWith('data: ')) continue;
    try {
      const event = JSON.parse(line.slice(6));
      if (typeof event.delta === 'string') text += event.delta;
      if (event.done === true) done = true;
    } catch {
      // A keep-alive or a partial frame carries no answer text.
    }
  }
  // The stream closes without `done` when a read fails after text arrived. The text is kept for reading, and the run fails.
  // An early close with no error still ends in `done` (#12121), so this does not catch every cut-off answer.
  if (text.trim() && !done) cutOffAnswers += 1;
  return text;
}

// ── Run ──────────────────────────────────────────────────────────────────────

type Row = Record<string, unknown> & { id: string; class: Question['class']; reach: boolean | null; pickHit: boolean | null; picked: string[]; routerStatus: string };
const out: Row[] = [];
let cursor = 0;

async function worker(): Promise<void> {
  while (cursor < questions.length) {
    const index = cursor;
    cursor += 1;
    const item = questions[index]!;
    // Alternating order: whichever arm runs second reads warmer connections.
    const baselineFirst = baseline !== null && index % 2 === 0;
    let baselineMs: number | null = null;
    const timeBaseline = async () => {
      const started = Date.now();
      await baselineCall.run(true, () => assemble(baseline!, item));
      baselineMs = Date.now() - started;
    };
    if (baselineFirst) await timeBaseline();
    const started = Date.now();
    const context = await assemble(arm, item);
    const contextMs = Date.now() - started;
    if (baseline && !baselineFirst) await timeBaseline();

    const blocks = ((context.datasetBlocks ?? []) as Array<{ id: string; loaded: boolean; text?: string }>);
    // The loader opens a block with this notice when one of its payloads failed and the rest built a section.
    const partial = blocks.filter((b) => b.loaded && b.text?.includes('Not loaded for this answer:')).map((b) => b.id);
    const loaded = blocks.filter((b) => b.loaded && !partial.includes(b.id)).map((b) => b.id);
    const route = context.dataRoute as { status: string; picks: Array<{ tool: string; datasets: string[] }> } | undefined;
    const picked = route?.picks.map((p) => p.tool) ?? [];
    const reach = item.blocks ? item.blocks.every((id) => loaded.includes(id))
      : item.field ? fieldHit(context, item.field)
        : item.class === 'gap' ? false : null;
    const ran = route?.status === 'picked' || route?.status === 'cached';
    const pickHit = !item.pick || !ran ? null : item.pick.length === 0 ? picked.length === 0 : item.pick.some((tool) => picked.includes(tool));

    const topic = helpMod.resolveProductHelpTopic(item.q, '');
    const messages = promptMod.buildAnalystMessages({
      context,
      domainFocus: 'all',
      history: [],
      query: item.q,
      productHelp: topic ? helpMod.buildProductHelpContext(topic) : undefined,
      actions: actionsMod.buildActionEvents(item.q),
    }) as Array<{ role: string; content: string }>;
    const userTurn = messages[messages.length - 1]!.content;
    const row: Row = {
      id: item.id,
      q: item.q,
      class: item.class,
      // `cls`, `expect`, `routed` and `truth` are the names an answer judge reads.
      cls: item.class,
      expect: item.blocks ?? item.field ?? item.tool ?? item.pick ?? null,
      reach,
      routed: reach,
      blocks: blocks.map((b) => `${b.id}${!b.loaded ? '(failed)' : partial.includes(b.id) ? '(partial)' : ''}`),
      routerStatus: route?.status ?? 'absent',
      picks: route?.picks ?? [],
      picked,
      pickHit,
      contextMs,
      baselineMs,
      promptChars: messages.reduce((sum, m) => sum + m.content.length, 0),
      sources: context.activeSources,
    };
    if (values.mode === 'answer') {
      row.truth = Object.fromEntries(await Promise.all(item.keys.map(async (key) => [key, await keyLength(key)] as const)));
      row.userTurn = userTurn;
      const answers: string[] = [];
      for (let i = 0; i < answersPerQuestion; i += 1) answers.push(await ask(messages, item.q));
      row.answers = answers;
    }
    out.push(row);
    console.log(`${item.id} reach=${reach} router=${row.routerStatus} picks=${picked.join(',') || '-'} blocks=${(row.blocks as string[]).join(',') || '-'} ${contextMs}ms`);
  }
}

await Promise.all(Array.from({ length: poolSize }, worker));
out.sort((a, b) => questions.findIndex((q) => q.id === a.id) - questions.findIndex((q) => q.id === b.id));

// ── Report ───────────────────────────────────────────────────────────────────

function quantile(samples: readonly number[], q: number): number | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
}

const ratio = (hits: number, total: number) => `${hits} of ${total}${total ? ` (${Math.round((hits / total) * 100)}%)` : ''}`;
const inClass = (...classes: Array<Question['class']>) => out.filter((row) => classes.includes(row.class));
const statuses = new Map<string, number>();
for (const row of out) statuses.set(row.routerStatus, (statuses.get(row.routerStatus) ?? 0) + 1);

console.log(`\nChecked out at ${values.root}. ${out.length} questions, mode ${values.mode}.`);
const core = inClass('dataset', 'fixed', 'gap');
console.log(`Data reach, battery (dataset, fixed, gap): ${ratio(core.filter((r) => r.reach === true).length, core.length)}`);
for (const cls of ['dataset', 'fixed', 'gap', 'paraphrase'] as const) {
  const scored = inClass(cls).filter((r) => r.reach !== null);
  if (scored.length) console.log(`  ${cls}: ${ratio(scored.filter((r) => r.reach === true).length, scored.length)}`);
}
const partialRows = out.filter((r) => (r.blocks as string[]).some((b) => b.endsWith('(partial)')));
if (partialRows.length) console.log(`Blocks loaded with a part missing, not counted as reached: ${partialRows.map((r) => `${r.id} ${(r.blocks as string[]).filter((b) => b.endsWith('(partial)')).join(',')}`).join('; ')}`);
console.log(`Router status: ${[...statuses.entries()].map(([status, count]) => `${status} ${count}`).join(', ')}`);
for (const cls of ['dataset', 'gap', 'paraphrase'] as const) {
  const scored = inClass(cls).filter((r) => r.pickHit !== null);
  if (scored.length) console.log(`Pick accuracy, ${cls}: ${ratio(scored.filter((r) => r.pickHit === true).length, scored.length)}`);
}
const controls = inClass('control').filter((r) => r.pickHit !== null);
if (controls.length) console.log(`False picks on controls: ${ratio(controls.filter((r) => r.pickHit === false).length, controls.length)}`);
const unreachable = inClass('gap').filter((r) => !battery.find((q) => q.id === r.id)?.blocks);
if (unreachable.length) console.log(`Gap questions with no block yet where the router still picked a tool: ${ratio(unreachable.filter((r) => r.picked.length > 0).length, unreachable.length)}`);
const misses = out.filter((r) => r.pickHit === false || (r.reach === false && battery.find((q) => q.id === r.id)?.blocks));
for (const row of misses) console.log(`  miss ${row.id}: picked ${row.picked.join(',') || 'nothing'}, blocks ${(row.blocks as string[]).join(',') || 'none'}`);
if (routerCallMs.length) console.log(`Routing model response time: p50 ${quantile(routerCallMs, 0.5)} ms, p90 ${quantile(routerCallMs, 0.9)} ms (${routerCallMs.length} calls)`);
const contextMs = out.map((r) => r.contextMs as number);
console.log(`Context assembly: p50 ${quantile(contextMs, 0.5)} ms, p90 ${quantile(contextMs, 0.9)} ms`);
if (baseline) {
  const deltas = out.filter((r) => typeof r.baselineMs === 'number').map((r) => (r.contextMs as number) - (r.baselineMs as number));
  const baseMs = out.filter((r) => typeof r.baselineMs === 'number').map((r) => r.baselineMs as number);
  console.log(`Baseline assembly (${baseline.root}): p50 ${quantile(baseMs, 0.5)} ms, p90 ${quantile(baseMs, 0.9)} ms`);
  console.log(`Added per question against the baseline: p50 ${quantile(deltas, 0.5)} ms, p90 ${quantile(deltas, 0.9)} ms`);
}
const promptChars = out.map((r) => r.promptChars as number);
console.log(`Prompt size: p50 ${quantile(promptChars, 0.5)} chars, max ${Math.max(...promptChars)} chars`);
console.log(`Redis writes answered locally and not sent: ${blockedWrites}`);
if (dropKeys) console.log(`Redis reads answered as a miss by --drop-keys: ${droppedReads}`);

if (values.out) writeFileSync(values.out, `${JSON.stringify(out, null, 2)}\n`);

// A provider the health probe marks unreachable is skipped for a minute, and a
// skipped answer returns at once, so one failed probe can empty the rest of a run.
const emptyAnswers = out.reduce((sum, r) => sum + ((r.answers as string[] | undefined) ?? []).filter((a) => !a.trim()).length, 0);
if (emptyAnswers > 0) {
  console.error(`${emptyAnswers} answers came back empty. The answer model was unreachable for part of this run: rerun before scoring it.`);
  process.exit(1);
}
if (cutOffAnswers > 0) {
  console.error(`${cutOffAnswers} answers broke off on a stream error. Their text is kept in the output: rerun before scoring it.`);
  process.exit(1);
}
const routerRan = out.some((r) => r.routerStatus === 'picked' || r.routerStatus === 'cached');
const routerPresent = out.some((r) => r.routerStatus !== 'absent');
if (routerPresent && !routerRan) {
  console.error('The data router ran for no question. Check the LLM provider credentials before reading any number above.');
  process.exit(1);
}
process.exit(0);
