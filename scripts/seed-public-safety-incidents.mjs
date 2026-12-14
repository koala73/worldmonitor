#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { register } from 'tsx/esm/api';
import { getRedisCredentials, loadEnvFile, redisCommand, runSeed } from './_seed-utils.mjs';
import { unwrapEnvelope } from './_seed-envelope-source.mjs';

register();
const { IncidentTracker } = await import('../server/worldmonitor/incidents/tracker.ts');

export const STORE_KEY = 'incidents:public-safety:v1:store';
const PREFIX = 'news:report-retention:v1';
const DAY = 86_400_000;
const DAYS = 7;
const TTL_SECONDS = 7200;
const OFFICIAL = new Set(['CERT-FR', 'EU Civil Protection']);
const { canonicalIncidentUrl: canonical } = await import('../shared/incident-url.ts');

function readBucket(raw, latest) {
  const pairs = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? Object.entries(raw).flat() : null;
  if (!pairs || pairs.length % 2) throw new Error('Invalid retained report hash');
  for (let i = 0; i < pairs.length; i += 2) {
    const row = JSON.parse(pairs[i + 1]);
    if (!row || typeof row.retainedFrom !== 'string') throw new Error('Malformed retained report');
    if (row.retainedFrom !== 'scheduled-ingestion') continue;
    if (!row.reportId || row.reportId !== pairs[i] || !Number.isSafeInteger(row.revision) || row.revision < 1
      || !Number.isFinite(row.sourcePublishedAt) || !Number.isFinite(row.ingestedAt)
      || !row.sourceId || !row.title || !row.language || !row.canonicalUrl) throw new Error('Invalid retained report');
    // A cross-day correction writes the replacement before deleting the old field.
    const old = latest.get(row.reportId);
    if (!old || row.revision > old.revision || (row.revision === old.revision && row.ingestedAt > old.ingestedAt)) {
      latest.set(row.reportId, row);
    }
  }
}

function eligibleReports(latest, sources, revoked, now) {
  const reports = [];
  for (const row of latest.values()) {
    const rights = row.rights;
    // A failed next run must not leave a report in Redis beyond its rights window.
    if (!sources.has(row.sourceId) || rights?.commercialRedistribution !== true || !Number.isInteger(rights.retentionDays)
      || rights.retentionDays < 1 || row.sourcePublishedAt + Math.min(DAYS, rights.retentionDays) * DAY <= now + TTL_SECONDS * 1000
      || row.sourcePublishedAt > now || revoked.has(canonical(row.canonicalUrl))) continue;
    const summary = rights.snippetAllowed === true && Number.isInteger(rights.maxSnippetChars) && rights.maxSnippetChars > 0
      ? (row.permittedSnippet ?? '').slice(0, Math.min(320, rights.maxSnippetChars)) : '';
    reports.push({
      reportId: row.reportId, source: row.sourceId, language: row.language,
      authority: OFFICIAL.has(row.sourceId) ? 'official' : 'local_media',
      title: row.title, summary, url: row.canonicalUrl,
      publishedAt: row.sourcePublishedAt, ingestedAt: row.ingestedAt,
      // geographicScope describes the publisher, never the event.
    });
  }
  return reports.sort((a, b) => a.ingestedAt - b.ingestedAt || a.reportId.localeCompare(b.reportId));
}

// Rebuild from current evidence so removed text, locations and corroboration
// cannot survive in aggregates. Reconcile identity by surviving report IDs,
// since a corrected place or date can change the tracker's initial ID.
function reconcile(store, previous, now) {
  const prior = new Map(previous?.incidents.map(record => [record.id, record]));
  const used = new Set();
  for (const record of store.incidents) {
    const ids = record.sources.map(source => source.reportId);
    const old = ids.map(id => prior.get(previous?.reportToIncident[id])).find(item => item && !used.has(item.id));
    if (old) {
      record.id = old.id;
      const unchanged = ids.length === old.sources.length && ids.every(id =>
        previous.reportToIncident[id] === old.id &&
        JSON.stringify(previous.reportSnapshots[id]) === JSON.stringify(store.reportSnapshots[id]));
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
    for (const id of ids) store.reportToIncident[id] = record.id;
  }
  return store;
}

export async function produceIncidents(read, now = Date.now()) {
  const summary = unwrapEnvelope(await read('GET', PREFIX + ':last-run')).data;
  if (!summary?.sources?.some(source => source.status === 'ok') || !Number.isFinite(summary.finishedAt)
    || now - summary.finishedAt > 90 * 60_000) throw new Error('Missing or stale retained report run');
  const sources = new Set(summary.sources.map(source => source.sourceId));
  const raw = await read('GET', STORE_KEY);
  const previous = unwrapEnvelope(raw).data;
  if (raw !== null && (previous?.version !== 1 || !Array.isArray(previous.incidents)
    || !previous.reportSnapshots || !previous.reportToIncident)) throw new Error('Invalid previous incident store');
  const latest = new Map();
  // Seven rolling days intersect eight UTC dates. Fetch one hash at a time
  // to keep each REST response within the upstream 4 MiB bucket budget.
  for (let offset = DAYS; offset >= 0; offset--) {
    const day = new Date(now - offset * DAY).toISOString().slice(0, 10);
    readBucket(await read('HGETALL', PREFIX + ':day:' + day), latest);
  }
  if (latest.size === 0 && (summary.storedCount > 0 || summary.updatedCorrectionCount > 0)) {
    throw new Error('Retained report run wrote rows but all day hashes are empty');
  }
  const revoked = await read('SMEMBERS', 'news:digest:revoked-urls:v1');
  if (!Array.isArray(revoked)) throw new Error('Invalid revocation set');
  const tracker = new IncidentTracker();
  tracker.ingestBatch(eligibleReports(latest, sources, new Set(revoked.map(canonical)), now));
  return reconcile(tracker.serialize(), previous, now);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  loadEnvFile(import.meta.url);
  const { url, token } = getRedisCredentials();
  const read = async (...args) => (await redisCommand(url, token, args)).result;
  await runSeed('incidents', 'public-safety', STORE_KEY, () => produceIncidents(read), {
    ttlSeconds: TTL_SECONDS, maxStaleMin: 90, extendTtlOnFailure: false,
    sourceVersion: 'public-safety-v1', schemaVersion: 1,
    validateFn: store => store.version === 1 && Array.isArray(store.incidents),
    declareRecords: store => store.incidents.length, zeroIsValid: true,
    afterFreshness: async () => {
      await redisCommand(url, token, ['SET', 'seed-activated:incidents:public-safety', '1']);
    },
  });
}
