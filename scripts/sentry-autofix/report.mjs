#!/usr/bin/env node
// Files one report issue per autofix attempt in the private report repo. The issues double as the attempt
// ledger select.mjs reads. `--reserve` opens the issue before the agent starts and keeps its number in
// <work>/ledger-issue, so an attempt counts against the caps even when the job times out or loses its runner;
// the final call rewrites that issue with the result.
//
//   AUTOFIX_REPORT_TOKEN=... AUTOFIX_REPORT_REPO=owner/name node scripts/sentry-autofix/report.mjs \
//     --short-id WORLDMONITOR-XXX --work /tmp/autofix [--reserve] [--run-url <url>] [--dry-run]
//
// Reads <work>/out/result.json and event.json, <work>/agent-result.json, <work>/patch.diff and
// <work>/verify/verify.json plus its logs. Everything the agent wrote, and everything from the Sentry event, is
// untrusted: it renders inside code fences only, so no @mention, #reference, link or HTML in it goes live.
// The public run log and step summary get the short ID, verdict, verify status and cost, never content.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { isMainModule } from '../lib/main-module.mjs';
import { LEDGER_LABEL, SHORT_ID } from './select.mjs';

export const VERDICTS = Object.freeze(['product_bug', 'already_fixed', 'noise', 'needs_human']);
const CONFIDENCE = ['high', 'medium', 'low'];
const MAX_BODY = 60_000;
const MAX_FIELD = 4_000;
const MAX_PATCH = 30_000;
const MAX_LOG_LINES = 60;

function readJson(path) {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

const text = (value, max = MAX_FIELD) => {
  const raw = typeof value === 'string' ? value : '';
  return raw.length > max ? `${raw.slice(0, max)}…` : raw;
};

/** A code fence longer than any backtick run inside, so the content cannot close it. */
export function fence(content, lang = '') {
  // A loop, not a spread: event text can hold more backtick runs than Math.max takes arguments.
  let longest = 2;
  for (const match of String(content).matchAll(/`+/gu)) longest = Math.max(longest, match[0].length);
  const ticks = '`'.repeat(longest + 1);
  return `${ticks}${lang}\n${String(content).replace(/\n+$/u, '')}\n${ticks}`;
}

/** The agent's report as data, with the verdict forced into the known set. */
export function readResult(raw, shortId) {
  if (!raw || typeof raw !== 'object') return { verdict: 'agent_failed', fields: {} };
  const verdict = VERDICTS.includes(raw.verdict) ? raw.verdict : 'invalid_report';
  return {
    verdict,
    confidence: CONFIDENCE.includes(raw.confidence) ? raw.confidence : 'unknown',
    idMatches: raw.short_id === shortId,
    fields: {
      summary: text(raw.summary),
      root_cause: text(raw.root_cause),
      evidence: Array.isArray(raw.evidence) ? raw.evidence.filter((e) => typeof e === 'string').slice(0, 20).map((e) => text(e, 500)) : [],
      fix: text(raw.fix),
      tests: Array.isArray(raw.tests) ? raw.tests.filter((t) => typeof t === 'string').slice(0, 10).map((t) => text(t, 200)) : [],
      next_step: text(raw.next_step),
    },
  };
}

export function agentStats(raw) {
  if (!raw || typeof raw !== 'object') return { subtype: 'missing', turns: '?', cost: '?' };
  const subtypes = ['success', 'error_max_turns', 'error_max_budget_usd', 'error_during_execution'];
  return {
    subtype: subtypes.includes(raw.subtype) ? raw.subtype : 'unknown',
    turns: Number.isInteger(raw.num_turns) ? raw.num_turns : '?',
    cost: Number.isFinite(raw.total_cost_usd) ? raw.total_cost_usd.toFixed(2) : '?',
  };
}

/** The status the patch earned: only the verify step can call a fix verified. */
export function patchStatus(result, verify, patchText) {
  const hasPatch = /^diff --git /mu.test(patchText);
  if (result.verdict !== 'product_bug') return hasPatch ? 'unexpected_patch' : 'no_patch';
  if (!hasPatch) return 'no_patch';
  return ['verified', 'rejected', 'error'].includes(verify?.status) ? verify.status : 'not_verified';
}

const oneLine = (value, max = 120) => String(value ?? '').replace(/[\s@#<>`[\]]+/gu, ' ').trim().slice(0, max);

export function title(shortId, result, status, event) {
  return `[${shortId}] ${result.verdict} (${status}): ${oneLine(event?.issue?.title ?? event?.title ?? 'unknown issue')}`;
}

function logTail(path) {
  if (!existsSync(path)) return null;
  return readFileSync(path, 'utf8').split('\n').slice(-MAX_LOG_LINES).join('\n');
}

export function body({ shortId, result, stats, status, verify, patchText, event, runUrl, logs = {} }) {
  const f = result.fields;
  const section = (heading, content) => (content ? [`### ${heading}`, fence(content), ''] : []);
  const lines = [
    `Sentry issue: https://elie-habib.sentry.io/issues/?query=${encodeURIComponent(shortId)}`,
    `Agent verdict: **${result.verdict}**, confidence ${result.confidence ?? 'unknown'}${result.idMatches === false ? ' (the report named a different issue)' : ''}`,
    `Patch: **${status}**${verify?.status ? ` (verify stage ${oneLine(verify.stage, 40)})` : ''}`,
    `Agent run: ${stats.subtype}, ${stats.turns} turns, $${stats.cost}${runUrl ? `, ${runUrl}` : ''}`,
    '',
    'Shadow mode: nothing was pushed or changed in Sentry. Mark this issue with your own verdict to score the run.',
    '',
    ...section('Event', event ? [
      `${event.issue?.level ?? ''} ${event.issue?.substatus ?? ''}, ${event.issue?.count ?? '?'} events, ${event.issue?.userCount ?? '?'} users`,
      `first ${event.issue?.firstSeen ?? '?'}, last ${event.issue?.lastSeen ?? '?'}, release ${event.release ?? '?'}`,
      `${event.title ?? ''}`,
      `culprit ${event.culprit ?? ''}`,
    ].join('\n') : ''),
    ...section('Summary', f.summary),
    ...section('Root cause', f.root_cause),
    ...section('Evidence', f.evidence?.join('\n')),
    ...section('Fix', f.fix),
    ...section('Tests', f.tests?.join('\n')),
    ...section('Next step', f.next_step),
    ...section('Verify', verify?.reason ? `${verify.reason}${verify.exits ? `\nexit codes: ${JSON.stringify(verify.exits)}` : ''}` : ''),
  ];
  for (const [name, content] of Object.entries(logs)) {
    if (content) lines.push(`<details><summary>${name} (last ${MAX_LOG_LINES} lines)</summary>`, '', fence(content), '', '</details>', '');
  }
  if (/^diff --git /mu.test(patchText)) {
    const shown = patchText.length > MAX_PATCH ? `${patchText.slice(0, MAX_PATCH)}\n… (truncated)` : patchText;
    lines.push('<details><summary>Patch</summary>', '', fence(shown, 'diff'), '', '</details>');
  }
  const out = lines.join('\n');
  return out.length > MAX_BODY ? `${out.slice(0, MAX_BODY)}\n\n… (truncated)` : out;
}

/** The ledger entry opened before the agent starts; the final call rewrites it. */
export function reservation(shortId, event, runUrl = '') {
  return {
    title: `[${shortId}] in_progress: ${oneLine(event?.issue?.title ?? event?.title ?? 'unknown issue')}`,
    body: `Attempt started${runUrl ? ` in ${runUrl}` : ''}. The run rewrites this issue with its result; if it still says in_progress, the run timed out or lost its runner.`,
    labels: [LEDGER_LABEL, 'verdict:in_progress'],
  };
}

export async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'short-id': { type: 'string' }, work: { type: 'string' }, 'run-url': { type: 'string' },
      'dry-run': { type: 'boolean' }, reserve: { type: 'boolean' },
    },
  });
  const shortId = values['short-id'] ?? '';
  if (!SHORT_ID.test(shortId)) throw new Error('--short-id must be a WORLDMONITOR short ID');
  if (!values.work) throw new Error('--work is required');
  const work = values.work;
  const event = readJson(join(work, 'out/event.json'));
  const ledgerFile = join(work, 'ledger-issue');
  let issue;
  if (values.reserve) {
    issue = reservation(shortId, event, values['run-url']);
  } else {
    const result = readResult(readJson(join(work, 'out/result.json')), shortId);
    const stats = agentStats(readJson(join(work, 'agent-result.json')));
    const verify = readJson(join(work, 'verify/verify.json'));
    const patchText = existsSync(join(work, 'patch.diff')) ? readFileSync(join(work, 'patch.diff'), 'utf8') : '';
    const status = patchStatus(result, verify, patchText);
    const logs = {
      'Red run (new tests on base)': logTail(join(work, 'verify/verify-red.log')),
      'Green run (with the fix)': logTail(join(work, 'verify/verify-green.log')),
      'Related data tests': logTail(join(work, 'verify/verify-related.log')),
    };
    // This issue is the ledger entry, so a body that fails to render still files the verdict and status.
    let rendered;
    try {
      rendered = body({ shortId, result, stats, status, verify, patchText, event, runUrl: values['run-url'], logs });
    } catch (error) {
      rendered = `The report body failed to render (${oneLine(error instanceof Error ? error.message : error)}). Verdict ${result.verdict}, patch ${status}.`;
    }
    issue = {
      title: title(shortId, result, status, event),
      body: rendered,
      labels: [LEDGER_LABEL, `verdict:${result.verdict}`, `patch:${status}`],
    };
    const line = `${shortId}: ${result.verdict}, patch ${status}, agent ${stats.subtype}, $${stats.cost}`;
    console.log(line);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${line}\n`);
  }
  if (values['dry-run']) {
    console.log(JSON.stringify(issue, null, 2));
    return 0;
  }
  const token = process.env.AUTOFIX_REPORT_TOKEN;
  const repo = process.env.AUTOFIX_REPORT_REPO ?? '';
  if (!token) throw new Error('AUTOFIX_REPORT_TOKEN is required');
  if (!/^[\w.-]+\/[\w.-]+$/u.test(repo)) throw new Error('AUTOFIX_REPORT_REPO must be owner/name');
  const reserved = !values.reserve && existsSync(ledgerFile) ? readFileSync(ledgerFile, 'utf8').trim() : '';
  const number = /^\d+$/u.test(reserved) ? reserved : '';
  const response = await fetch(`https://api.github.com/repos/${repo}/issues${number ? `/${number}` : ''}`, {
    method: number ? 'PATCH' : 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'worldmonitor-sentry-autofix',
    },
    body: JSON.stringify(issue),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`${number ? 'Updating' : 'Creating'} the report issue returned HTTP ${response.status}`);
  if (values.reserve) {
    const created = await response.json();
    if (!Number.isInteger(created?.number)) throw new Error('The reserved report issue has no number');
    writeFileSync(ledgerFile, String(created.number));
    console.log(`${shortId}: attempt reserved`);
  }
  return 0;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  main().then((code) => { process.exitCode = code; }, (error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
