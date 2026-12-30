'use strict';

// Jev in SHADOW beside the relay's classify seed.
//
// The LLM chain labels every headline exactly as it does without this module.
// After a chunk's labels are cached and its alerts published, Jev is asked the
// level question about the same Latin-script headlines, and each disagreement
// is appended to a capped Redis list. Nothing Jev says reaches a label, a
// cache row or an alert. With no route configured the observer returns null
// without a request.
//
// Two routes reach Jev (jevRoute):
//   - TypeSafe direct: TYPESAFE_API_KEY set. Model jev-1.13.0, the version the
//     judged sets were captured on.
//   - OpenRouter Decisions: JEV_SHADOW_ROUTE=openrouter plus OPENROUTER_API_KEY,
//     or JEV_SHADOW_OPENROUTER_API_KEY for a key with a budget of its own.
//     Model typesafe/jev-1.14 (OpenRouter does not serve 1.13), billed to the
//     OpenRouter account. Added after the TypeSafe account ran out of credit
//     and the shadow answered nothing for at least 11 days (#12625).
// Each recorded row names its model, so a log that spans both stays readable.
//
// In a deployment these variables belong on the `ais-relay` Railway service,
// the only deployed process that runs this file (the local eval script reads
// TYPESAFE_API_KEY for its own live calls). Look for `[Classify] Jev shadow <variant>: asked ...` in
// its logs to confirm it is on.
//
// Why shadow and not labeller: on 413 blind-judged headlines Jev-as-labeller
// TIED the fixed LLM (#8341) on alerts, and a tie does not justify a second
// labeller. The two miss DIFFERENT headlines, though, so their disagreements
// are the cheapest way to find where either is wrong, on live traffic, without
// paying an annotator for every title. Review them with
// scripts/eval-jev-classify.mjs --shadow-report.
//
// Lives outside ais-relay.cjs because the relay boots a live server on
// require, so nothing inside it can be unit-tested.

const { jevEndpoint, checkJevEndpoint, buildJevRequest, parseJevAnswers, hasNonLatinLetters, JEV_MODEL } = require('../../shared/jev-classify.js');

const OPENROUTER_DECISIONS_ENDPOINT = 'https://openrouter.ai/api/v1/decisions';
const OPENROUTER_JEV_MODEL = 'typesafe/jev-1.14';

const SHADOW_LOG_KEY = 'classify:jev-shadow:v1';
// Newest-first, trimmed on every push. ~30% of headlines disagree on level, so
// 2,000 rows is a few days at current volume; the TTL drops an abandoned log.
const SHADOW_LOG_MAX = 2000;
const SHADOW_LOG_TTL_S = 14 * 24 * 60 * 60;

// TypeSafe allows 1,200 req/min. At the measured 374ms p50, 6 in flight is
// ~16 req/s (~960/min); 16 in flight would be ~2,500/min.
const JEV_CONCURRENCY = 6;
const JEV_TIMEOUT_MS = 5_000;
const JEV_RETRY_STATUSES = new Set([429, 529]);
const JEV_MAX_RETRY_WAIT_MS = 5_000;
// This many CONSECUTIVE titles with no Jev answer means it is down, browning
// out or the key is bad; stop paying its timeout per title for a while. The
// streak carries across chunks: a warm cache leaves chunks of one or two
// titles, which would never trip a per-chunk count.
const JEV_BREAKER_MIN_ATTEMPTS = 5;
const JEV_BREAKER_COOLDOWN_MS = 10 * 60 * 1000;
// A refused key or an empty balance does not clear in 10 minutes. Asking again
// that often spent 5 requests every pause for no answer (#12625).
const JEV_REFUSED_STATUSES = new Set(['http_401', 'http_402', 'http_403']);
const JEV_REFUSED_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const JEV_USER_AGENT = 'WorldMonitor-Relay/1.0';

const trimmed = (value) => (typeof value === 'string' ? value.trim() : '');
const jevApiKey = (env = process.env) => trimmed(env.TYPESAFE_API_KEY);

/**
 * Where the shadow asks Jev, or null when it is off. JEV_SHADOW_ROUTE=openrouter
 * never falls back to the TypeSafe account: the operator chose which account pays.
 */
function jevRoute(env = process.env) {
  if (trimmed(env.JEV_SHADOW_ROUTE).toLowerCase() === 'openrouter') {
    // A key of its own keeps the shadow's spend and rate limits off the key the
    // labeller itself runs on; without one it shares OPENROUTER_API_KEY.
    const apiKey = trimmed(env.JEV_SHADOW_OPENROUTER_API_KEY) || trimmed(env.OPENROUTER_API_KEY);
    return apiKey ? { name: 'openrouter', apiKey, model: OPENROUTER_JEV_MODEL, endpoint: OPENROUTER_DECISIONS_ENDPOINT } : null;
  }
  const apiKey = jevApiKey(env);
  return apiKey ? { name: 'typesafe', apiKey, model: JEV_MODEL } : null;
}

/**
 * The level label for one title, or null. `onFailure` is told why there is no
 * label: `http_<status>`, `network` (also a timeout) or `invalid` (an OK reply
 * with no usable answer).
 */
async function fetchJevLabel(title, maxTextChars, {
  apiKey, endpoint, model = JEV_MODEL, fetchFn = fetch, timeoutMs = JEV_TIMEOUT_MS, retryDelayMs = 1000, onFailure,
} = {}) {
  const body = JSON.stringify(buildJevRequest([title], { maxTextChars, levelOnly: true, model }));
  const failed = (reason) => { try { onFailure?.(reason); } catch { /* a reporter must not cost the label */ } return null; };
  for (let attempt = 0; attempt < 2; attempt++) {
    let resp;
    try {
      // An insecure remote endpoint throws here, before the key is sent.
      resp = await fetchFn(endpoint ? checkJevEndpoint(endpoint) : jevEndpoint(process.env), {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'User-Agent': JEV_USER_AGENT },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return failed('network');
    }
    if (resp.ok) {
      const [label] = parseJevAnswers(await resp.json().catch(() => null), 1, { levelOnly: true });
      return label ?? failed('invalid');
    }
    resp.body?.cancel?.().catch(() => {});
    if (!JEV_RETRY_STATUSES.has(resp.status) || attempt === 1) return failed(`http_${resp.status}`);
    // Spending the one retry before the provider's cooldown ends wastes it; a
    // long cooldown is not worth waiting out for an observation.
    const retryAfterMs = Number(resp.headers?.get?.('retry-after')) * 1000;
    if (retryAfterMs > JEV_MAX_RETRY_WAIT_MS) return failed(`http_${resp.status}`);
    await new Promise((r) => setTimeout(r, Math.max(retryAfterMs || 0, retryDelayMs * (0.5 + Math.random()))));
  }
  return failed('network');
}

async function mapWithConcurrency(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const isAlertLevel = (level) => level === 'critical' || level === 'high';

/**
 * observe(variant, [{ title, level }]) -> { asked, answered, agreed, alertFlips } | null.
 * `level` is the label the LLM chain already cached. Never throws: an
 * observation failing must not cost the classify loop anything but time.
 */
function createShadowObserver({ env = process.env, fetchJevLabel: fetchLabel, record, warn = console.warn, now = Date.now }) {
  let pausedUntil = 0;
  let unansweredStreak = 0;
  // Why each title of the current unanswered streak got no answer. It lives as
  // long as the streak does, so a refusal in an earlier chunk still counts.
  let streakFailures = new Map();

  return async function observe(variant, labelled, maxTextChars = 200) {
    const route = jevRoute(env);
    if (!route || now() < pausedUntil) return null;
    const subjects = labelled.filter((entry) => !hasNonLatinLetters(entry.title));
    if (subjects.length === 0) return null;

    const reasonOf = new Array(subjects.length);
    const answers = await mapWithConcurrency(subjects, JEV_CONCURRENCY, async (entry, i) => {
      const onFailure = (reason) => { reasonOf[i] = reason; };
      try { return await fetchLabel(entry.title, maxTextChars, { onFailure }); } catch { reasonOf[i] = 'network'; return null; }
    });

    const tally = { asked: subjects.length, answered: 0, agreed: 0, alertFlips: 0 };
    let tripped = null;
    for (let i = 0; i < subjects.length; i++) {
      const answer = answers[i];
      // Consecutive, in title order, across chunks: counted per chunk, one
      // answer among 49 timeouts reset the streak and the pause never came.
      if (!answer) {
        unansweredStreak += 1;
        if (reasonOf[i]) streakFailures.set(reasonOf[i], (streakFailures.get(reasonOf[i]) || 0) + 1);
        if (unansweredStreak >= JEV_BREAKER_MIN_ATTEMPTS) tripped = streakFailures;
        continue;
      }
      unansweredStreak = 0;
      streakFailures = new Map();
      tally.answered += 1;
      const { title, level } = subjects[i];
      if (answer.l === level) { tally.agreed += 1; continue; }
      const alertFlip = isAlertLevel(answer.l) !== isAlertLevel(level);
      if (alertFlip) tally.alertFlips += 1;
      try {
        await record({ at: now(), variant, title, llm: level, jev: answer.l, pAlert: Math.round(answer.pAlert * 100) / 100, alertFlip, model: route.model });
      } catch { /* an unrecorded disagreement is a lost observation, nothing more */ }
    }

    if (tripped) {
      const reasons = [...tripped].sort((a, b) => b[1] - a[1]);
      // Any refusal in the streak takes the long pause, however many of the
      // other titles timed out: the refusal is the part that will not clear.
      const refused = reasons.some(([reason]) => JEV_REFUSED_STATUSES.has(reason));
      const cooldownMs = refused ? JEV_REFUSED_COOLDOWN_MS : JEV_BREAKER_COOLDOWN_MS;
      warn(`[Classify] Jev shadow answered none of the last ${JEV_BREAKER_MIN_ATTEMPTS} titles in a row`
        + ` (${route.name}: ${reasons.map(([reason, count]) => `${reason} x${count}`).join(', ') || 'no reason reported'});`
        + ` ${refused ? 'the key or billing is refused, ' : ''}pausing it for ${cooldownMs / 60000}min`);
      pausedUntil = now() + cooldownMs;
      unansweredStreak = 0;
      streakFailures = new Map();
    }
    return tally;
  };
}

module.exports = {
  createShadowObserver,
  fetchJevLabel,
  jevApiKey,
  jevRoute,
  SHADOW_LOG_KEY,
  SHADOW_LOG_MAX,
  SHADOW_LOG_TTL_S,
};
