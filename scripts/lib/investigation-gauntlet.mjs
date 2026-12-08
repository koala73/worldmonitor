import { createRequire } from 'node:module';
import {
  isEvidenceLimitClaim,
  prepareEvidenceGrounder,
} from '../shared/brief-claim-rules.js';
import {
  MIN_CORROBORATING_PUBLISHERS,
  publisherFamilyFor,
} from '../shared/publisher-families.js';
import { jaccardSimilarity } from '../shared/text-analysis-core.js';
import { wireAwareFamilyFor } from '../shared/wire-reprints.js';
import { sanitizeForPromptLine } from './investigation-sanitize.mjs';
import { parseFencedJson } from './zero-day-sensor-discovery.mjs';
import {
  clampForecastProbability,
} from './investigation-brier.mjs';

const require = createRequire(import.meta.url);
const { callLLM } = require('./llm-chain.cjs');

export const DUPLICATE_SIMILARITY_THRESHOLD = 0.82;
export const MAX_GATE1_PROSE_CHARS = 8_000;
export const MAX_GATE1_SENTENCES = 120;
export const INTERNAL_PIPELINE_CORROBORATION_LABELS = new Set([
  'analysis-core',
  'gdelt',
  'signal-aggregator',
  'markets',
  'usgs',
  'acled',
]);
const SENTENCE_SPLIT_RE = /(?<=[.!?])\s+|\s+\bwhile\b\s+/i;
const NUMERIC_TOKEN_RE = /\d+(?:\.\d+)?/;

function splitProseStatements(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  return text
    .split(SENTENCE_SPLIT_RE)
    .map((part) => part.trim())
    .filter(Boolean);
}

function rejectGauntlet(gateVerdicts) {
  return {
    accepted: false,
    status: 'gauntlet_rejected',
    gateVerdicts,
  };
}

function resolveCanonicalFamily(rawLabel) {
  if (typeof rawLabel !== 'string' || !rawLabel.trim()) return '';
  const stripped = rawLabel.trim().replace(/^label:/i, '');
  if (!stripped || INTERNAL_PIPELINE_CORROBORATION_LABELS.has(stripped.toLowerCase())) return '';
  const mapped = publisherFamilyFor(stripped);
  return mapped || stripped.toLowerCase();
}

const DURATION_WINDOW_RE = /\b\d+(?:\.\d+)?\s*(?:hours?|hrs?|days?|weeks?|months?|years?)\b/gi;
const CLAIM_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'over', 'into', 'from', 'that', 'this', 'while', 'after',
  'across', 'through', 'during', 'under', 'above', 'below', 'near', 'next', 'within',
  'percent', 'pct', 'unit', 'units', 'rate', 'rates', 'index', 'score', 'value',
  'rose', 'fell', 'dropped', 'surged', 'increased', 'decreased', 'declined', 'grew',
  'recorded', 'detected', 'reported', 'observed', 'shift', 'hours', 'hour', 'days',
  'day', 'weeks', 'week', 'months', 'month', 'years', 'year', 'time', 'in', 'on', 'at', 'of', 'to', 'by', 'is', 'are', 'was',
]);

function extractClaimSubjects(text) {
  const tokens = String(text ?? '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((tok) => tok.length >= 2 && !/^\d+$/.test(tok) && !CLAIM_STOPWORDS.has(tok));
  return new Set(tokens);
}

function subjectOverlapCount(clauseSubjects, itemSubjects) {
  if (clauseSubjects.size === 0 || itemSubjects.size === 0) return 0;
  let matches = 0;
  for (const tok of clauseSubjects) {
    if (itemSubjects.has(tok)) matches += 1;
  }
  return matches;
}

function itemOwnsClauseSubject(clauseSubjects, entry, preparedItems) {
  if (!Array.isArray(preparedItems) || preparedItems.length <= 1) return true;
  if (clauseSubjects.size === 0) return true;
  const ownOverlap = subjectOverlapCount(clauseSubjects, entry.subjects);
  let maxOtherOverlap = 0;
  for (const other of preparedItems) {
    if (!other || other === entry) continue;
    const overlap = subjectOverlapCount(clauseSubjects, other.subjects);
    if (overlap > maxOtherOverlap) maxOtherOverlap = overlap;
  }
  return ownOverlap >= maxOtherOverlap;
}

function withUnitVariants(item) {
  const rawVal = String(item?.value ?? '');
  if (item?.unit === '%' && !rawVal.endsWith('%')) {
    return [item, { ...item, value: `${rawVal}%` }];
  }
  return [item];
}

function prepareEvidenceItems(verifiedItems) {
  return verifiedItems.map((item) => {
    const subjectText = [
      item?.factText,
      item?.title,
      item?.metricName,
      item?.publisherFamily,
      item?.sourceName,
    ]
      .filter((v) => typeof v === 'string' && v.trim())
      .join(' ');
    return {
      item,
      subjects: extractClaimSubjects(subjectText),
      factLower: typeof item?.factText === 'string' ? item.factText.toLowerCase() : '',
      grounders: withUnitVariants(item).map((variant) => prepareEvidenceGrounder([variant])),
    };
  });
}

function checkSingleItemGrounded(clause, clauseSubjects, entry, preparedItems) {
  if (!NUMERIC_TOKEN_RE.test(clause)) return true;
  if (!itemOwnsClauseSubject(clauseSubjects, entry, preparedItems)) return false;
  if (entry.grounders.some((grounder) => grounder(clause))) return true;
  if (!entry.factLower) return false;
  let stripped = false;
  const cleaned = clause.replace(DURATION_WINDOW_RE, (match) => {
    if (entry.factLower.includes(match.toLowerCase())) {
      stripped = true;
      return ' ';
    }
    return match;
  });
  return stripped && entry.grounders.some((grounder) => grounder(cleaned));
}

function checkSentenceGrounded(sentence, preparedItems) {
  if (!NUMERIC_TOKEN_RE.test(sentence)) return true;
  const sentenceSubjects = preparedItems.length > 1 ? extractClaimSubjects(sentence) : null;
  if (preparedItems.some((entry) => checkSingleItemGrounded(sentence, sentenceSubjects, entry, preparedItems))) {
    return true;
  }
  const subClauses = sentence.split(/\s+(?:and|with|after|as)\s+/i).filter(Boolean);
  if (subClauses.length > 1) {
    return subClauses.every((sub) => {
      if (!NUMERIC_TOKEN_RE.test(sub)) return true;
      const subSubjects = preparedItems.length > 1 ? extractClaimSubjects(sub) : null;
      return preparedItems.some((entry) => checkSingleItemGrounded(sub, subSubjects, entry, preparedItems));
    });
  }
  return false;
}

function checkGate1FullProseAndCorroboration(candidate, nowMs, verifiedSensorIds) {
  const items = Array.isArray(candidate.evidenceItems) ? candidate.evidenceItems : [];
  const verifiedItems = items.filter((it) => it && typeof it === 'object' && it.verdict === 'verified');
  if (verifiedItems.length === 0) {
    return { gate1Status: 'no-content', rejectionReason: 'no_evidence_items' };
  }

  const proseFields = [candidate.title, candidate.thesisSummary, candidate.nullHypothesisSummary];
  const proseChars = proseFields.reduce((sum, text) => sum + (typeof text === 'string' ? text.length : 0), 0);
  if (proseChars > MAX_GATE1_PROSE_CHARS) {
    return { gate1Status: 'unverified', rejectionReason: 'prose_exceeds_length_bound' };
  }

  const statements = [];
  for (const fieldText of proseFields) {
    for (const sentence of splitProseStatements(fieldText)) {
      statements.push(sentence);
      if (statements.length > MAX_GATE1_SENTENCES) {
        return { gate1Status: 'unverified', rejectionReason: 'prose_exceeds_sentence_bound' };
      }
    }
  }

  // Hoist evidence fact-set & subject tokenization out of the sentence loop so
  // large evidence text is parsed once per evidence item, not per sentence.
  const preparedItems = prepareEvidenceItems(verifiedItems);
  for (const sentence of statements) {
    if (isEvidenceLimitClaim(sentence)) {
      return { gate1Status: 'unverified', rejectionReason: 'evidence_limit_disclaimer' };
    }
    if (!checkSentenceGrounded(sentence, preparedItems)) {
      return { gate1Status: 'unverified', rejectionReason: 'ungrounded_prose_number' };
    }
  }
  for (const entry of preparedItems) {
    const factText = entry?.item?.factText;
    if (typeof factText === 'string' && !checkSentenceGrounded(factText, preparedItems)) {
      return { gate1Status: 'unverified', rejectionReason: 'ungrounded_evidence_number' };
    }
  }

  const proseBlob = `${candidate.title ?? ''} ${candidate.thesisSummary ?? ''} ${candidate.nullHypothesisSummary ?? ''}`;
  const isoDates = proseBlob.match(/\b\d{4}-\d{2}-\d{2}\b/g) ?? [];
  for (const iso of isoDates) {
    const parsed = Date.parse(iso);
    if (!Number.isFinite(parsed) || parsed > nowMs + 7 * 86_400_000) {
      return { gate1Status: 'unverified', rejectionReason: `invalid_prose_date:${iso}` };
    }
  }

  const hasVerifiedSensor = verifiedItems.some((it) => (
    it.kind === 'sensor' && (!verifiedSensorIds || verifiedSensorIds.has(candidate.sensorId))
  ));
  if (!hasVerifiedSensor) {
    const newsItems = verifiedItems.filter((it) => it.kind !== 'sensor');
    const mappedNews = newsItems.map((item) => ({
      source: item.sourceName ?? item.publisherFamily ?? '',
      title: item.title ?? item.factText ?? '',
      link: item.link ?? item.sourceUrl ?? '',
      explicitFamily: resolveCanonicalFamily(item.publisherFamily),
    }));
    const familyFor = wireAwareFamilyFor(
      mappedNews,
      (entry) => entry.explicitFamily || resolveCanonicalFamily(entry.source),
    );
    const distinctFamilies = new Set(mappedNews.map((entry) => familyFor(entry)).filter(Boolean));
    if (distinctFamilies.size < MIN_CORROBORATING_PUBLISHERS) {
      return { gate1Status: 'unverified', rejectionReason: 'insufficient_corroboration' };
    }
  }

  return { gate1Status: 'verified', rejectionReason: '' };
}

const DEFAULT_INVESTIGATIONS_CRITIC_OPENROUTER_MODEL = 'google/gemini-3.5-flash-lite';

function defaultLlmCritic(systemPrompt, userPrompt, opts) {
  const openrouterModel = process.env.INVESTIGATIONS_LLM_MODEL_OPENROUTER || DEFAULT_INVESTIGATIONS_CRITIC_OPENROUTER_MODEL;
  return callLLM(systemPrompt, userPrompt, {
    maxTokens: opts?.maxTokens ?? 450,
    temperature: opts?.temperature ?? 0.1,
    modelOverrides: { openrouter: openrouterModel },
    extraBody: { response_format: { type: 'json_object' } },
    stage: 'investigation-gauntlet-critic',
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
    'You are an adversarial intelligence critic testing whether a proposed investigation has concrete corroborating evidence and a falsifiable tripwire condition, or should be rejected as generic noise.',
    'Set nullHypothesisStrength on 0..1 as how strongly benign noise or normal baseline variance explains away the signal (<= 0.5 when evidence survives critique and passes; > 0.5 when noise dominates and it must be rejected).',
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
    `Tripwire condition: ${sanitizeForPromptLine(candidate.tripwireCondition)}`,
    `Evidence:\n${sanitizedEvidence}`,
  ].join('\n');

  let raw;
  try {
    raw = await criticRunner(systemPrompt, userPrompt, {
      maxTokens: 450,
      temperature: 0.1,
      stage: 'investigation-gauntlet-critic',
    });
  } catch {
    return { gate2Status: 'rejected', rejectionReason: 'critic_unavailable' };
  }
  const parsed = parseFencedJson(raw);
  if (!parsed) {
    return {
      gate2Status: 'rejected',
      rejectionReason: typeof raw === 'string' && raw.trim() ? 'critic_invalid_json' : 'critic_unavailable',
    };
  }

  const nullStrength = parsed.nullHypothesisStrength;
  const validNullStrength = (
    typeof nullStrength === 'number'
    && Number.isFinite(nullStrength)
    && nullStrength >= 0
    && nullStrength <= 1
  );
  if (parsed.verdict !== 'passed' || !validNullStrength || nullStrength > 0.5) {
    return {
      gate2Status: 'rejected',
      rejectionReason: typeof parsed.reasonCode === 'string' && parsed.reasonCode
        ? parsed.reasonCode
        : 'critic_rejected',
    };
  }
  return { gate2Status: 'passed', rejectionReason: '' };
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

export function buildNoveltyEntry(candidate) {
  return {
    id: candidate.investigationId,
    tokens: tokenizeNormalized(
      `${candidate.domain ?? ''} ${candidate.countryIso2 ?? ''} ${candidate.title ?? ''} ${candidate.thesisSummary ?? ''}`,
    ),
  };
}

export function buildNoveltyIndex(existingInvestigations = [], intelHistory = []) {
  const index = [];
  for (const existing of existingInvestigations) {
    if (!existing || existing.status === 'gauntlet_rejected') continue;
    index.push(buildNoveltyEntry(existing));
  }
  for (const record of intelHistory) {
    if (!record) continue;
    index.push({
      id: record.id ?? '',
      tokens: tokenizeNormalized(
        `${record.domain ?? ''} ${record.countryIso2 ?? ''} ${record.title ?? ''} ${record.summary ?? ''}`,
      ),
    });
  }
  return index;
}

function checkGate3Novelty(candidate, noveltyIndex) {
  const candidateTokens = tokenizeNormalized(
    `${candidate.domain ?? ''} ${candidate.countryIso2 ?? ''} ${candidate.title ?? ''} ${candidate.thesisSummary ?? ''}`,
  );
  let maxSim = 0;

  for (const prior of noveltyIndex) {
    if (prior.id && prior.id === candidate.investigationId) continue;
    const sim = jaccardSimilarity(candidateTokens, prior.tokens);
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
    baseRateBaseline: clampForecastProbability(candidate.baseRateBaseline),
    rejectionReason: '',
  };
}

/**
 * Execute all four anti-slop verification gates on a candidate investigation.
 */
export async function evaluateFourGateGauntlet(candidate, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const shadowMode = options.shadowMode !== false;

  const g1 = checkGate1FullProseAndCorroboration(candidate, nowMs, options.verifiedSensorIds);
  if (g1.gate1Status !== 'verified') {
    return rejectGauntlet({
      gate1Status: g1.gate1Status,
      gate2Status: 'rejected',
      gate3NoveltyDistance: 0,
      gate4TripwireReady: false,
      rejectionReason: g1.rejectionReason,
    });
  }

  const g2 = await runGate2Critic(candidate, options);
  if (g2.gate2Status !== 'passed') {
    return rejectGauntlet({
      gate1Status: g1.gate1Status,
      gate2Status: 'rejected',
      gate3NoveltyDistance: 0,
      gate4TripwireReady: false,
      rejectionReason: g2.rejectionReason,
    });
  }

  const noveltyIndex = options.noveltyIndex
    ?? buildNoveltyIndex(options.existingInvestigations ?? [], options.intelHistory ?? []);
  const g3 = checkGate3Novelty(candidate, noveltyIndex);
  if (!g3.ok) {
    return rejectGauntlet({
      gate1Status: g1.gate1Status,
      gate2Status: g2.gate2Status,
      gate3NoveltyDistance: g3.gate3NoveltyDistance,
      gate4TripwireReady: false,
      rejectionReason: g3.rejectionReason,
    });
  }

  const g4 = checkGate4TripwireAndForecast(candidate, nowMs);
  if (!g4.gate4TripwireReady) {
    return rejectGauntlet({
      gate1Status: g1.gate1Status,
      gate2Status: g2.gate2Status,
      gate3NoveltyDistance: g3.gate3NoveltyDistance,
      gate4TripwireReady: false,
      rejectionReason: g4.rejectionReason,
    });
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
