// Records which decider set a headline's level in the full English digest, so
// the daily readout can show how often a text rule overruled the LLM label.
// One row per headline per UTC day, written once. Nothing here reaches the
// response. Plan: docs/research/headline-decision-audit/README.md.

import type { RedisPipelineCommand } from '../../../_shared/redis';
import type { ThreatLevel } from './_classifier';

export const DECISION_AUDIT_PREFIX = 'news:decision-audit:v1';
const TTL_S = 21 * 86_400;
/** Fields one day can hold. A day in January 2027 has about 2,000 headlines in scope; the readout reads a day in one request. */
export const DECISION_AUDIT_MAX_FIELDS = 8_000;
/** A cold instance catches up over a few builds instead of sending one large request. */
export const DECISION_AUDIT_FIELDS_PER_BUILD = 400;
const TITLE_CHARS = 160;
const HOUR_MS = 3_600_000;
/** The relay asks the LLM only about headlines published in the last 6 hours. */
const NEVER_ASKED_AGE_MS = 6 * HOUR_MS;
const FRESH_BUCKETS_MIN = [5, 15, 30, 60] as const;

/** The rule that changed the level the LLM gave. */
export type DecisionOverride = 'cap' | 'lock' | 'hist';
export type DecisionKind = DecisionOverride | 'promo' | 'llm' | 'kw';

/** What enrichWithAiCache saw when it applied a stored label. */
export interface LabelDecision {
  keywordLevel: ThreatLevel;
  keywordConfidence: number;
  llmLevel: string;
  /** When the relay wrote the label. Null when the label carries no time. */
  labelAt: number | null;
  /** Null when no rule changed the LLM level. */
  override: DecisionOverride | null;
}

export interface AuditedItem {
  title: string;
  source: string;
  publishedAt: number;
  level: ThreatLevel;
  confidence: number;
  classSource: string;
  titleHash?: string;
  decision?: LabelDecision;
  /** The level before the diplomacy promotion raised it to high. */
  promotedFrom?: ThreatLevel;
}

export interface AuditObservation {
  item: AuditedItem;
  served: boolean;
  /** Whether the headline would be served at the LLM's level. Null when no rule changed it. */
  servedAtLlmLevel: boolean | null;
}

export interface DecisionAuditRow {
  k: DecisionKind;
  /** Headline, cut at 160 characters like the alert log. */
  t: string;
  s: string;
  /** Published, ms. */
  p: number;
  /** First recorded, ms. */
  at: number;
  kw: ThreatLevel;
  kc: number;
  /** LLM level. Null when the headline has no label. */
  l: string | null;
  lt: number | null;
  /** Level shown. */
  a: ThreatLevel;
  sv: 0 | 1;
  cf?: 0 | 1;
}

export interface DecisionAudit {
  at: number;
  /** Hash field and value pairs. */
  fields: Array<[string, string]>;
  counts: Record<string, number>;
}

const isAlertLevel = (level: string) => level === 'critical' || level === 'high';

function kindOf(item: AuditedItem, served: boolean, now: number): DecisionKind | null {
  const decision = item.decision;
  if (decision?.override) return decision.override;
  if (item.promotedFrom) return 'promo';
  if (decision) return isAlertLevel(decision.llmLevel) ? 'llm' : null;
  const neverAsked = item.publishedAt > 0 && now - item.publishedAt > NEVER_ASKED_AGE_MS;
  return served && item.classSource !== 'llm' && isAlertLevel(item.level) && neverAsked ? 'kw' : null;
}

/** Served headlines under an hour old, by age and by whether a label had landed. */
function freshCounts(observations: AuditObservation[], now: number): Record<string, number> {
  const counts: Record<string, number> = { builds: 1 };
  for (const { item, served } of observations) {
    if (!served || !(item.publishedAt > 0)) continue;
    const ageMin = (now - item.publishedAt) / 60_000;
    const bucket = FRESH_BUCKETS_MIN.find((max) => ageMin < max);
    if (ageMin < 0 || bucket === undefined) continue;
    const field = `fresh:${bucket}:${item.classSource === 'llm' || item.decision ? 'labelled' : 'unlabelled'}`;
    counts[field] = (counts[field] ?? 0) + 1;
  }
  return counts;
}

export function buildDecisionAudit(observations: AuditObservation[], now: number): DecisionAudit {
  const fields: Array<[string, string]> = [];
  for (const { item, served, servedAtLlmLevel } of observations) {
    const kind = kindOf(item, served, now);
    if (!kind || !item.titleHash) continue;
    const decision = item.decision;
    const row: DecisionAuditRow = {
      k: kind,
      t: item.title.slice(0, TITLE_CHARS),
      s: item.source,
      p: item.publishedAt,
      at: now,
      kw: decision?.keywordLevel ?? item.promotedFrom ?? item.level,
      kc: decision?.keywordConfidence ?? item.confidence,
      l: decision?.llmLevel ?? null,
      lt: decision?.labelAt ?? null,
      a: item.level,
      sv: served ? 1 : 0,
      ...(servedAtLlmLevel === null ? {} : { cf: servedAtLlmLevel ? 1 : 0 }),
    };
    fields.push([`${kind}:${item.titleHash}`, JSON.stringify(row)]);
    // The row is written once, often before the headline ranks high enough to
    // be served. This marks the first build that served it. It carries the kind:
    // two outlets can share a story hash and take different rules.
    if (served && decision?.override) fields.push([`served:${kind}:${item.titleHash}`, item.level]);
  }
  return { at: now, fields, counts: freshCounts(observations, now) };
}

const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);
export const decisionAuditRowsKey = (day: string) => `${DECISION_AUDIT_PREFIX}:full:${day}`;
export const decisionAuditCountsKey = (day: string) => `${DECISION_AUDIT_PREFIX}:full:${day}:counts`;

// Sets each field once and stops at the day's limit. Returns how many it added.
export const DECISION_AUDIT_WRITE_SCRIPT = `
local size = redis.call('HLEN', KEYS[1])
local limit = tonumber(ARGV[1])
local added = 0
for i = 3, #ARGV, 2 do
  if size + added >= limit then break end
  added = added + redis.call('HSETNX', KEYS[1], ARGV[i], ARGV[i + 1])
end
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2]))
return added`;

// Fields Redis is known to hold for the day: what this instance sent, and what
// it found stored when it first read the day. Every build repeats most of them.
let sent = { day: '', fields: new Set<string>(), read: false };

function progressFor(audit: DecisionAudit): typeof sent {
  const day = utcDay(audit.at);
  if (sent.day !== day) sent = { day, fields: new Set(), read: false };
  return sent;
}

/**
 * A fresh instance knows nothing of what other instances stored. Without this
 * read it would spend its per-build limit on the same first fields as they
 * did, and the fields past that limit would never be written.
 */
export function needsStoredDecisionFields(audit: DecisionAudit): boolean {
  return !progressFor(audit).read;
}

export function storedDecisionFieldsCommand(audit: DecisionAudit): RedisPipelineCommand {
  return ['HKEYS', decisionAuditRowsKey(utcDay(audit.at))];
}

export function rememberStoredDecisionFields(audit: DecisionAudit, stored: unknown[]): void {
  const progress = progressFor(audit);
  for (const field of stored) if (typeof field === 'string') progress.fields.add(field);
  progress.read = true;
}

/** The fields of `audit` this instance has not sent yet, up to the per-build limit. */
export function unsentDecisionFields(audit: DecisionAudit): Array<[string, string]> {
  const known = progressFor(audit).fields;
  return audit.fields.filter(([field]) => !known.has(field)).slice(0, DECISION_AUDIT_FIELDS_PER_BUILD);
}

export function markDecisionFieldsSent(audit: DecisionAudit, fields: Array<[string, string]>): void {
  if (sent.day !== utcDay(audit.at)) return;
  for (const [field] of fields) sent.fields.add(field);
}

/**
 * Whether Redis confirmed the row write of `decisionAuditCommands`. The
 * counters can land while the script fails, so only the script's own reply
 * counts: a number, with no error.
 */
export function decisionFieldsWritten(
  replies: Array<{ result?: unknown; error?: string }>,
  fields: Array<[string, string]>,
): boolean {
  if (fields.length === 0) return false;
  const reply = replies[replies.length - 1];
  return reply !== undefined && !reply.error && typeof reply.result === 'number';
}

export function decisionAuditCommands(audit: DecisionAudit, fields: Array<[string, string]>): RedisPipelineCommand[] {
  const day = utcDay(audit.at);
  const countsKey = decisionAuditCountsKey(day);
  const commands: RedisPipelineCommand[] = Object.entries(audit.counts)
    .map(([field, n]) => ['HINCRBY', countsKey, field, n]);
  commands.push(['EXPIRE', countsKey, TTL_S]);
  if (fields.length > 0) {
    commands.push(['EVAL', DECISION_AUDIT_WRITE_SCRIPT, 1, decisionAuditRowsKey(day), DECISION_AUDIT_MAX_FIELDS, TTL_S, ...fields.flat()]);
  }
  return commands;
}

export const __testing__ = { resetSent: () => { sent = { day: '', fields: new Set(), read: false }; } };
