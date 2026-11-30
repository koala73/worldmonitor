import { createRequire } from 'node:module';
import { sanitizeForPromptLine } from './investigation-sanitize.mjs';
import {
  SENSOR_SHADOW_PROMOTE_POLLS,
  pollDeclarativeSensor,
  validateSensorSpec,
} from './zero-day-sensor-sandbox.mjs';

const require = createRequire(import.meta.url);
const { callLLM } = require('./llm-chain.cjs');

const CORRELATION_DOMAINS = ['military', 'escalation', 'economic', 'disaster'];

export function parseFencedJson(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const cleaned = raw.replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

function normalizeCorrelationCards(correlationPayload) {
  if (!correlationPayload || typeof correlationPayload !== 'object') return [];
  if (Array.isArray(correlationPayload.cards)) return correlationPayload.cards;
  if (Array.isArray(correlationPayload.items)) return correlationPayload.items;
  const collected = [];
  for (const domain of CORRELATION_DOMAINS) {
    const bucket = correlationPayload[domain];
    if (!Array.isArray(bucket)) continue;
    for (const card of bucket) {
      if (card && typeof card === 'object') {
        collected.push({ domain, ...card });
      }
    }
  }
  return collected;
}

function extractNormalizedScore(rawScore) {
  const num = Number(rawScore);
  if (!Number.isFinite(num)) return 0;
  return num > 1 ? Math.min(1, num / 100) : num;
}

function pushBlindSpot({ blindSpots, coveredKeys, domain, countryIso2, region, blindSpotId, summary, score, baseline, maxCandidates }) {
  if (blindSpots.length >= maxCandidates) return;
  if (!Number.isFinite(score) || score < 0.6) return;
  if (Number.isFinite(baseline) && score - baseline < 0.15) return;
  const dedupKey = `${countryIso2}:${domain}`;
  if (coveredKeys.has(dedupKey)) return;
  coveredKeys.add(dedupKey);
  blindSpots.push({
    blindSpotId,
    domain,
    countryIso2,
    region,
    summary: sanitizeForPromptLine(summary),
    score,
  });
}

/**
 * Identify correlation cards or intelligence clusters that signal elevated divergence
 * without a matching active investigation for the same country and domain.
 */
export function findBlindSpots(correlationPayload, newsInsightsPayload, existingInvestigations = [], maxCandidates = 3) {
  const coveredKeys = new Set(
    existingInvestigations
      .filter((inv) => inv && !['gauntlet_rejected', 'retracted'].includes(inv.status))
      .map((inv) => `${String(inv.countryIso2 ?? '').toUpperCase()}:${String(inv.domain ?? '').toLowerCase()}`),
  );

  const blindSpots = [];
  for (const card of normalizeCorrelationCards(correlationPayload)) {
    const score = extractNormalizedScore(card.score ?? card.severityScore ?? card.confidence ?? 0);
    const baseline = card.baselineScore !== undefined ? extractNormalizedScore(card.baselineScore) : undefined;
    const domain = String(card.domain ?? card.category ?? 'geopolitics').trim().toLowerCase();
    const firstCountry = Array.isArray(card.countries) && card.countries.length > 0
      ? card.countries[0]
      : (card.countryIso2 ?? card.country ?? card.iso2 ?? '');
    const countryIso2 = String(firstCountry).trim().toUpperCase();
    pushBlindSpot({
      blindSpots,
      coveredKeys,
      domain,
      countryIso2,
      region: String(card.region ?? ''),
      blindSpotId: String(card.id ?? `${countryIso2 || 'global'}-${domain}`),
      summary: card.title ?? card.summary ?? card.headline ?? '',
      score,
      baseline,
      maxCandidates,
    });
    if (blindSpots.length >= maxCandidates) break;
  }

  if (blindSpots.length < maxCandidates && Array.isArray(newsInsightsPayload?.topStories)) {
    for (const story of newsInsightsPayload.topStories) {
      if (!story || typeof story !== 'object') continue;
      const countryIso2 = String(story.countryIso2 ?? story.country ?? '').trim().toUpperCase();
      const domain = String(story.domain ?? story.category ?? 'news').trim().toLowerCase();
      const score = extractNormalizedScore(story.importanceScore ?? story.score ?? 0.75);
      pushBlindSpot({
        blindSpots,
        coveredKeys,
        domain,
        countryIso2,
        region: String(story.region ?? ''),
        blindSpotId: String(story.id ?? story.storyId ?? `${countryIso2 || 'global'}-${domain}`),
        summary: story.primaryTitle ?? story.title ?? story.headline ?? '',
        score,
        baseline: undefined,
        maxCandidates,
      });
      if (blindSpots.length >= maxCandidates) break;
    }
  }

  return blindSpots;
}

/**
 * Compute updated sensor lifecycle fields after a sandboxed poll outcome.
 */
export function advanceSensorLifecycle(previousSensor, pollResult, nowMs = Date.now()) {
  const prevFailures = Number.isInteger(previousSensor?.consecutiveFailures)
    ? previousSensor.consecutiveFailures
    : 0;
  const prevClean = Number.isInteger(previousSensor?.cleanShadowCount)
    ? previousSensor.cleanShadowCount
    : 0;
  const prevStatus = previousSensor?.status ?? 'dry_run_validating';

  if (!pollResult.ok) {
    const consecutiveFailures = prevFailures + 1;
    const shouldQuarantine = pollResult.quarantineImmediate || consecutiveFailures >= 3;
    return {
      status: shouldQuarantine ? 'quarantined' : prevStatus,
      consecutiveFailures,
      cleanShadowCount: 0,
      lastObservedAt: previousSensor?.lastObservedAt,
      lastErrorCode: pollResult.errorCode || 'fetch_failed',
      updatedAt: nowMs,
    };
  }

  const cleanShadowCount = prevClean + 1;
  let nextStatus = prevStatus;
  if (prevStatus === 'discovered' || prevStatus === 'dry_run_validating') {
    nextStatus = 'shadow_running';
  } else if (prevStatus === 'shadow_running' && cleanShadowCount >= SENSOR_SHADOW_PROMOTE_POLLS) {
    nextStatus = 'active';
  }

  return {
    status: nextStatus,
    consecutiveFailures: 0,
    cleanShadowCount,
    lastObservedAt: nowMs,
    lastErrorCode: undefined,
    updatedAt: nowMs,
  };
}

function defaultSensorDiscoveryLlm(systemPrompt, userPrompt, opts) {
  return callLLM(systemPrompt, userPrompt, {
    maxTokens: opts?.maxTokens ?? 700,
    temperature: opts?.temperature ?? 0.1,
    stage: 'zero-day-sensor-discovery',
  });
}

/**
 * Propose and dry-run validate a declarative zero-day sensor for an uncovered
 * blind spot using sanitized prompt context and the SSRF sandbox.
 */
export async function proposeAndDryRunSensor(blindSpot, options = {}) {
  const llmRunner = options.llmCall ?? defaultSensorDiscoveryLlm;
  const systemPrompt = [
    'Propose one read-only public HTTPS JSON, CSV, or RSS sensor spec JSON object to verify this blind spot.',
    'Return bare JSON only. Use format json, csv, or rss. Never include credentials or non-443 ports.',
  ].join(' ');
  const userPrompt = [
    `Domain: ${sanitizeForPromptLine(blindSpot.domain)}`,
    `Country: ${sanitizeForPromptLine(blindSpot.countryIso2 || 'GLOBAL')}`,
    `Summary: ${sanitizeForPromptLine(blindSpot.summary)}`,
  ].join('\n');

  const rawReply = await llmRunner(systemPrompt, userPrompt, {
    maxTokens: 700,
    temperature: 0.1,
    stage: 'zero-day-sensor-discovery',
  });
  if (!rawReply || typeof rawReply !== 'string') {
    return { ok: false, errorCode: 'llm_unavailable' };
  }

  const proposedSpec = parseFencedJson(rawReply);
  if (!proposedSpec) {
    return { ok: false, errorCode: 'invalid_llm_json' };
  }

  const valid = validateSensorSpec(proposedSpec);
  if (!valid.ok) {
    return { ok: false, errorCode: 'invalid_spec', detail: valid.error };
  }

  const dryRun = await pollDeclarativeSensor(valid.spec, options);
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  return {
    ok: dryRun.ok,
    spec: valid.spec,
    pollResult: dryRun,
    lifecycle: advanceSensorLifecycle(
      { status: 'dry_run_validating', consecutiveFailures: 0, cleanShadowCount: 0 },
      dryRun,
      nowMs,
    ),
  };
}
