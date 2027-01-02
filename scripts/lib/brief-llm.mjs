// Phase 3b: LLM enrichment for the WorldMonitor Brief envelope.
//
// Substitutes the stubbed `whyMatters` per story and the stubbed
// executive summary (`digest.lead` / `digest.threads` / `digest.signals`)
// with Gemini 2.5 Flash output via the existing OpenRouter-backed
// callLLM chain. The LLM provider is pinned to paid openrouter by an exact
// allowedProviders:['openrouter'] list so additions to the shared chain do not
// change the model and editorial voice across environments.
//
// Deliberately:
//   - Pure parse/build helpers are exported for testing without IO.
//   - Cache layer is parameterised (cacheGet / cacheSet) so tests use
//     an in-memory stub and production uses Upstash.
//   - Any failure (null LLM result, parse error, cache hiccup) falls
//     through to the original stub — the brief must always ship.
//
// Cache semantics:
//   - brief:llm:whymatters:v7:{storyHash} — 24h, shared across users
//     for the same story. v4 bumped from v3 alongside the F6
//     date-grounding line: every v3 row was produced from a prompt
//     with no notion of "today" and may state a fabricated year, so
//     v3 rows must not survive the deploy. v2 rows were lead-blind.
//     v7 bumped from v6 with the gemini-3.5-flash-lite move.
//   - brief:llm:digest:v9:{userId|public}:{sensitivity}:{poolHash}
//     — 4h. The canonical synthesis is now ALWAYS produced through
//     this path (formerly split with `generateAISummary` in the
//     digest cron). Material includes profile-SHA, greeting bucket,
//     isPublic flag, and per-story hash so cache hits never serve a
//     differently-ranked or differently-personalised prompt.
//     When isPublic=true, the userId slot in the key is the literal
//     string 'public' so all public-share readers of the same
//     (date, sensitivity, story-pool) hit the same row — no PII in
//     the public cache key. v6 bumped from v5 for the F6
//     date-grounding line (same reason as whymatters v4); v5 landed
//     the grounding validator after the May 12 hallucination — see
//     generateDigestProse header comment. v9 bumped from v8 with the
//     gemini-3.5-flash-lite move.

import { createHash } from 'node:crypto';

import {
  SENTENCE_START_AMBIGUOUS,
  WHY_MATTERS_SYSTEM,
  WHY_MATTERS_V1_MAX_CHARS,
  WHY_MATTERS_V1_MIN_CHARS,
  WHY_MATTERS_V2_MAX_CHARS,
  WHY_MATTERS_V2_MIN_CHARS,
  briefDateLine,
  buildWhyMattersUserPrompt,
  hashBriefStory,
  hasTerminalPunctuation,
  parseWhyMatters,
  checkLeadGrounding,
  leadGroundsAgainstStory,
  validateNoHallucinatedStatusQualifiers,
} from '../../shared/brief-llm-core.js';

// #4921: the grounding spine now lives in shared/brief-llm-core.js — re-export
// for existing consumers of this module.
export { checkLeadGrounding, leadGroundsAgainstStory };
import { sanitizeForPrompt, sanitizeForPromptLine } from '../../server/_shared/llm-sanitize.js';
// Single source of truth for the brief story cap. Both buildDigestPrompt
// and hashDigestInput must slice to this value or the LLM prose drifts
// from the rendered story cards (PR #3389 reviewer P1).
import { MAX_STORIES_PER_USER } from './brief-compose.mjs';
import { createKeyedTurns } from './keyed-turns.mjs';

// The digest cron composes several users at once. Generations whose cache row
// is shared between users take turns per row, so one user pays and the next
// reads the row.
const inTurn = createKeyedTurns();

/**
 * Sanitize the story fields that flow into buildWhyMattersUserPrompt and
 * buildStoryDescriptionPrompt. Mirrors
 * server/worldmonitor/intelligence/v1/brief-why-matters-prompt.ts
 * sanitizeStoryFields — the legacy Railway fallback path must apply the
 * same defense as the analyst endpoint, since this is exactly what runs
 * when the endpoint misses / returns null / throws.
 *
 * `description` is included because the RSS-description fix (2026-04-24)
 * now threads untrusted article bodies into the description prompt as
 * grounding context. Without sanitising it, a hostile feed's
 * `<description>` is an unsanitised injection vector — the asymmetry with
 * whyMatters (already sanitised) was a latent bug, fixed here.
 *
 * Kept local (not promoted to brief-llm-core.js) because llm-sanitize.js
 * only lives in server/_shared and the edge endpoint already sanitizes
 * before its own buildWhyMattersUserPrompt call.
 *
 * @param {{ headline?: string; source?: string; threatLevel?: string; category?: string; country?: string; description?: string }} story
 */
function sanitizeStoryForPrompt(story) {
  // Line variant (#5881): every field below is rendered as a single
  // `Label: value` row in buildStoryDescriptionPrompt's newline-joined block,
  // so the newline is the delimiter and sanitizeForPrompt -- which preserves a
  // lone newline for prose -- lets one feed value forge an extra field row.
  return {
    headline: sanitizeForPromptLine(story.headline ?? ''),
    source: sanitizeForPromptLine(story.source ?? ''),
    threatLevel: sanitizeForPromptLine(story.threatLevel ?? ''),
    category: sanitizeForPromptLine(story.category ?? ''),
    country: sanitizeForPromptLine(story.country ?? ''),
    description: sanitizeForPromptLine(story.description ?? ''),
  };
}

/**
 * Sanitize the story shape used by the prose description prompt.
 * Metadata remains line-safe because it is rendered as labelled rows, while
 * the RSS description keeps legitimate single newlines for the `Context:`
 * grounding block. The whyMatters prompt uses sanitizeStoryForPrompt because
 * its description is also rendered as a single labelled row.
 *
 * @param {{ headline?: string; source?: string; threatLevel?: string; category?: string; country?: string; description?: string }} story
 */
function sanitizeStoryForDescriptionPrompt(story) {
  return {
    ...sanitizeStoryForPrompt(story),
    description: sanitizeForPrompt(story.description ?? ''),
  };
}

// Re-export for backcompat with existing tests / callers.
export { WHY_MATTERS_SYSTEM, hashBriefStory, parseWhyMatters };
export const buildWhyMattersPrompt = buildWhyMattersUserPrompt;

// ── Tunables ───────────────────────────────────────────────────────────────

const WHY_MATTERS_TTL_SEC = 24 * 60 * 60;
const DIGEST_PROSE_TTL_SEC = 4 * 60 * 60;
const STORY_DESCRIPTION_TTL_SEC = 24 * 60 * 60;
const WHY_MATTERS_CONCURRENCY = 5;

// Pin to openrouter. Ollama isn't deployed in Railway, and pinning keeps the
// brief's editorial voice on one model across environments instead of drifting
// to a fallback provider.
export const BRIEF_LLM_ALLOWED_PROVIDERS = ['openrouter'];

// The brief names its own model rather than inheriting the llm-chain default
// (still google/gemini-2.5-flash for every other consumer). The #4944 bakeoff
// on the production prompts had gemini-2.5-flash fabricate "former President
// Trump" 6/6 on both calls, while gemini-3.5-flash-lite was 0/24 at the same
// price class. BRIEF_LLM_OPENROUTER_MODEL overrides it without a deploy; the
// #4944 U4 brief-voice cutover moves the brief to DeepSeek by editing this
// constant. Any change here bumps all three model-fed cache generations below.
const BRIEF_LLM_OPENROUTER_MODEL = process.env.BRIEF_LLM_OPENROUTER_MODEL || 'google/gemini-3.5-flash-lite';
export const BRIEF_LLM_MODEL_OVERRIDES = { openrouter: BRIEF_LLM_OPENROUTER_MODEL };

// Waits before re-sending a brief LLM call that got no HTTP response. On
// 2026-12-11 this container lost egress three times in 12 minutes, for 30 to
// 70 s each; every call in those bursts failed with a bare "fetch failed" and
// five users got stub briefs. The last send goes out about 90 s after the
// first, past a 70 s outage with margin; HTTP errors and timeouts are not
// retried.
export const BRIEF_LLM_NETWORK_RETRY_DELAYS_MS = [2_000, 8_000, 20_000, 30_000, 30_000];

// ── whyMatters (per story) ─────────────────────────────────────────────────
// The pure helpers (`WHY_MATTERS_SYSTEM`, `buildWhyMattersUserPrompt` (aliased
// to `buildWhyMattersPrompt` for backcompat), `parseWhyMatters`, `hashBriefStory`)
// live in `shared/brief-llm-core.js` so the Vercel-edge endpoint
// (`api/internal/brief-why-matters.ts`) can import them without pulling in
// `node:crypto`. See the `shared/` → `scripts/shared/` mirror convention.

function normalizeAnalystWhyMatters(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  const minChars = Math.min(WHY_MATTERS_V1_MIN_CHARS, WHY_MATTERS_V2_MIN_CHARS);
  const maxChars = Math.max(WHY_MATTERS_V1_MAX_CHARS, WHY_MATTERS_V2_MAX_CHARS);
  if (normalized.length < minChars || normalized.length > maxChars) return null;
  if (/^story flagged by your sensitivity/i.test(normalized)) return null;
  return hasTerminalPunctuation(normalized) ? normalized : null;
}

/**
 * Resolve a `whyMatters` sentence for one story.
 *
 * Four-layer graceful degradation:
 *   1. `deps.callAnalystWhyMatters(story)` — the analyst-context edge
 *      endpoint (brief:llm:whymatters:v11 cache lives there). Preferred.
 *   2. Direct read of the endpoint's v11 envelope cache (#4914) — the
 *      endpoint CALL can fail while its cached envelope is still valid;
 *      reusing it avoids a paid duplicate generation.
 *   3. Legacy direct-Gemini chain: cacheGet (v6) → callLLM → cacheSet.
 *      Runs whenever the analyst call is missing, returns null, or throws.
 *   4. Caller (enrichBriefEnvelopeWithLLM) uses the baseline stub if
 *      this function returns null.
 *
 * Returns null on all-layer failure.
 *
 * @param {object} story
 * @param {{
 *   callLLM: (system: string, user: string, opts: object) => Promise<string|null>;
 *   cacheGet: (key: string) => Promise<unknown>;
 *   cacheSet: (key: string, value: unknown, ttlSec: number) => Promise<void>;
 *   callAnalystWhyMatters?: (story: object) => Promise<string|null>;
 * }} deps
 */
/**
 * One digest run asks for the same story's whyMatters once per recipient:
 * on 2026-12-24 a single run made 5,001 endpoint calls for 61 distinct story
 * hashes, 4,992 of them cache hits that still cost a Vercel invocation each.
 * This wrapper shares one in-flight or settled call per key for the life of
 * the process (one cron run). A null result or a throw is dropped, so the next
 * caller with that key calls again, as it did before. A null key opts out.
 *
 * @template A, R
 * @param {(arg: A) => Promise<R | null>} fn
 * @param {(arg: A) => string | null} keyOf
 * @returns {(arg: A) => Promise<R | null>}
 */
export function memoizeSuccessfulCalls(fn, keyOf) {
  const memo = new Map();
  return (arg) => {
    const key = keyOf(arg);
    if (key == null) return fn(arg);
    const known = memo.get(key);
    if (known) return known;
    const call = Promise.resolve()
      .then(() => fn(arg))
      .then(
        (value) => {
          if (value == null) memo.delete(key);
          return value;
        },
        (err) => {
          memo.delete(key);
          throw err;
        },
      );
    memo.set(key, call);
    return call;
  };
}

export async function generateWhyMatters(story, deps) {
  return inTurn(`why:${await hashBriefStory(story)}`, () => resolveWhyMatters(story, deps));
}

async function resolveWhyMatters(story, deps) {
  // Priority path: analyst endpoint. It owns its own cache and has
  // ALREADY validated the output via parseWhyMatters (gemini path) or
  // parseWhyMattersV2 (analyst path, multi-sentence). We must NOT
  // re-parse here with the narrower v1 parser — v2 intentionally permits
  // longer multi-sentence output. Trust the wire shape; only reject an
  // obviously-bad payload (empty, stub
  // echo, incomplete sentence, or length outside either parser's bounds).
  if (typeof deps.callAnalystWhyMatters === 'function') {
    try {
      const analystOut = await deps.callAnalystWhyMatters(story);
      const normalized = normalizeAnalystWhyMatters(analystOut);
      if (normalized) return normalized;
      if (typeof analystOut === 'string') {
        console.warn(
          `[brief-llm] callAnalystWhyMatters → fallback: endpoint returned out-of-bounds, stub, or incomplete prose (len=${analystOut.trim().length})`,
        );
      } else {
        const responseType = analystOut === null ? 'null' : typeof analystOut;
        console.warn(
          `[brief-llm] callAnalystWhyMatters → fallback: endpoint returned no usable string (type=${responseType})`,
        );
      }
    } catch (err) {
      console.warn(
        `[brief-llm] callAnalystWhyMatters → fallback: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // #4914: before paying a direct-Gemini generation, check the analyst
  // endpoint's OWN cache namespace. api/internal/brief-why-matters.ts
  // stores its envelope at brief:llm:whymatters:v11:{hash} under the same
  // hashBriefStory identity — when the endpoint CALL failed transiently
  // (or no endpoint is configured), the story may already have a paid,
  // validated envelope sitting in Redis. Read-only: this fallback's own
  // fallback output stays in the legacy v6 namespace below, so the
  // two prompt contracts never cross-contaminate in the write direction.
  const storyHash = await hashBriefStory(story);
  try {
    const v11 = await deps.cacheGet(`brief:llm:whymatters:v11:${storyHash}`);
    if (v11 && typeof v11 === 'object') {
      const normalized = normalizeAnalystWhyMatters(v11.whyMatters);
      if (normalized) return normalized;
    }
  } catch { /* treat as miss */ }

  // Fallback path: legacy direct-Gemini chain with the v4 cache.
  // Bumped v3→v4 on 2026-05-14 alongside the F6 date-grounding line:
  // every v3 row was produced from a buildWhyMattersPrompt prompt with
  // no notion of "today", so a v3 row may state a fabricated year
  // (the bug F6 fixes). Serving v3 on a cache hit would keep shipping
  // that fabrication for the 24h TTL — the prefix bump forces a clean
  // cold-start through the date-grounded prompt on first tick after
  // deploy. (v2→v3 was the 2026-04-24 RSS-description fix.) Entries
  // expire in ≤24h so the prior prefix ages out without a DEL sweep.
  //
  // v4→v5: 2026-05-17 PR #3751. `hashBriefStory` folds `story.category`
  // into the key; pre-PR every story carried 'General' (no category was
  // persisted on story:track:v1), post-PR carries the per-story
  // Title-Cased EventCategory value. Every v4 cache row is now stale.
  // Bump invalidates them cleanly.
  //
  // v5→v6: 2026-07-10 issue #5168. v5 rows were written before the Railway
  // provider chain rejected finish_reason=length, so an abbreviation-ending
  // token clip could be cached as an apparently complete sentence. The old
  // rows carry no completion metadata and cannot be distinguished safely.
  //
  // v6→v7: 2026-09-21 issue #4944. The brief's prose model moved from
  // google/gemini-2.5-flash to google/gemini-3.5-flash-lite. Every v6 row
  // holds the old model's prose, fabricated actor names included, and would
  // keep shipping it for the full 24h TTL.
  const key = `brief:llm:whymatters:v7:${storyHash}`;
  try {
    const hit = await deps.cacheGet(key);
    const parsedHit = parseWhyMatters(hit);
    if (parsedHit) return parsedHit;
  } catch { /* cache miss is fine */ }
  // Sanitize story fields before interpolating into the prompt. The analyst
  // endpoint already does this; without it the Railway fallback path was an
  // unsanitized injection vector for any future untrusted `source` / `headline`.
  const { system, user } = buildWhyMattersPrompt(sanitizeStoryForPrompt(story));
  let text = null;
  try {
    text = await deps.callLLM(system, user, {
      maxTokens: 120,
      temperature: 0.4,
      timeoutMs: 10_000,
      allowedProviders: BRIEF_LLM_ALLOWED_PROVIDERS,
      modelOverrides: BRIEF_LLM_MODEL_OVERRIDES,
      networkRetryDelaysMs: BRIEF_LLM_NETWORK_RETRY_DELAYS_MS,
      stage: 'brief-whymatters-cron',
    });
  } catch {
    return null;
  }
  const parsed = parseWhyMatters(text);
  if (!parsed) return null;
  try {
    await deps.cacheSet(key, parsed, WHY_MATTERS_TTL_SEC);
  } catch { /* cache write failures don't matter here */ }
  return parsed;
}

// ── Per-story description (replaces title-verbatim fallback) ──────────────

const STORY_DESCRIPTION_SYSTEM =
  'You are the editor of WorldMonitor Brief, a geopolitical intelligence magazine. ' +
  'Given the story attributes below, write ONE concise sentence (16–30 words) that ' +
  'describes the development itself — not why it matters, not the reader reaction. ' +
  'Editorial, serious, past/present tense, named actors where possible. Do NOT ' +
  'repeat the headline verbatim. No preamble, no quotes, no questions, no markdown, ' +
  'no hedging. One sentence only.';

/**
 * @param {{ headline: string; source: string; category: string; country: string; threatLevel: string; description?: string }} story
 * @returns {{ system: string; user: string }}
 */
export function buildStoryDescriptionPrompt(story) {
  // Grounding context: when the RSS feed carried a real description
  // (post-RSS-description fix, 2026-04-24), interpolate it as `Context:`
  // between the metadata block and the "One editorial sentence" instruction.
  // This is the actual fix for the named-actor hallucination class — the LLM
  // now has the article's body to paraphrase instead of filling role-label
  // headlines from its parametric priors. Skip when description is empty or
  // normalise-equal to the headline (no grounding value; parser already
  // filters this but the prompt builder is a second belt-and-braces check).
  const normalise = /** @param {string} x */ (x) => x.trim().toLowerCase().replace(/\s+/g, ' ');
  const rawDescription = typeof story.description === 'string' ? story.description.trim() : '';
  const contextUseful = rawDescription.length > 0
    && normalise(rawDescription) !== normalise(story.headline ?? '');
  const contextLine = contextUseful ? `Context: ${rawDescription.slice(0, 400)}` : null;

  // Guard at the composition site, not only at the caller (#5881). The
  // production caller passes sanitizeStoryForPrompt(story), but a builder whose
  // safety depends on that is one new call site away from a hole -- and these
  // rows are newline-joined, so one feed newline forges an extra `Key: value`
  // row the model reads as a real field.
  const lines = [
    `Headline: ${sanitizeForPromptLine(story.headline)}`,
    `Source: ${sanitizeForPromptLine(story.source)}`,
    `Severity: ${sanitizeForPromptLine(story.threatLevel)}`,
    `Category: ${sanitizeForPromptLine(story.category)}`,
    `Country: ${sanitizeForPromptLine(story.country)}`,
    // NOT line-sanitized, deliberately. This is the one free-prose sink in the
    // block -- the article body, whose internal newlines are legitimate
    // grounding text -- and #5857's rule is to keep sanitizeForPrompt on prose.
    // tests/brief-llm.test.mjs:1788 locks that contract on purpose. It does
    // leave a residual: Context is composed into the same newline-joined block
    // as the rows above, so a newline in the body can still forge a trailing
    // `Key: value` row. Closing that means rendering the body under its own
    // structural header instead of as a labelled row, which is a prompt-shape
    // change rather than a sanitizer fix. Flagged in #5881 rather than done
    // silently here.
    ...(contextLine ? [contextLine] : []),
    '',
    'One editorial sentence describing what happened (not why it matters):',
  ];
  return { system: STORY_DESCRIPTION_SYSTEM, user: lines.join('\n') };
}

// A decimal point ("1.5") is never followed by whitespace, so the lookahead
// skips it. A period after an abbreviation or initial only ends the sentence
// when the next word looks like a new sentence; this keeps "U.S. Treasury",
// "Jane Q. Public" and "Dr. Ada" together while cutting "Acme Inc. It...",
// "plan B. Officials..." and "the U.S. It..." (#13062).
const DESCRIPTION_SENTENCE_END_RE = /[.!?](?=["'’”)\]]*(?:\s|$))/g;
const DESCRIPTION_ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'gen', 'col', 'lt', 'sen', 'rep', 'gov', 'st', 'vs', 'no',
  'inc', 'ltd', 'co', 'corp', 'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept',
  'oct', 'nov', 'dec', 'etc', 'jr', 'sr', 'al',
]);
// Titles, versus/number signs, and the Latin exemplifiers normally continue
// into a name, number, or example rather than ending a sentence.
const DESCRIPTION_CONTINUATION_ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'gen', 'col', 'lt', 'sen', 'rep', 'gov', 'st', 'vs', 'no',
  'e.g', 'i.e',
]);
// Company suffixes and the like can end a sentence before any capitalised
// word; e.g. "Acme Inc. It..." vs the continuation "Acme Inc. said...".
const DESCRIPTION_TERMINAL_ABBREVIATIONS = new Set([
  'inc', 'ltd', 'co', 'corp', 'etc', 'jr', 'sr',
]);
// A company suffix can also introduce an executive title ("Acme Inc. CEO
// Jane Smith"); that is still the same noun phrase, not a sentence break.
const DESCRIPTION_TITLE_CONTINUATIONS = new Set([
  'ceo', 'cfo', 'coo', 'cto', 'cmo', 'chief', 'chair', 'chairman', 'chairwoman',
  'president', 'founder', 'director', 'manager', 'spokesman', 'spokeswoman', 'spokesperson',
]);
// The shared set covers common sentence-opening function words. "officials"
// is a frequent newsroom subject that follows sentence-ending abbreviations
// in this feed and is not in that conservative list.
const DESCRIPTION_SENTENCE_STARTERS = new Set([...SENTENCE_START_AMBIGUOUS, 'officials']);

/**
 * Whether the period at `periodIndex` ends the sentence.
 *
 * @param {string} text
 * @param {number} periodIndex
 */
function descriptionPeriodEndsSentence(text, periodIndex) {
  const before = text.slice(0, periodIndex);
  const dotted = /((?:\p{L}+\.)+\p{L})$/u.exec(before)?.[1] ?? '';
  const word = /([\p{L}]+)$/u.exec(before)?.[1] ?? '';
  const lower = word.toLowerCase();
  const dottedLower = dotted.toLowerCase();
  const isAbbreviation = word.length === 1 || DESCRIPTION_ABBREVIATIONS.has(lower) || dotted !== '';
  if (!isAbbreviation) return true;
  if (
    DESCRIPTION_CONTINUATION_ABBREVIATIONS.has(lower) ||
    DESCRIPTION_CONTINUATION_ABBREVIATIONS.has(dottedLower)
  ) {
    return false;
  }
  const nextMatch = /^[^\p{L}\p{N}]*([\p{L}\p{N}]+)(\.)?/u.exec(text.slice(periodIndex + 1));
  const next = nextMatch?.[1] ?? '';
  const nextIsInitial = nextMatch?.[2] === '.' && next.length === 1;
  if (!next) return true;
  if (!/^\p{Lu}/u.test(next)) return false;
  if (DESCRIPTION_TERMINAL_ABBREVIATIONS.has(lower)) {
    return !DESCRIPTION_TITLE_CONTINUATIONS.has(next.toLowerCase());
  }
  if (nextIsInitial) return false;
  return DESCRIPTION_SENTENCE_STARTERS.has(next.toLowerCase());
}

/**
 * Parse + validate the LLM story-description output. Rejects empty
 * responses, boilerplate preambles that slipped through the system
 * prompt, outputs that trivially echo the headline (sanity guard
 * against models that default to copying the prompt), and lengths
 * that drift far outside the prompted range.
 *
 * @param {unknown} text
 * @param {string} [headline]  used to detect headline-echo drift
 * @param {string} [groundText]  RSS body; with the headline, the ground for
 *   status qualifiers ("former President X") the model may not introduce
 * @returns {string | null}
 */
export function parseStoryDescription(text, headline, groundText) {
  if (typeof text !== 'string') return null;
  let s = text.trim();
  if (!s) return null;
  s = s.replace(/^[\u201C"']+/, '').replace(/[\u201D"']+$/, '').trim();
  let sentence = s;
  for (const match of s.matchAll(DESCRIPTION_SENTENCE_END_RE)) {
    if (match[0] === '.' && !descriptionPeriodEndsSentence(s, match.index)) continue;
    sentence = s.slice(0, match.index + 1).trim();
    break;
  }
  if (sentence.length < 40 || sentence.length > 400) return null;
  if (typeof headline === 'string') {
    const normalise = /** @param {string} x */ (x) => x.trim().toLowerCase().replace(/\s+/g, ' ');
    // Reject outputs that are a verbatim echo of the headline — that
    // is exactly the fallback we're replacing, shipping it as
    // "LLM enrichment" would be dishonest about cache spend.
    if (normalise(sentence) === normalise(headline)) return null;
    const ground = [headline, groundText].filter((x) => typeof x === 'string' && x.length > 0).join('\n');
    const check = validateNoHallucinatedStatusQualifiers(sentence, ground);
    if (!check.ok) {
      console.warn(`[brief-llm] status-qualifier gate: rejected description (${check.hallucinated.join(' | ')})`);
      return null;
    }
  }
  return sentence;
}

// One per cron run. Use the full raw inputs to hashBriefStory, including
// the text used for validation beyond the prompt's 400-character excerpt.
export function createStoryDescriptionMemo(deps) {
  const keyOf = ({ headline, source, threatLevel, category, country, description }) =>
    JSON.stringify([headline, source, threatLevel, category, country, description]);
  const describeOnce = memoizeSuccessfulCalls((story) => generateStoryDescription(story, deps), keyOf);
  // In turn, so a failed generation is retried by the next user instead of
  // being shared with every user waiting on it.
  return (story) => inTurn(`desc:${keyOf(story)}`, () => describeOnce(story));
}

/**
 * Resolve a description sentence for one story via cache → LLM.
 * Returns null on any failure; caller falls back to the composer's
 * baseline (cleaned headline) rather than shipping with a placeholder.
 *
 * @param {object} story
 * @param {{
 *   callLLM: (system: string, user: string, opts: object) => Promise<string|null>;
 *   cacheGet: (key: string) => Promise<unknown>;
 *   cacheSet: (key: string, value: unknown, ttlSec: number) => Promise<void>;
 * }} deps
 */
export async function generateStoryDescription(story, deps) {
  // Shares hashBriefStory() with whyMatters — the key prefix
  // (`brief:llm:description:v4:`) is what separates the two cache
  // namespaces; the material is the six fields including description.
  // Bumped v1→v2 on 2026-04-24 alongside the RSS-description fix so
  // cached pre-grounding output (hallucinated named actors from
  // headline-only prompts) is evicted. hashBriefStory itself includes
  // description in the hash material, so content drift invalidates
  // naturally too — the prefix bump is belt-and-braces.
  //
  // v2→v3: 2026-05-17 PR #3751. `hashBriefStory` folds `story.category`
  // into the hash material — same story-shape change as whymatters
  // v4→v5. Pre-PR every category was 'General'; post-PR carries the
  // per-story Title-Cased EventCategory. Bump invalidates v2 entries.
  //
  // v3→v4: 2026-09-21 issue #4944. The brief's prose model moved from
  // google/gemini-2.5-flash to google/gemini-3.5-flash-lite. Every v3 row
  // holds the old model's prose and would serve it for the full 24h TTL.
  const key = `brief:llm:description:v4:${await hashBriefStory(story)}`;
  try {
    const hit = await deps.cacheGet(key);
    if (typeof hit === 'string') {
      // Revalidate on cache hit so a pre-fix bad row (short, echo,
      // malformed) can't flow into the envelope unchecked.
      const valid = parseStoryDescription(hit, story.headline, story.description);
      if (valid) return valid;
    }
  } catch { /* cache miss is fine */ }
  // Sanitise the story BEFORE building the prompt. `description` (RSS body)
  // is untrusted input; without sanitisation, a hostile feed's
  // `<description>` would be an injection vector. The whyMatters path
  // already does this — keep the two symmetric.
  const { system, user } = buildStoryDescriptionPrompt(sanitizeStoryForDescriptionPrompt(story));
  let text = null;
  try {
    text = await deps.callLLM(system, user, {
      maxTokens: 140,
      temperature: 0.4,
      timeoutMs: 10_000,
      allowedProviders: BRIEF_LLM_ALLOWED_PROVIDERS,
      modelOverrides: BRIEF_LLM_MODEL_OVERRIDES,
      networkRetryDelaysMs: BRIEF_LLM_NETWORK_RETRY_DELAYS_MS,
      stage: 'brief-description-cron',
    });
  } catch {
    return null;
  }
  const parsed = parseStoryDescription(text, story.headline, story.description);
  if (!parsed) return null;
  try {
    await deps.cacheSet(key, parsed, STORY_DESCRIPTION_TTL_SEC);
  } catch { /* ignore */ }
  return parsed;
}

// ── Digest prose (canonical synthesis) ─────────────────────────────────────
//
// This is the single LLM call that produces the brief's executive summary.
// All channels (email HTML, plain-text, Telegram, Slack, Discord, webhook)
// AND the magazine's `digest.lead` read the same string from this output.
// The cron orchestration layer also produces a separate non-personalised
// `publicLead` via `generateDigestProsePublic` for the share-URL surface.

const DIGEST_PROSE_SYSTEM_BASE =
  'You are the chief editor of WorldMonitor Brief. Given a ranked list of ' +
  "today's top stories for a reader, produce EXACTLY this JSON and nothing " +
  'else (no markdown, no code fences, no preamble):\n' +
  '{\n' +
  '  "lead": "<2–3 sentences. The FIRST sentence MUST name the single most ' +
  "impactful development by its specific actor and event (e.g. \"Pentagon " +
  "chief Hegseth declared the US blockade on Iran is going global\"), NOT " +
  'an editorial framing about "geopolitical tensions" or "shifting ' +
  'landscapes". Subsequent sentences may give brief context about THE SAME ' +
  'story (causes, stakes, prior developments). Reference a SECOND story ONLY ' +
  'when there is a substantive link to the primary one (shared actor, causal ' +
  'connection, direct policy consequence, same geographic theatre). NEVER ' +
  'staple unrelated stories together using weak temporal connectives like ' +
  '"This comes as", "Meanwhile", "At the same time", "In other news", or ' +
  '"Elsewhere" — those produce editorially incoherent leads that mention two ' +
  'unrelated events in one sentence without explaining why they belong ' +
  'together. If two top stories are unrelated, just lead with the most ' +
  'impactful one and let the threads list cover the rest. No vapid hedging.>",\n' +
  '  "threads": [\n' +
  '    { "tag": "<one-word editorial category e.g. Energy, Diplomacy, Climate>", ' +
  '"teaser": "<one sentence naming a SPECIFIC event or actor — e.g. ' +
  '\\"Hegseth fired Navy Secretary Phelan amid Iran-policy rift\\" — NOT ' +
  'generic phrasing like \\"tensions continue to develop\\".>" }\n' +
  '  ],\n' +
  '  "signals": ["<forward-looking imperative phrase, <=14 words, naming a ' +
  'specific watch-item — e.g. \\"Watch for direct US-Iran naval engagement ' +
  'in the Strait of Hormuz\\".>"],\n' +
  '  "rankedStoryHashes": ["<short hash from the [h:XXXX] prefix of the most ' +
  'important story>", "..."]\n' +
  '}\n' +
  'BANNED phrasing (do NOT use any of these — they are vapid editorial ' +
  'filler that hides which events actually matter): "the global stage", ' +
  '"buzzing with developments", "intricate shifts", "evolving landscape", ' +
  '"navigating", "discerning reader", "continues to simmer", "shape the ' +
  'coming months", "strategic importance".\n' +
  'BANNED stitching phrases (do NOT use any of these to staple two stories ' +
  'together in the lead — they signal unrelated content awkwardly joined): ' +
  '"this comes as", "this declaration comes as", "this announcement comes as", ' +
  '"meanwhile", "at the same time", "in other news", "elsewhere", "across the ' +
  'world", "on another front", "in a separate development". If two stories ' +
  'are not substantively linked (no shared actor, no causal connection, no ' +
  'direct policy consequence, no same geographic theatre), do NOT stitch them ' +
  'into one sentence — lead with the more impactful one alone.\n' +
  'Threads: 3–6 items reflecting actual clusters in the stories. ' +
  'Signals: 2–4 items, forward-looking. ' +
  'rankedStoryHashes: at least the top 3 stories by editorial importance, ' +
  'using the short hash from each story line (the value inside [h:...]). ' +
  'Lead with the single most impactful development NAMED. Lead under 250 words.';

/**
 * Compute a coarse greeting bucket for cache-key stability.
 * Greeting strings can vary in punctuation/capitalisation across
 * locales; the bucket collapses them to one of three slots so the
 * cache key only changes when the time-of-day window changes.
 *
 * Unrecognised greetings (locale-specific phrases the keyword
 * heuristic doesn't match, empty strings after locale changes,
 * non-string inputs) collapse to the literal `''` slot. This is
 * INTENTIONAL — it's a stable fourth bucket, not a sentinel for
 * "missing data". A user whose greeting flips between a recognised
 * value (e.g. "Good morning") and an unrecognised one (e.g. a
 * locale-specific phrase) will get different cache keys, which is
 * correct: those produce visibly different leads. Greptile P2 on
 * PR #3396 raised the visibility, kept the behaviour.
 *
 * @param {string|null|undefined} greeting
 * @returns {'morning' | 'afternoon' | 'evening' | ''}
 */
export function greetingBucket(greeting) {
  if (typeof greeting !== 'string') return '';
  const g = greeting.toLowerCase();
  if (g.includes('morning')) return 'morning';
  if (g.includes('afternoon')) return 'afternoon';
  if (g.includes('evening') || g.includes('night')) return 'evening';
  return '';
}

/**
 * @typedef {object} DigestPromptCtx
 * @property {string|null} [profile]   formatted user profile lines, or null for non-personalised
 * @property {string|null} [greeting]  e.g. "Good morning", or null for non-personalised
 * @property {boolean}     [isPublic]  true = strip personalisation, build a generic lead
 * @property {string}      [todayIso]  ISO date for the date-grounding line; defaults to today (UTC)
 */

/**
 * Build the digest-prose prompt. When `ctx.profile` / `ctx.greeting`
 * are present (and `ctx.isPublic !== true`), the prompt asks the
 * model to address the reader by their watched assets/regions and
 * open with the greeting. Otherwise the prompt produces a generic
 * editorial brief safe for share-URL surfaces.
 *
 * Per-story line format includes a stable short-hash prefix:
 *   `01 [h:abc12345] [CRITICAL] Headline — Category · Country · Source`
 * The model emits `rankedStoryHashes` referencing those short hashes
 * so the cron can re-order envelope.stories before the cap.
 *
 * @param {Array<{ hash?: string; headline: string; threatLevel: string; category: string; country: string; source: string }>} stories
 * @param {string} sensitivity
 * @param {DigestPromptCtx} [ctx]
 * @returns {{ system: string; user: string }}
 */
export function buildDigestPrompt(stories, sensitivity, ctx = {}) {
  const isPublic = ctx?.isPublic === true;
  const profile = !isPublic && typeof ctx?.profile === 'string' ? ctx.profile.trim() : '';
  const greeting = !isPublic && typeof ctx?.greeting === 'string' ? ctx.greeting.trim() : '';

  const lines = stories.slice(0, MAX_STORIES_PER_USER).map((s, i) => {
    const n = String(i + 1).padStart(2, '0');
    const sev = sanitizeForPromptLine(s.threatLevel ?? '').toUpperCase();
    // Short hash prefix — first 8 chars of digest story hash. Keeps
    // the prompt compact while remaining collision-free for ≤30
    // stories. Stories without a hash fall back to position-based
    // 'p<NN>' so the prompt is always well-formed.
    const shortHash = typeof s.hash === 'string' && s.hash.length >= 8
      ? s.hash.slice(0, 8)
      : `p${n}`;
    // Sanitize at the composition site, not upstream (#5881): these rows are
    // newline-joined and the model is asked to key its output off [h:<hash>],
    // so a feed newline can forge a numbered story row with an attacker-chosen
    // hash. brief-compose.mjs sanitizes these fields before they get here, but
    // with sanitizeHeadline/sanitizeForPrompt, both of which keep a lone
    // newline -- the delimiter guard has to live where the delimiter is.
    return `${n}. [h:${shortHash}] [${sev}] ${sanitizeForPromptLine(s.headline)} — ${sanitizeForPromptLine(s.category)} · ${sanitizeForPromptLine(s.country)} · ${sanitizeForPromptLine(s.source)}`;
  });

  const userParts = [
    `Reader sensitivity level: ${sensitivity}`,
  ];
  if (greeting) {
    userParts.push('', `Open the lead with: "${greeting}."`);
  }
  if (profile) {
    userParts.push('', 'Reader profile (use to personalise lead and signals):', profile);
  }
  userParts.push('', "Today's surfaced stories (ranked):", ...lines);

  // F6: the static system prompt has no notion of "now" — without an
  // explicit date the model fabricates years (a May 2026 brief shipped
  // a "deploy ... in 2024" line). briefDateLine pins the current date.
  return {
    system: `${DIGEST_PROSE_SYSTEM_BASE}\n${briefDateLine(ctx?.todayIso)}`,
    user: userParts.join('\n'),
  };
}

// Back-compat alias for tests that import the old constant name.
export const DIGEST_PROSE_SYSTEM = DIGEST_PROSE_SYSTEM_BASE;

/**
 * Strict shape check for a parsed digest-prose object. Used by BOTH
 * parseDigestProse (fresh LLM output) AND generateDigestProse's
 * cache-hit path, so a bad row written under an older/buggy version
 * can't poison the envelope at SETEX time. Returns a **normalised**
 * copy of the object on success, null on any shape failure — never
 * returns the caller's object by reference so downstream writes
 * can't observe internal state.
 *
 * v3 (2026-04-25): adds optional `rankedStoryHashes` — short hashes
 * (≥4 chars each) that the orchestration layer maps back to digest
 * story `hash` values to re-order envelope.stories before the cap.
 * Field is optional so v2-shaped cache rows still pass validation
 * during the rollout window — they just don't carry ranking signal.
 *
 * v5 (2026-05-12): when `stories` is supplied, additionally runs
 * checkLeadGrounding. A shape-valid but content-fabricated lead
 * (proper nouns absent from every input headline) is rejected so
 * the caller falls through to L2/L3 instead of shipping the
 * hallucination. Back-compat: omitted/empty `stories` skips the
 * grounding check, preserving the original 1-arg behavior for
 * callers that don't have the source pool in hand.
 *
 * #8438: always drops lead sentences that match a banned stitching
 * stem (`comes as`, `occurs as`, `meanwhile`, …). The prompt already
 * listed exact variants and 24/24 production-prompt samples still
 * opened with "This development comes as" or "occurs as". The gate
 * is stem-keyed, not variant-keyed, and does not need a stories pool.
 *
 * @param {unknown} obj
 * @param {Array<{ headline?: string }>} [stories]  source pool used to
 *   ground-check the lead. Optional for back-compat.
 * @returns {{ lead: string; threads: Array<{tag:string;teaser:string}>; signals: string[]; rankedStoryHashes: string[] } | null}
 */
export function validateDigestProseShape(obj, stories) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;

  let lead = typeof obj.lead === 'string' ? obj.lead.trim() : '';
  if (lead.length < 40 || lead.length > 1500) return null;

  const rawThreads = Array.isArray(obj.threads) ? obj.threads : [];
  let threads = rawThreads
    .filter((t) => t && typeof t.tag === 'string' && typeof t.teaser === 'string')
    .map((t) => ({
      tag: t.tag.trim().slice(0, 40),
      teaser: t.teaser.trim().slice(0, 220),
    }))
    .filter((t) => t.tag.length > 0 && t.teaser.length > 0)
    .slice(0, 6);
  if (threads.length < 1) return null;

  // The prompt instructs the model to produce signals of "<=14 words,
  // forward-looking imperative phrase". Enforce both a word cap (with
  // a small margin of 4 words for model drift and compound phrases)
  // and a byte cap — a 30-word "signal" would render as a second
  // paragraph on the signals page, breaking visual rhythm. Previously
  // only the byte cap was enforced, allowing ~40-word signals to
  // sneak through when the model ignored the word count.
  const rawSignals = Array.isArray(obj.signals) ? obj.signals : [];
  const signals = rawSignals
    .filter((x) => typeof x === 'string')
    .map((x) => x.trim())
    .filter((x) => {
      if (x.length === 0 || x.length >= 220) return false;
      const words = x.split(/\s+/).filter(Boolean).length;
      return words <= 18;
    })
    .slice(0, 6);

  // rankedStoryHashes: optional. When present, must be array of
  // non-empty short-hash strings (≥4 chars). Each entry trimmed and
  // capped to 16 chars (the prompt emits 8). Length capped to
  // MAX_STORIES_PER_USER × 2 to bound prompt drift.
  const rawRanked = Array.isArray(obj.rankedStoryHashes) ? obj.rankedStoryHashes : [];
  const rankedStoryHashes = rawRanked
    .filter((x) => typeof x === 'string')
    .map((x) => x.trim().slice(0, 16))
    .filter((x) => x.length >= 4)
    .slice(0, MAX_STORIES_PER_USER * 2);

  // Stitching-phrase repair is a shape gate: the stems are banned
  // connectives, not claims that need a stories pool. Run it before
  // the status-qualifier / grounding block so a glue sentence that
  // also carries a fabricated qualifier is dropped once, for the
  // connective, even when the qualifier would have been licensed.
  const stitch = repairLeadStitchingPhrases(lead);
  if (stitch.dropped.length > 0) {
    console.warn(`[brief-llm] stitching-phrase gate: dropped lead sentence(s) (${stitch.dropped.join(' | ')})`);
  }
  lead = stitch.lead;
  if (lead.length < 40) return null;

  // Status-qualifier repair, then the v5 grounding gate. Run AFTER
  // shape normalisation so the synthesis we evaluate is the same shape
  // the renderer would see — both inspect `lead` and `threads[].teaser`,
  // already trimmed and capped above.
  if (Array.isArray(stories) && stories.length > 0) {
    const ground = stories.slice(0, MAX_STORIES_PER_USER).map(storyGroundText);
    const repaired = repairLeadStatusQualifiers(lead, ground);
    if (repaired.dropped.length > 0) {
      console.warn(`[brief-llm] status-qualifier gate: dropped lead sentence(s) (${repaired.dropped.join(' | ')})`);
    }
    lead = repaired.lead;
    if (lead.length < 40) return null;
    threads = threads.filter((t) => {
      const check = validateNoHallucinatedStatusQualifiers(t.teaser, ground);
      if (!check.ok) console.warn(`[brief-llm] status-qualifier gate: dropped teaser (${check.hallucinated.join(' | ')})`);
      return check.ok;
    });
    if (threads.length < 1) return null;
    const groundingOpts = (repaired.dropped.length > 0 || stitch.dropped.length > 0)
      ? { combinedThreshold: 1 }
      : {};
    if (!checkLeadGrounding({ lead, threads }, stories, MAX_STORIES_PER_USER, groundingOpts)) return null;
  }

  return { lead, threads, signals, rankedStoryHashes };
}

/** @param {{ headline?: unknown; description?: unknown }} story */
function storyGroundText(story) {
  return [story?.headline, story?.description]
    .filter((x) => typeof x === 'string' && x.length > 0)
    .join('\n');
}

const LEAD_SENTENCE_SPLIT = /(?<=(?<!\b\p{Lu})[.!?])\s+/u;

// Stem list, not the prompt's exact variants. "This development comes as"
// and "This development occurs as" were the 24/24 Sep 20 near-misses;
// listing "this comes as" / "this declaration comes as" in the prompt
// did not catch them. Word-bounded so "becomes as" is not a hit.
const LEAD_STITCHING_STEM_RE = /\b(?:comes as|occurs as|meanwhile|at the same time|in other news|elsewhere|on another front|in a separate development)\b/i;

// LEAD_SENTENCE_SPLIT leaves "U.S. Navy" intact by not breaking after a
// single capital + period. The same lookbehind glues a following stitch
// sentence onto "... at the U.N. This development comes as ...". Split
// that case only here, and only when the next words are a stitch opener,
// so status-qualifier repair keeps the shared splitter.
const STITCH_AFTER_INITIALISM_SPLIT =
  /(?<=\b(?:\p{Lu}\.)+)\s+(?=(?:This|Meanwhile|Elsewhere|At the same time|In other news|On another front|In a separate development)\b)/iu;

/**
 * @param {string} lead
 * @returns {string[]}
 */
function splitLeadSentencesForStitching(lead) {
  const parts = [];
  for (const coarse of lead.split(LEAD_SENTENCE_SPLIT)) {
    parts.push(...coarse.split(STITCH_AFTER_INITIALISM_SPLIT));
  }
  return parts;
}

/**
 * @param {string} lead
 * @returns {{ lead: string; dropped: string[] }}
 */
function repairLeadStitchingPhrases(lead) {
  if (!LEAD_STITCHING_STEM_RE.test(lead)) return { lead, dropped: [] };
  const dropped = [];
  const kept = [];
  for (const sentence of splitLeadSentencesForStitching(lead)) {
    if (LEAD_STITCHING_STEM_RE.test(sentence)) dropped.push(sentence);
    else kept.push(sentence);
  }
  return { lead: kept.join(' ').trim(), dropped };
}

/**
 * @param {string} lead
 * @param {string[]} ground  one entry per pool story
 * @returns {{ lead: string; dropped: string[] }}
 */
function repairLeadStatusQualifiers(lead, ground) {
  const whole = validateNoHallucinatedStatusQualifiers(lead, ground);
  if (whole.ok) return { lead, dropped: [] };
  const kept = lead.split(LEAD_SENTENCE_SPLIT).filter((s) => validateNoHallucinatedStatusQualifiers(s, ground).ok);
  const repaired = kept.join(' ');
  if (!validateNoHallucinatedStatusQualifiers(repaired, ground).ok) return { lead: '', dropped: whole.hallucinated };
  return { lead: repaired, dropped: whole.hallucinated };
}

const DIGEST_FENCE_START = /^```(?:json)?\s*/i;
const DIGEST_FENCE_END = /\s*```$/;
const DIGEST_GREETING_LINE = /^good\s+(?:morning|afternoon|evening|night)(?:[.!])?$/i;

function stripDigestFences(text) {
  return text.replace(DIGEST_FENCE_START, '').replace(DIGEST_FENCE_END, '').trim();
}

function normalizeGreetingCore(s) {
  return s.trim().replace(/[.!]+$/u, '').replace(/\s+/g, ' ').toLowerCase();
}

/**
 * True for a short time-of-day greeting the prompt injects via
 * `Open the lead with: "${greeting}."`. Only `Good morning` /
 * `Good afternoon` / `Good evening` / `Good night` (optional `.`/`!`)
 * count so an editorial preamble ("Here is the digest:", "This
 * morning") is not peeled onto `digest.lead`.
 *
 * @param {string} line
 */
function isDigestGreetingLine(line) {
  if (typeof line !== 'string') return false;
  const s = line.trim();
  if (!s || s.length > 48 || s.includes('{')) return false;
  return DIGEST_GREETING_LINE.test(s);
}

/**
 * @param {string} line
 * @param {string} expected
 */
function greetingLineMatchesExpected(line, expected) {
  if (typeof line !== 'string' || typeof expected !== 'string') return false;
  const s = line.trim();
  if (!s || s.length > 48 || s.includes('{')) return false;
  const want = normalizeGreetingCore(expected);
  const got = normalizeGreetingCore(s);
  return Boolean(want) && got === want;
}

function normalizeGreetingPrefix(line) {
  return `${line.trim().replace(/[.!]+$/u, '')}.`;
}

function leadAlreadyOpensWithGreeting(lead, greeting) {
  const core = greeting.trim().replace(/[.!]+$/u, '');
  if (!core) return false;
  const escaped = core.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Match at end of lead or any non-word boundary so "Good morning,"
  // (comma) and "Good morning." (period) both count as already open.
  return new RegExp(`^${escaped}(?=$|[^\\p{L}\\p{N}_])`, 'iu').test(lead.trim());
}

/**
 * gemini-2.5-flash sometimes writes the requested greeting on its own
 * line and then the JSON object (#8439). Peel that line so JSON.parse
 * can run; the caller prepends it back onto `lead`.
 *
 * @param {string} text
 * @param {string} [expectedGreeting]
 * @returns {{ json: string; greeting: string }}
 */
function peelLeadingDigestGreeting(text, expectedGreeting) {
  const s = stripDigestFences(text.trim());
  if (!s || s.startsWith('{')) return { json: s, greeting: '' };
  const match = s.match(/^([^\r\n]+)\r?\n+([\s\S]*)$/);
  if (!match) return { json: s, greeting: '' };
  const firstLine = match[1].trim();
  const rest = stripDigestFences(match[2].trim());
  // 3-state: omitted expectedGreeting → tight regex for 2-arg callers;
  // explicit '' → never peel (public / unpersonalised); non-empty →
  // exact match against the requested greeting.
  const isGreeting = typeof expectedGreeting === 'string'
    ? expectedGreeting.trim() !== '' && greetingLineMatchesExpected(firstLine, expectedGreeting)
    : isDigestGreetingLine(firstLine);
  if (!isGreeting || !rest.startsWith('{')) {
    return { json: s, greeting: '' };
  }
  return { json: rest, greeting: firstLine };
}

/**
 * @param {unknown} text
 * @param {Array<{ headline?: string }>} [stories]  forwarded to
 *   validateDigestProseShape so fresh LLM output is grounding-checked
 *   the same way cache hits are.
 * @param {string} [expectedGreeting]  when a string, peel the first line
 *   only if it matches this greeting (trim / case / trailing punct).
 *   Empty string means never peel (public / unpersonalised prompts).
 *   When omitted, the tight `Good morning|afternoon|evening|night`
 *   regex still recovers those opens for 2-arg callers.
 * @returns {{ lead: string; threads: Array<{tag:string;teaser:string}>; signals: string[] } | null}
 */
export function parseDigestProse(text, stories, expectedGreeting) {
  if (typeof text !== 'string') return null;
  if (!text.trim()) return null;
  // Defensive: strip code fences, then a leading greeting line the
  // model emits despite "produce EXACTLY this JSON and nothing else"
  // (#8439). The greeting is prepended back onto the validated lead
  // so the reader still sees the requested open.
  const { json, greeting } = peelLeadingDigestGreeting(text, expectedGreeting);
  if (!json) return null;
  let obj;
  try {
    obj = JSON.parse(json);
  } catch {
    return null;
  }
  const validated = validateDigestProseShape(obj, stories);
  if (!validated) return null;
  if (!greeting || leadAlreadyOpensWithGreeting(validated.lead, greeting)) {
    return validated;
  }
  const prefixed = `${normalizeGreetingPrefix(greeting)} ${validated.lead}`;
  if (prefixed.length > 1500) return validated;
  return { ...validated, lead: prefixed };
}

/**
 * Cache key for digest prose. MUST cover every field the LLM sees,
 * in the order it sees them — anything less and we risk returning
 * pre-computed prose for a materially different prompt (e.g. the
 * same stories re-ranked, or with corrected category/country
 * metadata). The old "sort + headline|severity" hash was explicitly
 * about cache-hit rate; that optimisation is the wrong tradeoff for
 * an editorial product whose correctness bar is "matches the email".
 *
 * v3 key space (2026-04-25): material now includes the digest-story
 * `hash` (per-story rankability), `ctx.profile` SHA-256, greeting
 * bucket, and isPublic flag. When `ctx.isPublic === true` the userId
 * slot is replaced with the literal `'public'` so all public-share
 * readers of the same (sensitivity, story-pool) hit ONE cache row
 * regardless of caller — no PII in public cache keys, no per-user
 * inflation. v2 rows are ignored on rollout (paid for once).
 *
 * @param {string} userId
 * @param {Array} stories
 * @param {string} sensitivity
 * @param {DigestPromptCtx} [ctx]
 */
function hashDigestInput(userId, stories, sensitivity, ctx = {}) {
  const isPublic = ctx?.isPublic === true;
  const profileSha = isPublic ? '' : (typeof ctx?.profile === 'string' && ctx.profile.length > 0
    ? createHash('sha256').update(ctx.profile).digest('hex').slice(0, 16)
    : '');
  const greetingSlot = isPublic ? '' : greetingBucket(ctx?.greeting);
  // Canonicalise as JSON of the fields the prompt actually references,
  // in the prompt's ranked order. Stable stringification via an array
  // of tuples keeps field ordering deterministic without relying on
  // JS object-key iteration order. Slice MUST match buildDigestPrompt's
  // slice or the cache key drifts from the prompt content.
  const material = JSON.stringify([
    sensitivity ?? '',
    profileSha,
    greetingSlot,
    isPublic ? 'public' : 'private',
    ...stories.slice(0, MAX_STORIES_PER_USER).map((s) => [
      // hash drives ranking (model emits rankedStoryHashes); without
      // it the cache ignores re-ranking and stale ordering is served.
      typeof s.hash === 'string' ? s.hash.slice(0, 8) : '',
      s.headline ?? '',
      s.threatLevel ?? '',
      s.category ?? '',
      s.country ?? '',
      s.source ?? '',
    ]),
  ]);
  const h = createHash('sha256').update(material).digest('hex').slice(0, 16);
  // userId-slot substitution for public mode — one cache row per
  // (sensitivity, story-pool) shared across ALL public readers.
  const userSlot = isPublic ? 'public' : userId;
  return `${userSlot}:${sensitivity}:${h}`;
}

/**
 * Resolve the digest prose object via cache → LLM.
 *
 * Backward-compatible signature: existing 4-arg callers behave like
 * today (no profile/greeting → non-personalised lead). New callers
 * pass `ctx` to enable canonical synthesis with greeting + profile.
 *
 * @param {string} userId
 * @param {Array} stories
 * @param {string} sensitivity
 * @param {{ callLLM: Function; cacheGet: Function; cacheSet: Function }} deps
 * @param {DigestPromptCtx} [ctx]
 */
export async function generateDigestProse(userId, stories, sensitivity, deps, ctx = {}) {
  // v6 key (2026-05-14): bumped from v5 alongside the F6 date-grounding
  // line appended to DIGEST_PROSE_SYSTEM_BASE by buildDigestPrompt.
  // Every v5 row was produced from a prompt with no notion of "today"
  // and may state a fabricated year in the lead/threads/signals — the
  // exact bug F6 fixes. validateDigestProseShape revalidates cache
  // hits, but its grounding gate is proper-noun based and does NOT
  // catch date/numeric fabrication, so a v5 row would re-pass and
  // ship for the 4h TTL. Evicting v5 forces regeneration through the
  // date-grounded prompt.
  //
  // v5 (2026-05-12): bumped from v4 alongside the grounding gate in
  // validateDigestProseShape. v4 rows may have been written for
  // shape-valid but content-fabricated leads (May 12 incident: a
  // Trump-era geopolitics pool shipped a "President Biden crypto
  // executive order" fabricated lead that passed the shape-only
  // validator). Evicting v4 forced regeneration through the new
  // grounded gate; ungrounded re-rolls fall through to L2/L3.
  //
  // v4 (2026-04-25 evening): bumped from v3 when the prompt gained
  // a BANNED-phrasing list + "name the specific actor and event"
  // lead instructions, after a regression where evening briefs
  // shipped vapid editorial filler ("the global stage is buzzing",
  // "navigating the evolving landscape"). v3 cache rows still in
  // TTL would otherwise serve stale vapid leads for 4h post-deploy.
  //
  // v7 (2026-05-17): bumped from v6 alongside PR #3751's category
  // persistence. `hashDigestInput` folds `s.category` into the hash
  // material; pre-PR every story carried 'General' (no category was
  // persisted on story:track:v1), post-PR carries the per-story
  // Title-Cased EventCategory value. v6 cache rows would otherwise
  // serve digest prose generated against the pre-PR all-General pool
  // for the full 4h TTL. Sibling bumps applied to whymatters (v4→v5)
  // and description (v2→v3) — all three caches depend on the same
  // story.category field via hashBriefStory / hashDigestInput.
  //
  // v8 (2026-05-18): bumped from v7 when DIGEST_PROSE_SYSTEM_BASE gained
  // anti-stitching instructions (May 17 brief shipped a lead that stapled
  // Ebola + Israel-Lebanon with "This declaration comes as…" — two
  // unrelated top stories awkwardly joined). The prompt now explicitly
  // forbids weak temporal connectives ("This comes as", "Meanwhile",
  // "At the same time", "In other news", "Elsewhere", "Across the world",
  // "On another front", "In a separate development") and instructs the
  // model to lead with ONE primary story when two top stories aren't
  // substantively linked. v7 cache rows would otherwise serve stitched
  // leads for the full 4h TTL. Prompt content change → cache invalidation.
  //
  // #8438 (2026-09-21): validateDigestProseShape now drops lead sentences
  // that match a stitching stem. Parser-only; the prompt is unchanged, so
  // this is not a cache-generation bump. The hit path already revalidates,
  // and a repairable stitch returns the shortened lead without a re-LLM.
  //
  // v9 (2026-09-21): bumped from v8 when the brief's prose model moved from
  // google/gemini-2.5-flash to google/gemini-3.5-flash-lite (#4944 bakeoff).
  // v8 rows hold the old model's prose — including the fabricated-actor leads
  // the move is meant to end — and would serve it for the full 4h TTL.
  const key = `brief:llm:digest:v9:${hashDigestInput(userId, stories, sensitivity, ctx)}`;
  try {
    const hit = await deps.cacheGet(key);
    // CRITICAL: re-run the shape+grounding validator on cache hits.
    // Without this, a bad row (written under an older buggy code
    // path, partial write, tampered Redis, or shape-valid-but-
    // ungrounded content from a pre-v5 worker that hasn't deployed
    // yet) flows straight into envelope.data.digest and the user
    // sees a hallucinated lead. Treat a validation-failed hit the
    // same as a miss — re-LLM and overwrite.
    if (hit) {
      const validated = validateDigestProseShape(hit, stories);
      if (validated) return validated;
    }
  } catch { /* cache miss fine */ }
  const { system, user } = buildDigestPrompt(stories, sensitivity, ctx);
  let text = null;
  try {
    text = await deps.callLLM(system, user, {
      maxTokens: 900,
      temperature: 0.4,
      timeoutMs: 15_000,
      allowedProviders: BRIEF_LLM_ALLOWED_PROVIDERS,
      modelOverrides: BRIEF_LLM_MODEL_OVERRIDES,
      networkRetryDelaysMs: BRIEF_LLM_NETWORK_RETRY_DELAYS_MS,
      stage: 'brief-digest-cron',
    });
  } catch (err) {
    // LLM-side failure (timeout, provider down, network). Distinct
    // from "LLM responded but output was malformed/ungrounded" —
    // see below.
    console.warn(
      `[brief-llm] digest synthesis: LLM call threw user=${userId} sensitivity=${sensitivity} pool=${stories?.length ?? 0}: ${err?.message ?? 'unknown'}`,
    );
    return null;
  }
  // Empty string means "do not peel": public / unpersonalised prompts
  // never ask for a greeting, so a regex fallback would splice
  // "Good morning." onto a share-URL lead. 2-arg parseDigestProse
  // callers still use the tight Good-morning regex.
  const expectedGreeting = ctx?.isPublic === true
    ? ''
    : (typeof ctx?.greeting === 'string' ? ctx.greeting : '');
  const parsed = parseDigestProse(text, stories, expectedGreeting);
  if (!parsed) {
    // LLM returned text but parseDigestProse rejected it. Three sub-
    // failures land here, distinguishable on log search:
    //   - text === null/undefined: provider returned no content
    //   - text non-empty but not valid JSON / shape-invalid: model
    //     drift (stripped JSON braces, exceeded length caps)
    //   - shape valid but grounding failed: hallucination rejected
    // On-call triage runs `grep "[brief-llm] digest synthesis"` and
    // distinguishes "LLM threw" (above) vs "ungrounded/malformed
    // output" (here). PR #3667 review round 4 #3 — without this log,
    // a sustained model regression is invisible against an infra
    // blip baseline. Cost note: we deliberately do NOT cache the
    // failure (no sentinel write under the v5 key). At temperature
    // 0.4 the next tick may roll a grounded output for the same
    // prompt; caching the failure would block legitimate retries.
    // Cron-level fallback (L1→L2→L3 in runSynthesisWithFallback)
    // handles the user-visible degradation; this log handles ops
    // visibility.
    const textLen = typeof text === 'string' ? text.length : 0;
    console.warn(
      `[brief-llm] digest synthesis: ungrounded or malformed output user=${userId} sensitivity=${sensitivity} pool=${stories?.length ?? 0} text_len=${textLen}`,
    );
    return null;
  }
  try {
    await deps.cacheSet(key, parsed, DIGEST_PROSE_TTL_SEC);
  } catch { /* ignore */ }
  return parsed;
}

/**
 * Non-personalised wrapper for share-URL surfaces. Strips profile
 * and greeting; substitutes 'public' for userId in the cache key
 * (see hashDigestInput) so all public-share readers of the same
 * (sensitivity, story-pool) hit one cache row.
 *
 * Note the missing `userId` parameter — by design. Callers MUST
 * NOT thread their authenticated user's id through this function;
 * the public lead must never carry per-user salt.
 *
 * @param {Array} stories
 * @param {string} sensitivity
 * @param {{ callLLM: Function; cacheGet: Function; cacheSet: Function }} deps
 * @returns {ReturnType<typeof generateDigestProse>}
 */
export async function generateDigestProsePublic(stories, sensitivity, deps) {
  // userId param to generateDigestProse is unused when isPublic=true
  // (see hashDigestInput's userSlot logic). Pass an empty string so
  // a typo on a future caller can't accidentally salt the public
  // cache.
  const ctx = { profile: null, greeting: null, isPublic: true };
  return inTurn(
    `public:${hashDigestInput('', stories, sensitivity, ctx)}`,
    () => generateDigestProse('', stories, sensitivity, deps, ctx),
  );
}

// ── Envelope enrichment ────────────────────────────────────────────────────

/**
 * Bounded-concurrency map. Preserves input order. Doesn't short-circuit
 * on individual failures — fn is expected to return a sentinel (null)
 * on error and the caller decides.
 */
export async function mapLimit(items, limit, fn) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const n = Math.min(Math.max(1, limit), items.length);
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (true) {
      const idx = next++;
      if (idx >= items.length) return;
      try {
        out[idx] = await fn(items[idx], idx);
      } catch {
        out[idx] = items[idx];
      }
    }
  }
  await Promise.all(Array.from({ length: n }, worker));
  return out;
}

/**
 * Take a baseline BriefEnvelope (stubbed whyMatters + stubbed lead /
 * threads / signals) and enrich it with LLM output. All failures fall
 * through cleanly — the envelope that comes out is always a valid
 * BriefEnvelope (structure unchanged; only string/array field
 * contents are substituted).
 *
 * `opts.skipDigestProse` — when true, the per-user digest-prose call
 * is SKIPPED entirely and `envelope.data.digest` is passed through
 * untouched; only per-story `whyMatters` / `description` are
 * enriched. The compose path passes this because it has ALREADY
 * produced the canonical synthesis (via `runSynthesisWithFallback`)
 * and spliced it into the envelope. Without the skip, this function
 * re-synthesises here — a SECOND, ctx-free `generateDigestProse`
 * call that overwrites the compose-pass synthesis and breaks the
 * compose↔send parity contract. See plan
 * docs/plans/2026-05-14-001-fix-brief-pipeline-parity-grounding-opinion-plan.md
 * (F1, "call site 2") + Codex review R2.
 *
 * @param {object} envelope
 * @param {{ userId: string; sensitivity?: string }} rule
 * @param {{ callLLM: Function; cacheGet: Function; cacheSet: Function }} deps
 * @param {{ skipDigestProse?: boolean; describeStory?: (story: object) => Promise<string|null> }} [opts]
 */
export async function enrichBriefEnvelopeWithLLM(envelope, rule, deps, opts = {}) {
  if (!envelope?.data || !Array.isArray(envelope.data.stories)) return envelope;
  const stories = envelope.data.stories;
  // Default to 'high' (NOT 'all') so the digest prompt and cache key
  // align with what the rest of the pipeline (compose, buildDigest,
  // cache, log) treats undefined-sensitivity rules as. Mismatched
  // defaults would (a) mislead personalization — the prompt would say
  // "Reader sensitivity level: all" while the actual brief contains
  // only critical/high stories — and (b) bust the cache for legacy
  // rules vs explicit-'all' rules that should share entries. See PR
  // #3387 review (P3).
  const sensitivity = rule?.sensitivity ?? 'high';

  // Per-story enrichment — whyMatters AND description in parallel
  // per story (two LLM calls) but bounded across stories.
  const enrichedStories = await mapLimit(stories, WHY_MATTERS_CONCURRENCY, async (story) => {
    const [why, desc] = await Promise.all([
      generateWhyMatters(story, deps),
      opts?.describeStory ? opts.describeStory(story) : generateStoryDescription(story, deps),
    ]);
    if (!why && !desc) return story;
    return {
      ...story,
      ...(why ? { whyMatters: why } : {}),
      ...(desc ? { description: desc } : {}),
    };
  });

  // Per-user digest prose — one call, UNLESS the caller already
  // supplied the canonical synthesis (skipDigestProse). See the
  // function-header note: re-synthesising here is the "call site 2"
  // parity regression.
  let digest = envelope.data.digest;
  if (opts?.skipDigestProse !== true) {
    const prose = await generateDigestProse(rule.userId, stories, sensitivity, deps);
    if (prose) {
      digest = {
        ...envelope.data.digest,
        lead: prose.lead,
        threads: prose.threads,
        signals: prose.signals,
      };
    }
  }

  return {
    ...envelope,
    data: {
      ...envelope.data,
      digest,
      stories: enrichedStories,
    },
  };
}
