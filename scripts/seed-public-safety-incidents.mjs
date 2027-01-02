#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { register } from 'tsx/esm/api';
import { getRedisCredentials, loadEnvFile, publishFencedPair, redisCommand, runSeed, withRetry } from './_seed-utils.mjs';
import { GZIP_PAYLOAD_PREFIX, encodeGzipPayload, parseStoredSeedJson } from './_seed-payload-codec.mjs';
import { unwrapEnvelope } from './_seed-envelope-source.mjs';
import { LOCAL_BY_SOURCE } from './shared/us-local-feeds.js';
import { isUsMedia, isUsSource, NWS, USGS, usIncidentSources } from './shared/us-public-safety-sources.js';
import { usLocality, nwsLocation } from './shared/us-incident-evidence.mjs';
import { incidentConsensus, runFranceShadow as runShadow, shadowTrial } from './lib/france-jev-shadow.mjs';
import { citedSites, frenchAreaLocation, frenchForeignCountry, frenchLocality, mentionsCommune, qualifySiteDepartment, stripNearbyCities } from './shared/france-localities.mjs';

register();
const { buildMultiAreaLocation, geolocateReport, redactPersonalAddress, stripWireDateline } = await import('../server/worldmonitor/incidents/geolocate.ts');
const { IncidentTracker } = await import('../server/worldmonitor/incidents/tracker.ts');
const { classifyReport } = await import('../server/worldmonitor/incidents/classify.ts');

export const STORE_KEY = 'incidents:public-safety:v1:store';
export const RECONCILE_STATE_KEY = 'incidents:public-safety:v1:reconcile-state';
const REVOKED_URLS = 'news:digest:revoked-urls:v1';
const PREFIX = 'news:report-retention:v1';
const DAY = 86_400_000;
const DAYS = 7;
const TTL_SECONDS = 7200;
const LOCAL_MEDIA_EXPIRY_MS = 48 * 3_600_000;
const HSCAN_COUNT = 500;
const MAX_HSCAN_PAGES = 100;
const MAX_BUCKET_FIELDS = 10_000;
const MAX_BUCKET_BYTES = 8 * 1024 * 1024;
const OFFICIAL = new Set(['CERT-FR', 'EU Civil Protection', USGS]);
const ACCEPTED_RETAINED_FROM = new Set(['scheduled-ingestion', 'beyond-feed-cap']);
const { canonicalIncidentUrl: canonical } = await import('../shared/incident-url.ts');

function hashReportSnapshot(snapshot) {
  // Polling the same active warning again does not revise its evidence.
  const evidence = snapshot.source === NWS ? { ...snapshot, ingestedAt: undefined } : snapshot;
  return createHash('sha256').update(JSON.stringify(evidence)).digest('hex');
}

function buildRevokedSet(revoked) {
  const set = new Set();
  for (const url of revoked) {
    if (typeof url !== 'string') continue;
    set.add(url);
    try {
      set.add(canonical(url));
    } catch {
      // Keep the raw entry for non-HTTP or malformed operator input.
    }
  }
  return set;
}

async function loadRevocations(read) {
  const urls = await read('SMEMBERS', REVOKED_URLS);
  if (!Array.isArray(urls) || urls.some(url => typeof url !== 'string')) throw new Error('Invalid revocation set');
  const revoked = buildRevokedSet(urls);
  return url => revoked.has(url) || revoked.has(canonical(url));
}

export function runFranceShadow(options) {
  return runShadow({
    ...options,
    redactPersonalAddress,
    loadRevocations: () => loadRevocations(options.redis),
  });
}

function parseBucketPairs(raw) {
  const pairs = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? Object.entries(raw).flat() : null;
  if (!pairs || pairs.length % 2) throw new Error('Invalid retained report hash');
  return pairs;
}

async function readBucket(read, key, latest) {
  let cursor = '0';
  let pages = 0;
  let totalRows = 0;
  let validRows = 0;
  let malformedRows = 0;
  let totalBytes = 0;

  do {
    if (++pages > MAX_HSCAN_PAGES) {
      throw new Error('Retained report bucket HSCAN exceeded page limit');
    }
    const reply = await read('HSCAN', key, cursor, 'COUNT', String(HSCAN_COUNT));
    if (!Array.isArray(reply) || reply.length !== 2 || typeof reply[0] !== 'string') {
      throw new Error('Invalid retained report hash');
    }
    cursor = reply[0];
    const pairs = parseBucketPairs(reply[1]);
    for (let i = 0; i < pairs.length; i += 2) {
      const field = pairs[i];
      const value = pairs[i + 1];
      totalRows += 1;
      totalBytes += Buffer.byteLength(typeof field === 'string' ? field : String(field ?? ''))
        + Buffer.byteLength(typeof value === 'string' ? value : '');
      if (totalRows > MAX_BUCKET_FIELDS || totalBytes > MAX_BUCKET_BYTES) {
        throw new Error('Retained report bucket exceeded safety bound');
      }
      if (typeof field !== 'string' || typeof value !== 'string') {
        malformedRows += 1;
        continue;
      }
      let row;
      try {
        row = JSON.parse(value);
      } catch {
        malformedRows += 1;
        continue;
      }
      if (!row || typeof row !== 'object' || typeof row.retainedFrom !== 'string'
        || !ACCEPTED_RETAINED_FROM.has(row.retainedFrom)) {
        malformedRows += 1;
        continue;
      }
      if (!row.reportId || row.reportId !== field || !Number.isSafeInteger(row.revision) || row.revision < 1
        || !Number.isFinite(row.sourcePublishedAt) || !Number.isFinite(row.ingestedAt)
        || typeof row.sourceId !== 'string' || !row.sourceId
        || typeof row.title !== 'string' || !row.title
        || typeof row.language !== 'string' || !row.language
        || typeof row.canonicalUrl !== 'string' || !row.canonicalUrl) {
        malformedRows += 1;
        continue;
      }
      validRows += 1;
      // A cross-day correction writes the replacement before deleting the old field.
      const old = latest.get(row.reportId);
      if (!old || row.revision > old.revision || (row.revision === old.revision && row.ingestedAt > old.ingestedAt)) {
        latest.set(row.reportId, row);
      }
    }
  } while (cursor !== '0');

  if (malformedRows > 0) {
    console.warn(`[seed-public-safety-incidents] skipped ${malformedRows} malformed retained report row(s) in ${key}`);
  }
  if (totalRows > 0 && validRows === 0) {
    throw new Error(`All ${totalRows} retained report row(s) in bucket were malformed`);
  }
}

function eligibleReports(latest, sources, revoked, now) {
  const reports = [];
  const enabled = new Set(usIncidentSources().map(s => s.sourceId));
  for (const row of latest.values()) {
    if (isUsSource(row.sourceId) && !enabled.has(row.sourceId)) continue;
    const media = isUsMedia(row.sourceId);
    const site = media && usLocality(row.title, row.sourceId);
    if (media && !site) continue;
    if (row.sourceId === USGS && row.eventLocation?.countryCode !== 'US') continue;
    const rights = row.rights;
    // A failed next run must not leave a report in Redis beyond its rights window.
    if (!sources.has(row.sourceId) || rights?.commercialRedistribution !== true || !Number.isInteger(rights.retentionDays)
      || rights.retentionDays < 1 || row.sourcePublishedAt + Math.min(DAYS, rights.retentionDays) * DAY <= now + TTL_SECONDS * 1000
      || row.sourcePublishedAt > now) continue;
    let canonicalUrl;
    try {
      canonicalUrl = canonical(row.canonicalUrl);
    } catch {
      continue;
    }
    if (revoked.has(row.canonicalUrl) || revoked.has(canonicalUrl)) continue;
    const summary = rights.snippetAllowed === true && Number.isInteger(rights.maxSnippetChars) && rights.maxSnippetChars > 0
      ? (row.permittedSnippet ?? '').slice(0, Math.min(320, rights.maxSnippetChars)) : '';
    const local = LOCAL_BY_SOURCE.get(row.sourceId);
    if (local && new URL(row.canonicalUrl).hostname !== local.host) continue;
    const authority = (OFFICIAL.has(row.sourceId) || local?.agency) ? 'official' : 'local_media';
    const expiresAt = Number.isFinite(row.expiresAt)
      ? row.expiresAt
      : authority === 'local_media'
        ? row.sourcePublishedAt + LOCAL_MEDIA_EXPIRY_MS
        : null;
    // Keep CBS and state agency reports pinned to their own article/notice key so
    // official notices never collapse into local-media syndication. Local media
    // outlets cluster in IncidentTracker with same-city, subject, and reprint guards.
    const isolatedUsKey = (media && (!local || local.agency)) ? row.reportId : null;
    reports.push({
      reportId: row.reportId, source: row.sourceId, language: row.language,
      authority,
      title: row.title, summary, url: row.canonicalUrl,
      publishedAt: row.sourcePublishedAt, ingestedAt: row.ingestedAt,
      ...(Number.isFinite(row.firstPublishedAt) && row.firstPublishedAt < row.sourcePublishedAt
        && row.sourcePublishedAt - row.firstPublishedAt <= 36 * 3_600_000
        ? { firstPublishedAt: row.firstPublishedAt } : {}),
      expiresAt: row.sourceId === USGS ? row.sourcePublishedAt + DAY : expiresAt,
      ...(row.sourceId === USGS ? {
        occurredAt: row.sourcePublishedAt,
        providerGeometry: { ...row.eventLocation, provenance: 'official_notice' },
        externalEventKey: canonicalUrl,
      } : {}),
      ...(isolatedUsKey ? { externalEventKey: isolatedUsKey } : {}),
      ...(local ? { incidentSiteLabel: site.label } : {}),
      // geographicScope describes the publisher, never the event.
    });
  }
  return reports.sort((a, b) => a.ingestedAt - b.ingestedAt || a.reportId.localeCompare(b.reportId));
}

// Rebuild from current evidence so removed text, locations and corroboration
// cannot survive in aggregates. Reconcile identity by surviving report IDs,
// since a corrected place or date can change the tracker's initial ID.
function reconcile(serialized, previousStore, previousReconcile, now) {
  const prior = new Map(previousStore?.incidents.map(record => [record.id, record]));
  const used = new Set();
  const nextReportToIncident = {};
  const nextReportHashes = {};

  for (const record of serialized.incidents) {
    const ids = record.sources.map(source => source.reportId);
    for (const id of ids) {
      nextReportHashes[id] = hashReportSnapshot(serialized.reportSnapshots[id]);
    }
    const old = ids
      .map(id => prior.get(previousReconcile?.reportToIncident?.[id]))
      .find(item => item && !used.has(item.id));
    if (old) {
      record.id = old.id;
      const unchanged = ids.length === old.sources.length
        && old.lifecycle === record.lifecycle
        // Derived evidence can change when classification or geography improves.
        && old.incidentClass === record.incidentClass && old.severity === record.severity
        && old.confidence === record.confidence && isDeepStrictEqual(old.corroboration, record.corroboration)
        && isDeepStrictEqual(old.location, record.location)
        && isDeepStrictEqual(old.impact, record.impact)
        && ids.every(id =>
          previousReconcile?.reportToIncident?.[id] === old.id
          && previousReconcile?.reportHashes?.[id] === nextReportHashes[id]);
      if (unchanged) {
        Object.assign(record, old);
      } else {
        record.revision = old.revision + 1;
        record.timestamps.firstSeenAt = Math.min(old.timestamps.firstSeenAt, record.timestamps.firstSeenAt);
        record.timestamps.updatedAt = now;
        const history = old.history.filter(entry => entry.recordedAt > now - DAYS * DAY && entry.reportIds.every(id => ids.includes(id)));
        record.history = [...history.slice(-31), {
          revision: record.revision, recordedAt: now, changeKind: record.tombstone ? 'withdrawn' : 'updated',
          summary: 'Retained report evidence changed.', reportIds: ids,
        }];
      }
    } else if (prior.has(record.id) || used.has(record.id)) {
      record.id = 'inc_' + createHash('sha256').update(ids.join('\0')).digest('hex').slice(0, 24);
    }
    used.add(record.id);
    for (const id of ids) nextReportToIncident[id] = record.id;
  }

  return {
    store: { version: 1, incidents: serialized.incidents },
    reconcileState: {
      version: 1,
      reportToIncident: nextReportToIncident,
      reportHashes: nextReportHashes,
    },
  };
}

function locateReport(report) {
  if (report.source === NWS) return nwsLocation(report.county);
  if (isUsMedia(report.source)) return usLocality(report.title, report.source);
  if (report.language !== 'fr') return geolocateReport(report);
  const title = stripNearbyCities(stripWireDateline(report.title).body);
  const summary = stripNearbyCities(stripWireDateline(report.summary).body);
  const { sanitized: evidence, redacted } = redactPersonalAddress(title + '. ' + summary);
  // Distinguish the incident site from endpoints of a disrupted route.
  const site = title.match(/^(.+ [àÀ] [^:]+)\s*:\s*.*\bentre .+ et .+/u);
  if (site) {
    const clause = qualifySiteDepartment(redactPersonalAddress(site[1]).sanitized);
    const parts = clause.split(/(?:,\s*|\s+et\s+)(?:[àÀ] )?(?=\p{Lu})/u);
    if (parts.length > 1) {
      const sites = geolocateReport({ ...report, title: clause, summary: '' });
      if (sites.precision === 'multi_area' && sites.areas.length >= parts.length) return { ...sites, redactedPersonalAddress: redacted };
      // The general gazetteer may omit small communes. Check full foreign
      // context once, then resolve the remaining names within the same list.
      const first = frenchLocality(parts[0], evidence);
      const places = first && [first, ...parts.slice(1).map(part => frenchLocality('à ' + part))];
      if (places?.every(Boolean)) {
        const areas = places.map(({ label, countryCode, precision, coordinates, uncertaintyRadiusKm, adminCodes }) =>
          ({ name: label, countryCode, precision, coordinates, uncertaintyRadiusKm, adminCodes }));
        return buildMultiAreaLocation(areas, redacted);
      }
    } else {
      const explicit = frenchLocality(clause, evidence);
      if (explicit) return { ...explicit, redactedPersonalAddress: redacted };
    }
  }
  const sanitizedSummary = redactPersonalAddress(summary).sanitized;
  const hasExplicitSummarySite = commune => !mentionsCommune(summary, commune.label)
    && citedSites(sanitizedSummary).some(s =>
      geolocateReport({ ...report, title: '', summary: s }).precision !== 'unknown' || frenchLocality(s, evidence));
  // A leading commune desk heading ("Ostheim. Accident sur la RD83 entre Strasbourg et Colmar")
  // identifies the incident site when route context names real corridor endpoints distinct from
  // the heading commune and the summary does not explicitly cite another incident site.
  const headingRoute = title.match(/^([^.:!?]{2,60})[.:]\s+([^.!?\n]*?)\bentre\s+([^.;!?\n]{2,120})/u);
  if (headingRoute
    && /\b(?:route|autoroute|ligne|voie|trafic|circulation|trains?|tgv|ter|rer|axe|tunnel|pont|rocade|périphérique|(?:rd|rn|[adn])\d+)\b/iu.test(headingRoute[2])) {
    const endpointMatch = headingRoute[3].match(/^((?:[Ll]es?\s+|[Ll]a\s+|[Ll]['’])?\p{Lu}[\p{L}’'-]+(?:\s+[\p{L}’'-]+){0,3})\s+et\s+((?:[Ll]es?\s+|[Ll]a\s+|[Ll]['’])?\p{Lu}[\p{L}’'-]+(?:\s+[\p{L}’'-]+){0,3})/u);
    if (endpointMatch) {
      const isRoutePlace = name =>
        geolocateReport({ ...report, title: '', summary: 'à ' + name }).precision !== 'unknown'
        || Boolean(frenchLocality('à ' + name, evidence));
      if (isRoutePlace(endpointMatch[1]) || isRoutePlace(endpointMatch[2])) {
        const trailingAfterEndpoints = headingRoute[3].slice(endpointMatch[0].length);
        const hasBodySite = [headingRoute[2], trailingAfterEndpoints].some(part =>
          citedSites(redactPersonalAddress(part).sanitized).some(s =>
            geolocateReport({ ...report, title: '', summary: s }).precision !== 'unknown' || frenchLocality(s, evidence)));
        const headingCommune = !hasBodySite
          ? frenchLocality(redactPersonalAddress(headingRoute[1] + '.').sanitized, evidence)
          : undefined;
        if (headingCommune && !mentionsCommune(headingRoute[3], headingCommune.label) && !hasExplicitSummarySite(headingCommune)) {
          return { ...headingCommune, redactedPersonalAddress: redacted };
        }
      }
    }
  }
  // Prefer an unambiguous French commune named in the headline to a city the
  // summary merely mentions (e.g. a train destination), unless the summary puts
  // something "à/au <city>" elsewhere and never names the headline commune.
  const titleBase = geolocateReport({ ...report, title, summary: '' });
  const titleCommune = titleBase.precision === 'unknown' && titleBase.provenance !== 'conflicting_evidence'
    ? frenchLocality(redactPersonalAddress(title).sanitized, evidence)
    : undefined;
  if (titleCommune && !hasExplicitSummarySite(titleCommune)) {
    return { ...titleCommune, redactedPersonalAddress: redacted };
  }
  // Do not let a foreign resort headline (e.g. "Incendie de Crans-Montana") pin to a French
  // commune mentioned only in a historical comparison in the summary, unless the headline
  // only references Crans-Montana as background to a separate current incident ("Après l'incendie de Crans-Montana, un bar évacué...").
  const cransBackground = title.match(/(?:après|suite\s+à|depuis|comme)\s+(?:l['’]|le\s+|la\s+)?(?:incendie|feu|drame|explosion|accident|avalanche)\s+(?:du\s+Nouvel\s+[Aa]n\s+à\s+|de\s+|à\s+)Crans[- ]Montana\b/iu);
  const separateIncidentAfterCrans = cransBackground
    && /(?<!\p{L})(?:évacu(?:é|e|és|ées|ation)|ferm(?:é|e|és|ées|eture)|départ\s+de\s+feu|incendie|alerte|explosion|fuite|accident|collision|fusillade|agression|attaque)(?!\p{L})/iu.test(
      title.slice(cransBackground.index + cransBackground[0].length),
    );
  if (titleBase.precision === 'unknown' && !titleCommune
    && /\b(?:incendie|feu|drame|explosion|accident|avalanche)\s+(?:du\s+Nouvel\s+[Aa]n\s+à\s+|de\s+|à\s+)Crans[- ]Montana\b/iu.test(title)
    && !separateIncidentAfterCrans) {
    return { ...titleBase, countryCode: 'CH', label: 'Unspecified location in CH', redactedPersonalAddress: redacted };
  }
  const base = geolocateReport({ ...report, title, summary });
  // Do not collapse a nationwide/multi-region alert headline (e.g. "63 départements")
  // into a single region example mentioned only in the summary.
  const nationwideAlert = /\b(?:(?:\d{2,}|dix|onze|douze|treize|quatorze|quinze|seize|vingt|trente|quarante|cinquante|soixante|quatre-vingts?)\s+départements|toute la France|balayer la France|traverse la France|les régions les plus touchées|plusieurs régions(?!\s+(?:(?:sont|restent|seront|demeurent)\s+)?(?:épargnée?s?|préservée?s?|à l['’]écart|hors\b)))/iu.test(title);
  if (base.precision === 'region' && titleBase.precision === 'unknown' && !titleCommune && nationwideAlert) {
    return { ...titleBase, countryCode: 'FR', label: 'Unspecified location in FR', redactedPersonalAddress: redacted };
  }
  if (base.precision !== 'unknown' || base.provenance === 'conflicting_evidence') return base;
  const commune = frenchLocality(evidence);
  if (commune) return { ...commune, redactedPersonalAddress: base.redactedPersonalAddress };
  // Fall back to French department or region (region / multi_area precision) when no
  // commune resolved. Explicit French area evidence takes precedence over secondary foreign
  // mentions, while a >3-area headline stays broad instead of narrowing from the summary.
  const sanitizedTitle = redactPersonalAddress(title).sanitized;
  const titleForeign = frenchForeignCountry(sanitizedTitle);
  const titleAreaResult = titleForeign?.isHeading ? null : frenchAreaLocation(sanitizedTitle, evidence);
  if (titleAreaResult && !titleAreaResult.tooBroad) {
    if (titleAreaResult.areas.length === 1) {
      return { ...titleAreaResult.areas[0], redactedPersonalAddress: base.redactedPersonalAddress };
    }
    const multi = titleAreaResult.areas.map(({ label, countryCode, precision, coordinates, uncertaintyRadiusKm, adminCodes }) =>
      ({ name: label, countryCode, precision, coordinates, uncertaintyRadiusKm, adminCodes }));
    return buildMultiAreaLocation(multi, base.redactedPersonalAddress);
  }
  if (titleAreaResult?.tooBroad) {
    return { ...base, countryCode: 'FR', label: 'Unspecified location in FR' };
  }
  const titleExplicitFrance =
    /\b(?:en France|sur (?:toute )?la France|dans toute la France|traverse la France|à travers la France|a travers la France|dans l['’]Hexagone|en Hexagone)\b/iu.test(sanitizedTitle);
  if (!titleForeign && !titleExplicitFrance && !nationwideAlert) {
    const summaryAreaResult = frenchAreaLocation(sanitizedSummary, evidence);
    if (summaryAreaResult && !summaryAreaResult.tooBroad) {
      if (summaryAreaResult.areas.length === 1) {
        return { ...summaryAreaResult.areas[0], redactedPersonalAddress: base.redactedPersonalAddress };
      }
      const multi = summaryAreaResult.areas.map(({ label, countryCode, precision, coordinates, uncertaintyRadiusKm, adminCodes }) =>
        ({ name: label, countryCode, precision, coordinates, uncertaintyRadiusKm, adminCodes }));
      return buildMultiAreaLocation(multi, base.redactedPersonalAddress);
    }
    if (summaryAreaResult?.tooBroad) {
      return { ...base, countryCode: 'FR', label: 'Unspecified location in FR' };
    }
  }
  // Preserve explicit French headline scope before checking foreign mentions, while letting
  // explicit foreign headlines win over country-neutral nationwide wording.
  if (titleForeign && !titleExplicitFrance) {
    return { ...base, countryCode: titleForeign.countryCode, label: `Unspecified location in ${titleForeign.countryCode}` };
  }
  if (titleExplicitFrance) {
    return { ...base, countryCode: 'FR', label: 'Unspecified location in FR' };
  }
  const summaryForeign = frenchForeignCountry(sanitizedSummary, { ignoreComparisons: true });
  if (summaryForeign && !/\ben France\b/u.test(sanitizedSummary)) {
    return { ...base, countryCode: summaryForeign.countryCode, label: `Unspecified location in ${summaryForeign.countryCode}` };
  }
  // Keep explicit national scope searchable without manufacturing a map pin.
  if (nationwideAlert || /\ben France\b/u.test(evidence)) {
    return { ...base, countryCode: 'FR', label: 'Unspecified location in FR' };
  }
  return base;
}

function parseStoredOrRaw(raw) {
  if (typeof raw !== 'string') return raw;
  try {
    return parseStoredSeedJson(raw);
  } catch {
    return raw;
  }
}

export async function produceIncidents(read, now = Date.now(), onClassified = undefined, live = undefined) {
  const summary = unwrapEnvelope(await read('GET', PREFIX + ':last-run')).data;
  if (!summary?.sources?.some(source => source.status === 'ok') || !Number.isFinite(summary.finishedAt)
    || now - summary.finishedAt > 90 * 60_000) throw new Error('Missing or stale retained report run');
  const sources = new Set(summary.sources.map(source => source.sourceId));
  const rawStore = await read('GET', STORE_KEY);
  const previousStore = unwrapEnvelope(parseStoredOrRaw(rawStore)).data;
  if (rawStore !== null && (previousStore?.version !== 1 || !Array.isArray(previousStore.incidents))) {
    throw new Error('Invalid previous incident store');
  }
  const rawReconcile = await read('GET', RECONCILE_STATE_KEY);
  let previousReconcile = null;
  if (rawReconcile !== null) {
    const parsedReconcile = unwrapEnvelope(parseStoredOrRaw(rawReconcile)).data;
    if (parsedReconcile?.version !== 1
      || !parsedReconcile.reportToIncident || typeof parsedReconcile.reportToIncident !== 'object'
      || !parsedReconcile.reportHashes || typeof parsedReconcile.reportHashes !== 'object') {
      throw new Error('Invalid previous incident reconcile state');
    }
    previousReconcile = parsedReconcile;
  } else if (previousStore?.reportToIncident && previousStore?.reportSnapshots) {
    // Graceful first-run fallback when migrating from legacy store payloads containing raw reportSnapshots.
    const legacyHashes = {};
    for (const [id, snapshot] of Object.entries(previousStore.reportSnapshots)) {
      legacyHashes[id] = hashReportSnapshot(snapshot);
    }
    previousReconcile = {
      version: 1,
      reportToIncident: previousStore.reportToIncident,
      reportHashes: legacyHashes,
    };
  }
  const latest = new Map();
  // Read the same buckets the completed run wrote, including during rollback.
  const hasUS = [...sources].some(isUsSource);
  // Seven rolling days intersect eight UTC dates. Scan one hash at a time via
  // bounded HSCAN pages so each REST response stays within Upstash's response cap.
  for (let offset = DAYS; offset >= 0; offset--) {
    const day = new Date(now - offset * DAY).toISOString().slice(0, 10);
    await readBucket(read, PREFIX + ':day:' + day, latest);
    if (hasUS) await readBucket(read, PREFIX + ':day:us:' + day, latest);
  }
  if (latest.size === 0 && (summary.storedCount > 0 || summary.updatedCorrectionCount > 0)) {
    throw new Error('Retained report run wrote rows but all day hashes are empty');
  }
  const revoked = await read('SMEMBERS', REVOKED_URLS);
  if (!Array.isArray(revoked)) throw new Error('Invalid revocation set');
  const blocked = buildRevokedSet(revoked);
  let reports = eligibleReports(latest, sources, blocked, now);
  if (usIncidentSources().some(s => s.sourceId === NWS)) {
    const snapshot = summary.sources.find(s => s.sourceId === NWS && s.status === 'ok');
    for (const { url, county, event, sent, expires } of snapshot?.notices ?? []) {
      const location = nwsLocation(county);
      if (!location || expires <= now || blocked.has(url) || blocked.has(canonical(url))) continue;
      reports.push({
        reportId: 'nws:' + createHash('sha256').update(url).digest('hex').slice(0, 24),
        source: NWS, authority: 'official', language: 'en', county, summary: '',
        title: 'Weather warning: ' + event + ' in ' + location.label + ', ' + location.adminCodes.admin1,
        url, externalEventKey: url, publishedAt: sent, ingestedAt: snapshot.observedAt, expiresAt: expires,
      });
    }
  }
  const batches = [];
  if (live?.apiKey) {
    const markets = [];
    if (live.france !== false) markets.push(['FR', 'franceConsensusV1']);
    if (live.us) markets.push(['US', 'usConsensusV1']);
    await Promise.all(markets.map(async ([country, key]) => {
      const consensus = await incidentConsensus({
        ...live, country, reports, previous: previousReconcile?.[key], locate: locateReport,
        redact: redactPersonalAddress,
        loadRevocations: live.loadRevocations ?? (() => loadRevocations(read)),
      });
      batches.push({ country, key, consensus });
    }));
    const isRevoked = await loadRevocations(read);
    reports = reports.filter(r => !isRevoked(r.url));
  }
  const tracker = new IncidentTracker(locateReport, new Map(batches.flatMap(b => [...b.consensus.decisions])));
  const results = tracker.ingestBatch(reports);
  for (const { country, consensus } of batches) {
    let addedByClassifier = 0;
    let removedByClassifier = 0;
    for (const [index, report] of reports.entries()) {
      if (!consensus.decisions.has(report.reportId)) continue;
      const before = classifyReport(report).inclusion.included;
      const after = results[index].classified.inclusion.included;
      if (before && !after) removedByClassifier++;
      if (!before && after) addedByClassifier++;
    }
    console.log(country === 'FR' ? '[incidents] France consensus' : '[incidents] US consensus', JSON.stringify({ ...consensus.stats, addedByClassifier, removedByClassifier }));
  }
  tracker.applyExpiry(now);
  const result = reconcile(tracker.serialize(), previousStore, previousReconcile, now);
  for (const { key, consensus } of batches) result.reconcileState[key] = consensus.cache;
  // Keep only the newest eligible evidence per source. A later revocation
  // invalidates its freshness until the next rebuild selects a replacement.
  const newest = new Map();
  for (const [index, report] of reports.entries()) {
    if (results[index].status === 'excluded') continue;
    if ((newest.get(report.source)?.publishedAt ?? 0) < report.publishedAt) {
      newest.set(report.source, { publishedAt: report.publishedAt, url: canonical(report.url) });
    }
  }
  result.store.contentBySource = Object.fromEntries(newest);
  if (summary.usStates) {
    const states = structuredClone(summary.usStates);
    for (const stats of Object.values(states)) stats.incidents = 0;
    for (const record of result.store.incidents) {
      if (record.tombstone || !record.sources.some(src => LOCAL_BY_SOURCE.has(src.source))) continue;
      const stats = states[record.location.adminCodes?.admin1];
      if (stats) stats.incidents++;
    }
    console.log('[incidents] US local coverage', JSON.stringify(states));
  }
  onClassified?.(reports, results);
  return result;
}

export async function publishIncidentSnapshot(result, context) {
  const reconcileJson = JSON.stringify(result.reconcileState);
  const reconcilePayload = typeof context.payload === 'string' && context.payload.startsWith(GZIP_PAYLOAD_PREFIX)
    ? encodeGzipPayload(reconcileJson)
    : reconcileJson;
  await publishFencedPair(context, RECONCILE_STATE_KEY, reconcilePayload);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  loadEnvFile(import.meta.url);
  const { url, token } = getRedisCredentials();
  const read = async (...args) => (await withRetry(() => redisCommand(url, token, args))).result;
  const trial = shadowTrial(
    process.env.FRANCE_JEV_SHADOW_START_UTC,
    process.env.FRANCE_GEMINI_SHADOW_FOR_TRIAL_UTC,
    process.env.FRANCE_SHADOW_EXTEND_FOR_TRIAL_UTC,
  );
  const apiKey = process.env.OPENROUTER_API_KEY?.trim();
  if (process.env.FRANCE_JEV_SHADOW_START_UTC && (!trial || !apiKey)) {
    console.warn('[incidents] Jev shadow disabled: check UTC start and OpenRouter credentials');
  }
  // Keep inputs outside the published store, reconcile state and seed metadata.
  let shadowBatch;
  const france = process.env.FRANCE_INCIDENT_CONSENSUS === '1';
  const us = process.env.US_INCIDENT_CONSENSUS === '1' && usIncidentSources().some(s => isUsMedia(s.sourceId));
  const live = france || us ? {
    france, us,
    apiKey,
    // Optional per-batch refreshes cannot spend the publication reader's retry budget.
    loadRevocations: timeoutMs => loadRevocations(async (...args) =>
      (await redisCommand(url, token, args, { timeoutMs })).result),
  } : undefined;
  if (live && !apiKey) console.warn('[incidents] Live consensus missing credentials, using rules');
  const capture = !france && trial && apiKey && Date.now() >= trial.start && Date.now() < trial.end
    ? (reports, results) => { shadowBatch = { reports, results }; } : undefined;
  await runSeed('incidents', 'public-safety', STORE_KEY, () => produceIncidents(read, Date.now(), capture, live), {
    ttlSeconds: TTL_SECONDS, maxStaleMin: 90, extendTtlOnFailure: false,
    compressPayload: true,
    sourceVersion: 'public-safety-v1', schemaVersion: 1,
    publishTransform: result => result.store,
    validateFn: store => store.version === 1 && Array.isArray(store.incidents),
    declareRecords: store => store.incidents.length, zeroIsValid: true,
    publishAtomically: publishIncidentSnapshot,
    afterFreshness: async () => {
      await withRetry(() => redisCommand(url, token, ['SET', 'seed-activated:incidents:public-safety', '1']));
      if (shadowBatch) {
        const redis = async (...args) => (await redisCommand(url, token, args, { timeoutMs: 2500 })).result;
        const stats = await runFranceShadow({ ...shadowBatch, redis, trial, apiKey });
        if (stats) console.log(trial.gemini ? '[incidents] Jev + Gemini shadow' : '[incidents] Jev shadow', stats);
      }
    },
  });
}
