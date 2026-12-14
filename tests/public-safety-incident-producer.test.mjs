import assert from 'node:assert/strict';
import { test } from 'node:test';
import { produceIncidents, STORE_KEY } from '../scripts/seed-public-safety-incidents.mjs';
import { buildEnvelope } from '../scripts/_seed-envelope-source.mjs';

const { RedisIncidentDataSource, INCIDENTS_STORE_REDIS_KEY } = await import('../server/worldmonitor/incidents/v1/store.ts');
const now = Date.UTC(2026, 11, 13, 12);
const day = 86_400_000;
const report = {
  reportId: 'ouest-france:abc', sourceId: 'Ouest-France', revision: 1,
  language: 'fr', canonicalUrl: 'https://www.ouest-france.fr/item',
  title: 'Évacuation à la gare de Lyon à Paris après la découverte d’un colis suspect',
  sourcePublishedAt: now - day, ingestedAt: now - day, retainedFrom: 'scheduled-ingestion',
  geographicScope: ['FR'], permittedSnippet: 'Privileged text',
  rights: { commercialRedistribution: true, retentionDays: 7, snippetAllowed: false },
};

function envelope(data) {
  return JSON.stringify(buildEnvelope({ fetchedAt: now, state: 'OK', recordCount: 1, schemaVersion: 1, sourceVersion: 'v1', data }));
}

function reader(rows, prior, revoked = []) {
  return async (command, key) => {
    if (key === 'news:report-retention:v1:last-run') return envelope({ finishedAt: now, sources: [{ sourceId: report.sourceId, status: 'ok' }] });
    if (key === STORE_KEY) return prior ? envelope(prior) : null;
    if (key === 'news:digest:revoked-urls:v1') return revoked;
    assert.equal(command, 'HGETALL');
    return rows.filter(row => key === 'news:report-retention:v1:day:' + new Date(row.sourcePublishedAt).toISOString().slice(0, 10))
      .flatMap(row => [row.reportId, JSON.stringify(row)]);
  };
}

test('retained reports reach the Redis RPC reader and same-ID corrections replace prior evidence once', async t => {
  const initial = await produceIncidents(reader([report]), now);
  assert.equal(initial.incidents.length, 1);
  assert.ok(!JSON.stringify(initial).includes('Privileged text'));
  const correction = { ...report, revision: 2, sourcePublishedAt: now, ingestedAt: now,
    title: 'Évacuation à Marseille après la découverte d’un colis suspect' };
  const updated = await produceIncidents(reader([report, correction], initial), now);
  assert.equal(updated.incidents[0].id, initial.incidents[0].id);
  assert.equal(updated.incidents[0].revision, 2);
  assert.equal(updated.incidents[0].sources.length, 1);
  assert.equal(updated.incidents[0].title, correction.title);
  assert.deepEqual(await produceIncidents(reader([correction], updated), now + 1000), updated);

  assert.equal(STORE_KEY, INCIDENTS_STORE_REDIS_KEY);
  const env = process.env;
  process.env = { ...env, UPSTASH_REDIS_REST_URL: 'https://redis.invalid', UPSTASH_REDIS_REST_TOKEN: 'fixture', LOCAL_API_MODE: '' };
  t.after(() => { process.env = env; });
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/pipeline')) return Response.json([{ result: [report.canonicalUrl + '?utm_source=feed#story'] }]);
    return Response.json({ result: decodeURIComponent(url).endsWith('/get/' + STORE_KEY) ? envelope(updated) : null });
  });
  const snapshot = await new RedisIncidentDataSource().loadSnapshot(now);
  assert.equal(snapshot.storeUnavailable, false);
  assert.ok(snapshot.revokedUrls.has(report.canonicalUrl));
  assert.equal(snapshot.records[0].title, correction.title);
});

test('expired, restricted and revoked reports leave no prior snapshots or lineage', async () => {
  const prior = await produceIncidents(reader([report]), now);
  for (const read of [
    reader([report], prior, [report.canonicalUrl + '?utm_source=feed#story']),
    reader([{ ...report, rights: { ...report.rights, commercialRedistribution: false } }], prior),
    reader([{ ...report, sourcePublishedAt: now - 7 * day }], prior),
    reader([{ ...report, sourcePublishedAt: now - 7 * day + 3600_000 }], prior),
    reader([{ ...report, sourceId: 'Not in the last report run' }], prior),
  ]) {
    const result = await produceIncidents(read, now);
    assert.equal(result.incidents.length, 0);
    assert.ok(!JSON.stringify(result).includes(report.reportId));
  }
});

test('unavailable upstream, malformed hash and unreadable revocations cannot publish an empty store', async () => {
  const read = reader([]);
  for (const [target, bad] of [['HGETALL', null], ['HGETALL', ['field']], ['SMEMBERS', null], ['GET', null]]) {
    await assert.rejects(produceIncidents((cmd, key) => cmd === target ? bad : read(cmd, key), now));
  }
  await assert.rejects(produceIncidents((cmd, key) => key.endsWith(':last-run')
    ? envelope({ finishedAt: now, sources: [{ sourceId: report.sourceId, status: 'ok' }], storedCount: 1 })
    : read(cmd, key), now), /all day hashes/);
  await assert.rejects(produceIncidents(read, now + day), /stale/);
  await assert.rejects(produceIncidents((cmd, key) => key === STORE_KEY ? 'bad' : read(cmd, key), now), /previous/);
});
