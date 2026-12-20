'use strict';

const { createHash } = require('node:crypto');

// This alert opt-in is narrower than the public Telegram trust registry.
const SAUDI_CIVIL_DEFENSE = { handle: 'SaudiDCD', name: 'Saudi Civil Defense', tier: 1 };
const MAX_POST_CHARS = 4096;
const MAX_AGE_MS = 15 * 60 * 1000;
const LEVELS = new Set(['critical', 'high', 'medium', 'low', 'info']);
// Severity of the channel's early-warning template, set without the classifier.
const EARLY_WARNING_SEVERITY = 'high';
const BIDI_MARKS = /[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
// Whole fixed sentences, Arabic and English. A post must consist only of these
// templates; extra text keeps it with the classifier. The variable slot is a
// region or governorate phrase only, so incident wording cannot fill it.
const EARLY_WARNING_SENTENCES = [
  /^تم إطلاق إنذار من المنصة الوطنية للإنذار المبكر في حالات الطوارئ (?:في )?(?:ال)?(?:منطقة|محافظة) [\u0621-\u064A]+(?: [\u0621-\u064A]+){0,3} للتحذير من خطر، اتبع الآتي:/,
  /^A warning has been issued by the National Early Warning Platform in (?:the )?[A-Z][A-Za-z'-]*(?: [A-Z][A-Za-z'-]*){0,4} to alert of a potential danger\. Please follow the instructions below:/,
];
const ALL_CLEAR_SENTENCES = [
  /^تنبيه زال الخطر عن (?:ال)?(?:منطقة|محافظة) [\u0621-\u064A]+(?: [\u0621-\u064A]+){0,3}، لسلامتك الاستمرار في اتباع تعليمات #الدفاع_المدني وتجنب التجمهر والتصوير نهائيًا\. في حالة الطوارئ اتصل بالرقم \(998\)\./,
  /^Alert: The danger has passed in (?:the )?[A-Z][A-Za-z'-]*(?: [A-Z][A-Za-z'-]*){0,4}\. For your safety, continue following #CivilDefense instructions and avoid gathering and filming\. In case of emergency, call \(998\)\./,
];

function matchesWholeTemplate(text, sentences) {
  let rest = text;
  let matched = false;
  let progressed = true;
  while (rest && progressed) {
    progressed = false;
    for (const sentence of sentences) {
      const match = sentence.exec(rest);
      if (!match) continue;
      matched = true;
      progressed = true;
      rest = `${rest.slice(0, match.index)} ${rest.slice(match.index + match[0].length)}`.trim();
      break;
    }
  }
  return matched && rest === '';
}

// Recognises a post that is only the channel's fixed early-warning or all-clear
// template (Arabic and/or English), so free text and posts with extra text stay
// with the classifier. Returns 'early-warning', 'all-clear', or null.
function matchSaudiCivilDefenseTemplate(text) {
  const normalized = String(text ?? '').replace(BIDI_MARKS, '').replace(/\s+/g, ' ').trim();
  const warning = matchesWholeTemplate(normalized, EARLY_WARNING_SENTENCES);
  const cleared = matchesWholeTemplate(normalized, ALL_CLEAR_SENTENCES);
  if (warning === cleared) return null;
  return warning ? 'early-warning' : 'all-clear';
}

async function publishSaudiCivilDefenseAlerts(items, { now, readCache, writeCache, classify, publish }) {
  const startedAt = now();
  const seen = new Set();
  const candidates = [];
  const templates = [];
  for (const item of items) {
    if (String(item?.channel).toLowerCase() !== SAUDI_CIVIL_DEFENSE.handle.toLowerCase()) continue;
    const messageId = /^saudidcd:([1-9]\d*)$/i.exec(item.id ?? '')?.[1];
    const publishedAt = Date.parse(item.ts);
    const title = typeof item.text === 'string' ? item.text.trim() : '';
    if (!messageId || !title || item.textTruncated || title.length > MAX_POST_CHARS) continue;
    if (!Number.isFinite(publishedAt) || publishedAt > startedAt || startedAt - publishedAt > MAX_AGE_MS) continue;
    if (seen.has(messageId)) continue;
    seen.add(messageId);
    const template = matchSaudiCivilDefenseTemplate(title);
    if (template === 'all-clear') continue;
    candidates.push({
      title,
      source: SAUDI_CIVIL_DEFENSE.name,
      link: `https://t.me/${SAUDI_CIVIL_DEFENSE.handle}/${messageId}`,
      publishedAt,
      countryCode: 'SA',
      corroborationCount: 1,
      coalesceKey: `telegram:saudidcd:${messageId}`,
    });
    templates.push(template);
  }

  const cacheKeys = candidates.map((payload, i) => {
    if (templates[i]) return null;
    const hash = createHash('sha256').update(payload.title).digest('hex').slice(0, 16);
    return `telegram:saudidcd:classification:v1:${hash}`;
  });
  const levels = await Promise.all(candidates.map((_, i) => (
    templates[i] === 'early-warning' ? EARLY_WARNING_SEVERITY : readCache(cacheKeys[i])
  )));
  const misses = candidates.map((_, i) => i).filter((i) => !templates[i] && !LEVELS.has(levels[i]));
  if (misses.length) {
    let result = null;
    try {
      result = await classify(misses.map((i) => candidates[i].title));
    } catch (e) {
      // A failed classify pass leaves free text unpublished and keeps template
      // warnings eligible for the publish loop.
      console.warn('[alerts] Saudi Civil Defense classification failed:', e?.message || e);
    }
    if (Array.isArray(result)) {
      for (const entry of result) {
        if (!Number.isInteger(entry?.i) || entry.i < 0 || entry.i >= misses.length || !LEVELS.has(entry.l)) continue;
        if (result.filter((other) => other?.i === entry.i).length !== 1) continue;
        const index = misses[entry.i];
        levels[index] = entry.l;
        await writeCache(cacheKeys[index], entry.l, 3600);
      }
    }
  }
  for (let i = 0; i < candidates.length; i++) {
    const payload = candidates[i];
    const level = levels[i];
    if (level !== 'high' && level !== 'critical') continue;
    if (now() - payload.publishedAt > MAX_AGE_MS) continue;
    // Reoffer cached classifications: the shared publisher owns delivery dedup
    // and rolls it back on a queue failure so the next pass can retry.
    await publish({
      eventType: 'rss_alert',
      payload: { ...payload, title: payload.title.length > 500 ? `${payload.title.slice(0, 499)}…` : payload.title },
      severity: level,
      variant: 'full',
    });
  }
}

module.exports = { SAUDI_CIVIL_DEFENSE, MAX_POST_CHARS, EARLY_WARNING_SEVERITY, matchSaudiCivilDefenseTemplate, publishSaudiCivilDefenseAlerts };
