#!/usr/bin/env node
// Picks the Sentry issues the hourly autofix agent triages, and fetches the event it reads.
//
//   node scripts/sentry-autofix/select.mjs select --out <file>     # writes the candidate list
//   node scripts/sentry-autofix/select.mjs resolve <short-id> --out <file>  # a manual run naming one issue
//   node scripts/sentry-autofix/select.mjs event <issue-id> --out <file>
//
// `select` needs SENTRY_AUTH_TOKEN (a sntryu_ user token with event:read), AUTOFIX_REPORT_TOKEN and
// AUTOFIX_REPORT_REPO (the private repo that holds one report issue per attempt, which doubles as the
// attempt ledger). `event` needs SENTRY_AUTH_TOKEN only.
//
// The rule comes from the 2026-11-20..12-04 board: about four new error issues a day, most of them the
// dashboard's "Health source incident" reports, which describe a stale seeder, not a code defect, and have
// their own pipeline. Error and fatal issues are taken when new, regressed or escalating; a warning only when
// it regresses or escalates. Volume is no filter: WORLDMONITOR-1HP (an iOS 15 SyntaxError that broke the
// breaking-news alerts) had one event from one user.
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { isMainModule } from '../lib/main-module.mjs';

const SENTRY_API = 'https://us.sentry.io/api/0';
const SENTRY_ORG = 'elie-habib';
const SENTRY_PROJECT = 'worldmonitor';
const REQUEST_TIMEOUT_MS = 30_000;
const DAY_MS = 86_400_000;

export const SHORT_ID = /^WORLDMONITOR-[A-Z0-9]{1,8}$/;
export const LEDGER_LABEL = 'sentry-autofix';
export const EXCLUDED_TITLE_PREFIXES = Object.freeze(['Error: Health source incident:']);
export const DEFAULTS = Object.freeze({ maxPerRun: 2, maxPerDay: 6, retryAfterDays: 7 });

const NEW_OR_WORSE = new Set(['new', 'regressed', 'escalating']);
const WORSE = new Set(['regressed', 'escalating']);
const SEVERE = new Set(['error', 'fatal']);

/** Whether an issue row from the Sentry issues list is worth an agent run. */
export function isCandidate(issue) {
  if (!issue || typeof issue !== 'object') return false;
  if (!SHORT_ID.test(String(issue.shortId ?? ''))) return false;
  if (!/^\d+$/.test(String(issue.id ?? ''))) return false;
  if (issue.status !== 'unresolved' || issue.issueCategory !== 'error') return false;
  const title = String(issue.title ?? '');
  if (EXCLUDED_TITLE_PREFIXES.some((prefix) => title.startsWith(prefix))) return false;
  if (SEVERE.has(issue.level)) return NEW_OR_WORSE.has(issue.substatus);
  if (issue.level === 'warning') return WORSE.has(issue.substatus);
  return false;
}

/** "[WORLDMONITOR-1HP] ..." report titles in the ledger repo, as attempts. */
export function attemptsFromLedger(ledgerIssues) {
  if (!Array.isArray(ledgerIssues)) throw new Error('Expected the ledger issue list to be an array');
  return ledgerIssues.flatMap((issue) => {
    const match = /^\[(WORLDMONITOR-[A-Z0-9]{1,8})\]/.exec(String(issue?.title ?? ''));
    const at = Date.parse(issue?.created_at ?? '');
    return match && Number.isFinite(at) ? [{ shortId: match[1], at }] : [];
  });
}

const rank = (issue) => [
  SEVERE.has(issue.level) ? 0 : 1,
  WORSE.has(issue.substatus) ? 0 : 1,
  -Number(issue.userCount || 0),
  -Date.parse(issue.lastSeen || 0),
];

function byRank(a, b) {
  const ra = rank(a);
  const rb = rank(b);
  for (let i = 0; i < ra.length; i += 1) if (ra[i] !== rb[i]) return ra[i] - rb[i];
  return 0;
}

/**
 * The issues to triage this run. Every attempt in the last day counts against the daily cap, including one
 * whose agent crashed, so a poison issue cannot be retried hourly; an issue attempted within retryAfterDays is
 * skipped whatever its outcome was.
 */
export function selectCandidates(issues, attempts, { now = Date.now(), ...limits } = {}) {
  if (!Array.isArray(issues)) {
    throw new Error('Expected an array of Sentry issues; an error body coerced to [] would read as a quiet board');
  }
  const { maxPerRun, maxPerDay, retryAfterDays } = { ...DEFAULTS, ...limits };
  const usedToday = attempts.filter((attempt) => now - attempt.at < DAY_MS).length;
  const budget = Math.max(0, Math.min(maxPerRun, maxPerDay - usedToday));
  const recent = new Set(attempts.filter((attempt) => now - attempt.at < retryAfterDays * DAY_MS).map((a) => a.shortId));
  const eligible = issues.filter((issue) => isCandidate(issue) && !recent.has(issue.shortId)).sort(byRank);
  return {
    usedToday,
    budget,
    eligible: eligible.length,
    candidates: eligible.slice(0, budget).map((issue) => ({
      shortId: issue.shortId,
      id: String(issue.id),
      level: issue.level,
      substatus: issue.substatus,
    })),
  };
}

const KEPT_TAGS = new Set([
  'environment', 'runtime', 'browser', 'browser.name', 'os', 'os.name', 'device', 'level', 'handled', 'mechanism',
  'transaction', 'url', 'kind', 'route', 'rpc', 'tool', 'surface', 'downstream_violation_fields',
]);
const MAX_FRAMES = 40;
const MAX_BREADCRUMBS = 30;
const MAX_TEXT = 2_000;

const clip = (value, max = MAX_TEXT) => {
  const text = typeof value === 'string' ? value : value == null ? '' : String(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

// Query strings can carry keys and tokens, so URLs keep their origin and path only.
const stripQuery = (url) => clip(String(url ?? '').split(/[?#]/u)[0], 500);
// The same for any URL inside free text (frame filenames, breadcrumb messages, exception values).
const stripQueries = (text) => String(text ?? '').replace(/([a-z][a-z0-9+.-]*:\/\/[^\s?#"'<>]*)[?#][^\s"'<>]*/giu, '$1');

function frame(f) {
  return {
    filename: clip(stripQueries(f?.filename), 300),
    absPath: stripQuery(f?.absPath),
    function: clip(f?.function, 200),
    lineNo: Number.isInteger(f?.lineNo) ? f.lineNo : null,
    colNo: Number.isInteger(f?.colNo) ? f.colNo : null,
    inApp: f?.inApp === true,
    context: Array.isArray(f?.context) ? f.context.slice(0, 11).map((line) => [line?.[0], clip(line?.[1], 300)]) : [],
  };
}

/**
 * The parts of a Sentry event the agent needs, with the user, request bodies, cookies, breadcrumb data and
 * query strings dropped. Everything kept is still attacker-controllable text, and the prompt says so.
 */
export function trimEvent(event, issue = {}) {
  if (!event || typeof event !== 'object' || !Array.isArray(event.entries)) {
    throw new Error('Expected a Sentry event with an entries array');
  }
  const entry = (type) => event.entries.find((e) => e?.type === type)?.data;
  const exceptions = (entry('exception')?.values ?? []).map((value) => ({
    type: clip(value?.type, 200),
    value: clip(stripQueries(value?.value)),
    mechanism: value?.mechanism ? { type: clip(value.mechanism.type, 100), handled: value.mechanism.handled ?? null } : null,
    frames: (value?.stacktrace?.frames ?? []).slice(-MAX_FRAMES).map(frame),
  }));
  const breadcrumbs = (entry('breadcrumbs')?.values ?? []).slice(-MAX_BREADCRUMBS).map((crumb) => ({
    timestamp: clip(crumb?.timestamp, 40),
    category: clip(crumb?.category, 100),
    level: clip(crumb?.level, 20),
    message: clip(stripQueries(crumb?.message), 500),
  }));
  const request = entry('request');
  return {
    issue: {
      shortId: clip(issue.shortId, 40),
      title: clip(stripQueries(issue.title), 500),
      level: clip(issue.level, 20),
      substatus: clip(issue.substatus, 40),
      count: Number(issue.count) || 0,
      userCount: Number(issue.userCount) || 0,
      firstSeen: clip(issue.firstSeen, 40),
      lastSeen: clip(issue.lastSeen, 40),
    },
    eventID: clip(event.eventID, 64),
    dateCreated: clip(event.dateCreated, 40),
    release: clip(event.release?.version ?? event.release, 80),
    platform: clip(event.platform, 40),
    title: clip(stripQueries(event.title), 500),
    culprit: clip(stripQueries(event.culprit), 500),
    message: clip(stripQueries(event.message)),
    tags: (event.tags ?? []).filter((tag) => KEPT_TAGS.has(tag?.key)).map((tag) => ({
      key: tag.key,
      value: tag.key === 'url' ? stripQuery(tag.value) : clip(tag.value, 300),
    })),
    exceptions,
    breadcrumbs,
    requestUrl: request?.url ? stripQuery(request.url) : null,
  };
}

async function getJson(url, token, label) {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'User-Agent': 'worldmonitor-sentry-autofix' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    const hint = response.status === 403 && label.startsWith('Sentry')
      ? ' A sntrys_ release-upload token returns 403 here; use a sntryu_ user token with event:read.'
      : '';
    throw new Error(`${label} returned HTTP ${response.status}.${hint}`);
  }
  return response.json();
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

export async function fetchIssues(token) {
  const query = 'is:unresolved issue.category:error substatus:[new,regressed,escalating]';
  const url = `${SENTRY_API}/projects/${SENTRY_ORG}/${SENTRY_PROJECT}/issues/?${new URLSearchParams({
    query, sort: 'date', limit: '100', statsPeriod: '',
  })}`;
  return getJson(url, token, 'Sentry issues list');
}

export async function fetchLedger(token, repo, now = Date.now()) {
  if (!/^[\w.-]+\/[\w.-]+$/u.test(repo)) throw new Error('AUTOFIX_REPORT_REPO must be owner/name');
  const since = new Date(now - DEFAULTS.retryAfterDays * DAY_MS).toISOString();
  const all = [];
  for (let page = 1; page <= 10; page += 1) {
    const url = `https://api.github.com/repos/${repo}/issues?${new URLSearchParams({
      labels: LEDGER_LABEL, state: 'all', since, per_page: '100', page: String(page),
    })}`;
    const rows = await getJson(url, token, 'GitHub ledger list');
    if (!Array.isArray(rows)) throw new Error('GitHub ledger list did not return an array');
    all.push(...rows);
    if (rows.length < 100) break;
  }
  return all;
}

export async function main(argv = process.argv.slice(2)) {
  const { positionals, values } = parseArgs({ args: argv, allowPositionals: true, options: { out: { type: 'string' } } });
  const [command, issueId] = positionals;
  if (!values.out) throw new Error('--out <file> is required');
  const sentryToken = requireEnv('SENTRY_AUTH_TOKEN');
  if (command === 'select') {
    const [issues, ledger] = await Promise.all([
      fetchIssues(sentryToken),
      fetchLedger(requireEnv('AUTOFIX_REPORT_TOKEN'), requireEnv('AUTOFIX_REPORT_REPO')),
    ]);
    const limits = {};
    for (const [key, env] of [['maxPerRun', 'AUTOFIX_MAX_PER_RUN'], ['maxPerDay', 'AUTOFIX_MAX_PER_DAY']]) {
      if (process.env[env]) limits[key] = Number.parseInt(process.env[env], 10);
    }
    const result = selectCandidates(issues, attemptsFromLedger(ledger), limits);
    writeFileSync(values.out, JSON.stringify(result.candidates));
    // Short IDs and counts only: the run log is public.
    console.log(`Sentry candidates: ${result.eligible} eligible, ${result.usedToday} attempted in the last day, `
      + `budget ${result.budget}; selected ${result.candidates.map((c) => c.shortId).join(', ') || 'none'}`);
    return 0;
  }
  if (command === 'resolve') {
    // A manual run names one issue: it skips the selection rule and the caps, and is still recorded.
    const shortId = issueId ?? '';
    if (!SHORT_ID.test(shortId)) throw new Error('resolve needs a WORLDMONITOR short ID');
    const found = await getJson(`${SENTRY_API}/organizations/${SENTRY_ORG}/shortids/${shortId}/`, sentryToken, 'Sentry short ID lookup');
    const group = found?.group ?? {};
    if (!/^\d+$/u.test(String(found?.groupId ?? '')) || group.shortId !== shortId) throw new Error(`${shortId} did not resolve to an issue`);
    writeFileSync(values.out, JSON.stringify([{ shortId, id: String(found.groupId), level: group.level, substatus: group.substatus ?? null }]));
    console.log(`Sentry candidates: ${shortId} named by the run`);
    return 0;
  }
  if (command === 'event') {
    if (!/^\d+$/u.test(issueId ?? '')) throw new Error('event needs a numeric Sentry issue id');
    const base = `${SENTRY_API}/organizations/${SENTRY_ORG}/issues/${issueId}`;
    const [issue, event] = await Promise.all([
      getJson(`${base}/`, sentryToken, 'Sentry issue'),
      getJson(`${base}/events/latest/`, sentryToken, 'Sentry latest event'),
    ]);
    writeFileSync(values.out, JSON.stringify(trimEvent(event, issue), null, 2));
    return 0;
  }
  throw new Error('Usage: select.mjs select|resolve <short-id>|event <issue-id> --out <file>');
}

if (isMainModule(import.meta.url, process.argv[1])) {
  main().then((code) => { process.exitCode = code; }, (error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
