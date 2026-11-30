import { createRequire } from 'node:module';
import {
  evidenceNumbersGrounded,
  isEvidenceLimitClaim,
} from '../shared/brief-claim-rules.js';
import {
  MIN_CORROBORATING_PUBLISHERS,
  publisherFamilyFor,
} from '../shared/publisher-families.js';
import { wireAwareFamilyFor } from '../shared/wire-reprints.js';
import { sanitizeForPromptLine } from './investigation-sanitize.mjs';
import {
  BRIER_PRIOR_DEFAULT,
  clampForecastProbability,
} from './investigation-brier.mjs';

const require = createRequire(import.meta.url);
const { callLLM } = require('./llm-chain.cjs');

export const DUPLICATE_SIMILARITY_THRESHOLD = 0.82;

function extractProseNumbers(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const withoutIsoDates = text.replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ');
  return [...withoutIsoDates.matchAll(/\b\d+(?:\.\d+)?\b/g)].map((m) => m[0]);
}

function buildCitedEvidenceCorpus(candidate) {
  const chunks = [];
  for (const item of candidate.evidenceItems ?? []) {
    if (!item || typeof item !== 'object') continue;
    if (item.value != null && item.value !== '') {
      chunks.push(String(item.value));
    }
    if (typeof item.factText === 'string' && item.factText) {
      chunks.push(item.factText);
    }
  }
  return chunks.join(' ');
}

function checkGate1FullProseAndCorroboration(candidate, nowMs) {
  const items = Array.isArray(candidate.evidenceItems) ? candidate.evidenceItems : [];
  if (items.length === 0) {
    return { gate1Status: 'no-content', rejectionReason: 'no_evidence_items' };
  }

  const corpusNums = new Set(extractProseNumbers(buildCitedEvidenceCorpus(candidate)));
  const claimStatements = [candidate.title, candidate.thesisSummary].filter(
    (s) => typeof s === 'string' && s.trim().length > 0,
  );
  for (const statement of claimStatements) {
    if (isEvidenceLimitClaim(statement)) continue;
    const proseNums = extractProseNumbers(statement);
    for (const num of proseNums) {
      const groundedDirect = corpusNums.has(num);
      const groundedSingleItem = items.some((it) => evidenceNumbersGrounded(num, [it]));
      if (!groundedDirect && !groundedSingleItem) {
        return {
          gate1Status: 'unverified',
          rejectionReason: `ungrounded_prose_number:${num}`,
        };
      }
    }
  }

  // Check ISO YYYY-MM-DD dates in prose stay in a sensible non-future range relative to nowMs.
  const isoDates = `${candidate.title ?? ''} ${candidate.thesisSummary ?? ''}`.match(/\b\d{4}-\d{2}-\d{2}\b/g) ?? [];
  for (const iso of isoDates) {
    const parsed = Date.parse(iso);
    if (!Number.isFinite(parsed) || parsed > nowMs + 7 * 86_400_000) {
      return {
        gate1Status: 'unverified',
        rejectionReason: `invalid_prose_date:${iso}`,
      };
    }
  }

  const hasVerifiedSensor = items.some((it) => it?.kind === 'sensor' && it?.verdict === 'verified');
  const newsItems = items.filter((it) => it?.kind !== 'sensor');
  if (!hasVerifiedSensor) {
    const mappedNews = newsItems.map((item) => ({
      source: item.sourceName ?? item.publisherFamily ?? '',
      title: item.title ?? item.factText ?? '',
      link: item.link ?? item.sourceUrl ?? '',
      explicitFamily: typeof item.publisherFamily === 'string' && item.publisherFamily.trim()
        ? publisherFamilyFor(item.publisherFamily.trim())
        : null,
    }));
    const familyFor = wireAwareFamilyFor(mappedNews, (entry) => entry.explicitFamily || publisherFamilyFor(entry.source) || entry.source);
    const distinctFamilies = new Set(mappedNews.map((entry) => familyFor(entry)).filter(Boolean));
    if (distinctFamilies.size < MIN_CORROBORATING_PUBLISHERS) {
      return {
        gate1Status: 'unverified',
        rejectionReason: 'insufficient_corroboration',
      };
    }
  }

  return { gate1Status: 'verified', rejectionReason: '' };
}

function defaultLlmCritic({ systemPrompt, userPrompt }) {
  return callLLM({
    systemPrompt,
    userPrompt,
    maxTokens: 450,
    temperature: 0.1,
    caller: 'investigation-gauntlet-critic',
  });
}

async function runGate2Critic(candidate, options) {
  const nullHyp = typeof candidate.nullHypothesisSummary === 'string'
    ? candidate.nullHypothesisSummary.trim()
    : '';
  if (nullHyp.length < 15) {
    return { gate2Status: 'rejected', rejectionReason: 'missing_null_hypothesis' };
  }

  const criticRunner = options.criticLlm ?? defaultLlmCritic;
  const systemPrompt = [
    'You are an adversarial intelligence critic testing whether a proposed investigation is falsifiable or generic noise.',
    'Respond with JSON only: {"verdict":"passed"|"rejected","nullHypothesisStrength":0..1,"reasonCode":"..."}.',
  ].join(' ');

  const sanitizedEvidence = (candidate.evidenceItems ?? [])
    .slice(0, 6)
    .map((e) => `- [${sanitizeForPromptLine(e.kind)}] ${sanitizeForPromptLine(e.factText)} (${sanitizeForPromptLine(e.value)} ${sanitizeForPromptLine(e.unit)})`)
    .join('\n');

  const userPrompt = [
    `Title: ${sanitizeForPromptLine(candidate.title)}`,
    `Thesis: ${sanitizeForPromptLine(candidate.thesisSummary)}`,
    `Null hypothesis: ${sanitizeForPromptLine(nullHyp)}`,
    `Evidence:\n${sanitizedEvidence}`,
  ].join('\n');

  let raw;
  try {
    raw = await criticRunner({ systemPrompt, userPrompt });
  } catch {
    return { gate2Status: 'rejected', rejectionReason: 'critic_unavailable' };
  }
  if (!raw || typeof raw !== 'string') {
    return { gate2Status: 'rejected', rejectionReason: 'critic_unavailable' };
  }

  try {
    const cleaned = raw.replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
    const parsed = JSON.parse(cleaned);
    if (parsed?.verdict !== 'passed') {
      return {
        gate2Status: 'rejected',
        rejectionReason: typeof parsed?.reasonCode === 'string' && parsed.reasonCode
          ? parsed.reasonCode
          : 'critic_rejected',
      };
    }
    return { gate2Status: 'passed', rejectionReason: '' };
  } catch {
    return { gate2Status: 'rejected', rejectionReason: 'critic_invalid_json' };
  }
}

function tokenizeNormalized(text) {
  return new Set(
    String(text ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((tok) => tok.length >= 2),
  );
}

function jaccardSimilarity(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const tok of a) {
    if (b.has(tok)) intersection += 1;
  }
  return intersection / (a.size + b.size - intersection);
}

function checkGate3Novelty(candidate, existingInvestigations = [], intelHistory = []) {
  const candidateTokens = tokenizeNormalized(
    `${candidate.domain ?? ''} ${candidate.countryIso2 ?? ''} ${candidate.title ?? ''} ${candidate.thesisSummary ?? ''}`,
  );
  let maxSim = 0;

  for (const existing of [...existingInvestigations, ...intelHistory]) {
    if (!existing || existing.investigationId === candidate.investigationId) continue;
    if (existing.status === 'gauntlet_rejected') continue;
    const priorTokens = tokenizeNormalized(
      `${existing.domain ?? ''} ${existing.countryIso2 ?? ''} ${existing.title ?? ''} ${existing.thesisSummary ?? existing.summary ?? ''}`,
    );
    const sim = jaccardSimilarity(candidateTokens, priorTokens);
    if (sim > maxSim) maxSim = sim;
  }

  const noveltyDistance = Number(Math.max(0, Math.min(1, 1 - maxSim)).toFixed(4));
  if (maxSim > DUPLICATE_SIMILARITY_THRESHOLD) {
    return {
      ok: false,
      gate3NoveltyDistance: noveltyDistance,
      rejectionReason: 'duplicate_existing',
    };
  }
  return {
    ok: true,
    gate3NoveltyDistance: noveltyDistance,
    rejectionReason: '',
  };
}

function checkGate4TripwireAndForecast(candidate, nowMs) {
  const condition = typeof candidate.tripwireCondition === 'string'
    ? candidate.tripwireCondition.trim()
    : '';
  const deadline = Number(candidate.tripwireDeadline);
  if (condition.length < 10 || !Number.isFinite(deadline) || deadline <= nowMs) {
    return {
      gate4TripwireReady: false,
      rejectionReason: 'invalid_tripwire_contract',
    };
  }
  return {
    gate4TripwireReady: true,
    forecastProbability: clampForecastProbability(candidate.forecastProbability),
    baseRateBaseline: clampForecastProbability(
      Number.isFinite(candidate.baseRateBaseline) ? candidate.baseRateBaseline : BRIER_PRIOR_DEFAULT,
    ),
    rejectionReason: '',
  };
}

/**
 * Execute all four anti-slop verification gates on a candidate investigation.
 */
export async function evaluateFourGateGauntlet(candidate, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const shadowMode = options.shadowMode !== false;

  const g1 = checkGate1FullProseAndCorroboration(candidate, nowMs);
  if (g1.gate1Status !== 'verified') {
    const gateVerdicts = {
      gate1Status: g1.gate1Status,
      gate2Status: 'rejected',
      gate3NoveltyDistance: 0,
      gate4TripwireReady: false,
      rejectionReason: g1.rejectionReason,
    };
    return { accepted: false, status: 'gauntlet_rejected', gateVerdicts };
  }

  const g2 = await runGate2Critic(candidate, options);
  if (g2.gate2Status !== 'passed') {
    const gateVerdicts = {
      gate1Status: g1.gate1Status,
      gate2Status: 'rejected',
      gate3NoveltyDistance: 0,
      gate4TripwireReady: false,
      rejectionReason: g2.rejectionReason,
    };
    return { accepted: false, status: 'gauntlet_rejected', gateVerdicts };
  }

  const g3 = checkGate3Novelty(
    candidate,
    options.existingInvestigations ?? [],
    options.intelHistory ?? [],
  );
  if (!g3.ok) {
    const gateVerdicts = {
      gate1Status: g1.gate1Status,
      gate2Status: g2.gate2Status,
      gate3NoveltyDistance: g3.gate3NoveltyDistance,
      gate4TripwireReady: false,
      rejectionReason: g3.rejectionReason,
    };
    return { accepted: false, status: 'gauntlet_rejected', gateVerdicts };
  }

  const g4 = checkGate4TripwireAndForecast(candidate, nowMs);
  if (!g4.gate4TripwireReady) {
    const gateVerdicts = {
      gate1Status: g1.gate1Status,
      gate2Status: g2.gate2Status,
      gate3NoveltyDistance: g3.gate3NoveltyDistance,
      gate4TripwireReady: false,
      rejectionReason: g4.rejectionReason,
    };
    return { accepted: false, status: 'gauntlet_rejected', gateVerdicts };
  }

  const status = shadowMode ? 'shadow_only' : 'active';
  const gateVerdicts = {
    gate1Status: 'verified',
    gate2Status: 'passed',
    gate3NoveltyDistance: g3.gate3NoveltyDistance,
    gate4TripwireReady: true,
    rejectionReason: '',
  };

  return {
    accepted: true,
    status,
    gateVerdicts,
    investigation: {
      ...candidate,
      status,
      gateVerdicts,
      forecastProbability: g4.forecastProbability,
      baseRateBaseline: g4.baseRateBaseline,
      createdAt: candidate.createdAt ?? nowMs,
      updatedAt: nowMs,
    },
  };
}
