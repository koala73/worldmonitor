import { createRequire } from 'node:module';
import { sanitizeForPromptLine } from './investigation-sanitize.mjs';
import {
  SENSOR_SHADOW_PROMOTE_POLLS,
  pollDeclarativeSensor,
  validateSensorSpec,
} from './zero-day-sensor-sandbox.mjs';

const require = createRequire(import.meta.url);
const { callLLM } = require('./llm-chain.cjs');

/**
 * Identify correlation cards or intelligence clusters that signal high stress
 * without a matching active investigation for the same country and domain.
 */
export function findBlindSpots(correlationPayload, newsInsightsPayload, existingInvestigations = [], maxCandidates = 3) {
  const coveredKeys = new Set(
    existingInvestigations
      .filter((inv) => inv && !['gauntlet_rejected', 'retracted'].includes(inv.status))
      .map((inv) => `${String(inv.countryIso2 ?? '').toUpperCase()}:${String(inv.domain ?? '').toLowerCase()}`),
  );

  const blindSpots = [];
  const cards = Array.isArray(correlationPayload?.cards)
    ? correlationPayload.cards
    : Array.isArray(correlationPayload?.items)
      ? correlationPayload.items
      : [];

  for (const card of cards) {
    if (!card || typeof card !== 'object') continue;
    const score = Number(card.score ?? card.severityScore ?? card.confidence ?? 0);
    if (!Number.isFinite(score) || score < 0.6) continue;
    const domain = String(card.domain ?? card.category ?? 'geopolitics').trim().toLowerCase();
    const countryIso2 = String(card.countryIso2 ?? card.country ?? card.iso2 ?? '').trim().toUpperCase();
    const dedupKey = `${countryIso2}:${domain}`;
    if (coveredKeys.has(dedupKey)) continue;
    coveredKeys.add(dedupKey);
    blindSpots.push({
      blindSpotId: String(card.id ?? `${countryIso2 || 'global'}-${domain}`),
      domain,
      countryIso2,
      region: String(card.region ?? ''),
      summary: sanitizeForPromptLine(card.title ?? card.summary ?? ''),
      score,
    });
    if (blindSpots.length >= maxCandidates) break;
  }

  if (blindSpots.length < maxCandidates && Array.isArray(newsInsightsPayload?.topStories)) {
    for (const story of newsInsightsPayload.topStories) {
      if (!story || typeof story !== 'object') continue;
      const countryIso2 = String(story.countryIso2 ?? story.country ?? '').trim().toUpperCase();
      const domain = String(story.domain ?? story.category ?? 'news').trim().toLowerCase();
      const dedupKey = `${countryIso2}:${domain}`;
      if (coveredKeys.has(dedupKey)) continue;
      const salience = Number(story.importanceScore ?? story.score ?? 0);
      if (!Number.isFinite(salience) || salience < 0.7) continue;
      coveredKeys.add(dedupKey);
      blindSpots.push({
        blindSpotId: String(story.id ?? `${countryIso2 || 'global'}-${domain}`),
        domain,
        countryIso2,
        region: String(story.region ?? ''),
        summary: sanitizeForPromptLine(story.title ?? story.headline ?? ''),
        score: salience,
      });
      if (blindSpots.length >= maxCandidates) break;
    }
  }

  return blindSpots;
}

/**
 * Compute updated sensor lifecycle status after a sandboxed poll outcome.
 */
export function advanceSensorLifecycle(previousSensor, pollResult, nowMs = Date.now()) {
  const prevFailures = Number.isInteger(previousSensor?.consecutiveFailures)
    ? previousSensor.consecutiveFailures
    : 0;
  const prevSuccesses = Number.isInteger(previousSensor?.consecutiveSuccesses)
    ? previousSensor.consecutiveSuccesses
    : 0;
  const prevStatus = previousSensor?.status ?? 'dry_run_validating';

  if (!pollResult.ok) {
    const consecutiveFailures = prevFailures + 1;
    const shouldQuarantine = pollResult.quarantineImmediate || consecutiveFailures >= 3;
    return {
      status: shouldQuarantine ? 'quarantined' : prevStatus,
      consecutiveFailures,
      consecutiveSuccesses: 0,
      quarantineReason: shouldQuarantine ? (pollResult.errorCode || 'repeated_failures') : undefined,
      lastRunAt: nowMs,
      lastSuccessAt: previousSensor?.lastSuccessAt,
      lastErrorCode: pollResult.errorCode || 'fetch_failed',
      updatedAt: nowMs,
    };
  }

  const consecutiveSuccesses = prevSuccesses + 1;
  let nextStatus = prevStatus;
  if (prevStatus === 'discovered' || prevStatus === 'dry_run_validating') {
    nextStatus = 'shadow_running';
  } else if (prevStatus === 'shadow_running' && consecutiveSuccesses >= SENSOR_SHADOW_PROMOTE_POLLS) {
    nextStatus = 'active';
  }

  return {
    status: nextStatus,
    consecutiveFailures: 0,
    consecutiveSuccesses,
    quarantineReason: undefined,
    lastRunAt: nowMs,
    lastSuccessAt: nowMs,
    lastErrorCode: undefined,
    updatedAt: nowMs,
  };
}

/**
 * Propose and dry-run validate a declarative zero-day sensor for an uncovered
 * blind spot using sanitized prompt context and the SSRF sandbox.
 */
export async function proposeAndDryRunSensor(blindSpot, options = {}) {
  const llmRunner = options.llmCall ?? callLLM;
  const systemPrompt = [
    'Propose one read-only public HTTPS JSON, CSV, or RSS sensor spec JSON object to verify this blind spot.',
    'Return bare JSON only. Use format json, csv, or rss. Never include credentials or non-443 ports.',
  ].join(' ');
  const userPrompt = [
    `Domain: ${sanitizeForPromptLine(blindSpot.domain)}`,
    `Country: ${sanitizeForPromptLine(blindSpot.countryIso2 || 'GLOBAL')}`,
    `Summary: ${sanitizeForPromptLine(blindSpot.summary)}`,
  ].join('\n');

  const rawReply = await llmRunner({
    systemPrompt,
    userPrompt,
    maxTokens: 700,
    temperature: 0.1,
    caller: 'zero-day-sensor-discovery',
  });
  if (!rawReply || typeof rawReply !== 'string') {
    return { ok: false, errorCode: 'llm_unavailable' };
  }

  let proposedSpec;
  try {
    const cleaned = rawReply.replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
    proposedSpec = JSON.parse(cleaned);
  } catch {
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
    lifecycle: advanceSensorLifecycle({ status: 'dry_run_validating', consecutiveFailures: 0, consecutiveSuccesses: 0 }, dryRun, nowMs),
  };
}
