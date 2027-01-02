import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyReport } from '../server/worldmonitor/incidents/classify.ts';
import { LOCAL_BY_SOURCE, US_LOCAL_FEEDS } from '../scripts/shared/us-local-feeds.js';
import { CBS, NWS, usIncidentSources } from '../scripts/shared/us-public-safety-sources.js';
import { usLocality, nwsLocation, nwsNotices } from '../scripts/shared/us-incident-evidence.mjs';
import { checkpointKey, fetchFeedXml, seedEuPublicSafetyReports } from '../scripts/seed-eu-public-safety-reports.mjs';
import { produceIncidents, publishIncidentSnapshot, STORE_KEY, RECONCILE_STATE_KEY } from '../scripts/seed-public-safety-incidents.mjs';
import { GZIP_PAYLOAD_PREFIX, encodeGzipPayload } from '../scripts/_seed-payload-codec.mjs';

test('local feed candidates cover all states and DC without granting rights', t => {
  const env = process.env;
  process.env = { ...env, US_INCIDENT_PILOT: '1', US_INCIDENT_LOCAL_RIGHTS: '*' };
  t.after(() => { process.env = env; });
  const states = new Set(US_LOCAL_FEEDS.map(f => f.state));
  assert.equal(states.size, 51);
  assert.ok(states.has('DC'));
  assert.equal(LOCAL_BY_SOURCE.size, US_LOCAL_FEEDS.length);
  for (const state of states) assert.ok(US_LOCAL_FEEDS.filter(f => f.state === state && !f.agency).length >= 2, state);
  assert.ok(US_LOCAL_FEEDS.filter(f => !f.agency).length >= 150);
  assert.ok(US_LOCAL_FEEDS.every(f => f.feedUrl.startsWith('https://')));
  assert.ok(!usIncidentSources().some(s => s.state));
  process.env.US_INCIDENT_LOCAL_RIGHTS = 'www.kgw.com';
  assert.deepEqual(usIncidentSources().filter(s => s.state).map(s => s.sourceId), ['kgw.com']);
  process.env.US_INCIDENT_PILOT = '0';
  assert.deepEqual(usIncidentSources(), []);
});

test('state disambiguates an explicit incident site without placing ambiguous headlines', () => {
  const site = title => usLocality(title, 'kgw.com');
  for (const suffix of [' on Monday.', ' Friday night!', ', police say.', ', OR, police say.', ', OR on Monday.', ' on Monday, police say.']) {
    assert.equal(site('House fire in Portland' + suffix)?.label, 'Portland', suffix);
  }
  assert.equal(usLocality('House fire in Carson City', 'kolotv.com')?.precision, 'locality');
  assert.equal(nwsLocation('32510').precision, 'region');
  assert.equal(site('Police respond to warehouse fire in Portland')?.label, 'Portland');
  assert.equal(site('Crews rush to a crash in Portland')?.label, 'Portland');
  assert.equal(site('Shooting in Portland, OR').adminCodes.admin1, 'OR');
  assert.equal(site('Shooting in Portland').adminCodes.admin1, 'OR');
  assert.equal(usLocality('Shooting in Portland', 'wmtw.com').adminCodes.admin1, 'ME');
  assert.equal(site('Portland warehouse fire shuts roads').eligibleForPreciseMapQuery, false);
  assert.equal(site('Evacuation in Multnomah County').coordinates, undefined);
  for (const title of ['Fire in Salem or Portland, OR', 'Portland man killed', 'Shooting near Portland', 'Fire in Portland, ME',
    'Crash on Salem to Portland route in Portland', 'Portland shooting suspect flees to Salem',
    'Police respond to Seattle shooting in Portland', 'Fire in Portland, police rush to Salem',
    'Fire in Portland, OR, police rush to Salem',
    'Shooting in Salem and Portland', 'Fire in Salem, not in Portland', 'Fire in Portland, Maine']) {
    assert.equal(site(title), undefined, title);
  }
});

test('local feeds recognize Census aliases and reject conflicting or international sites', () => {
  for (const [name, source, state] of [
    ['Lexington', 'wlky.com', 'KY'], ['Macon', 'wjcl.com', 'GA'], ['Athens', 'wjcl.com', 'GA'],
    ['Augusta', 'wjcl.com', 'GA'], ['Butte', 'ktvq.com', 'MT'],
    ['Nashville', 'wsmv.com', 'TN'], ['Boise', 'ktvb.com', 'ID'],
    ['Honolulu', 'civilbeat.org', 'HI'], ['Juneau', 'ktoo.org', 'AK'],
  ]) {
    const site = usLocality('House fire in ' + name, source);
    assert.equal(site?.label, name);
    assert.equal(site.adminCodes.admin1, state);
  }
  assert.equal(usLocality('Seattle shooting suspect arrested in Portland', 'kgw.com'), undefined);
  // A municipal agency naming a distant same-state city must not pin a homonymous neighborhood to another town (e.g. Louisville's Germantown vs Germantown, KY 162 km away).
  assert.equal(usLocality('Louisville Fire crews respond to house fire in Germantown', 'wlky.com'), undefined);
  assert.equal(usLocality('Louisville Metro police investigate shooting in Germantown', 'wlky.com'), undefined);
  assert.equal(usLocality('Louisville firefighters battle blaze in Germantown', 'whas11.com'), undefined);
  assert.equal(usLocality('Louisville Metropolitan Police investigate shooting in Germantown', 'whas11.com'), undefined);
  assert.equal(usLocality('Louisville police officers respond to shooting in Germantown', 'wlky.com'), undefined);
  assert.equal(usLocality('Louisville firefighters request mutual aid during house fire in Germantown', 'wlky.com'), undefined);
  assert.equal(usLocality('Louisville firefighters receive mutual aid during house fire in Germantown', 'wlky.com'), undefined);
  assert.equal(usLocality('Louisville Fire crews respond to house fire in St. Matthews', 'wlky.com')?.label, 'St. Matthews');
  assert.equal(usLocality('Louisville firefighters provide mutual aid during house fire in Lexington', 'wlky.com')?.label, 'Lexington');
  assert.equal(usLocality('Louisville police officer survives shooting in Lexington', 'wlky.com')?.label, 'Lexington');
  assert.equal(usLocality('Louisville police officers survive shooting in Lexington', 'wlky.com')?.label, 'Lexington');
  assert.equal(usLocality('Louisville Police Department officer survives shooting in Lexington', 'wlky.com')?.label, 'Lexington');
  assert.equal(usLocality('Louisville Police Dept. officer survives shooting in Lexington', 'wlky.com')?.label, 'Lexington');
  assert.equal(usLocality('Storm Lake police investigate robbery in Storm Lake', 'kcci.com')?.label, 'Storm Lake');
  assert.equal(usLocality('North Bend police investigate shooting in North Bend', 'kgw.com')?.label, 'North Bend');
  assert.equal(usLocality('West Chicago police investigate shooting in West Chicago', 'nbcchicago.com')?.label, 'West Chicago');
  assert.equal(usLocality('Santa Anna police investigate shooting in Coleman', 'kxxv.com')?.label, 'Coleman');
  for (const [name, source, state] of [['Mexico', 'kmbc.com', 'MO'], ['Brazil', 'wndu.com', 'IN']]) {
    assert.equal(usLocality('Flooding in ' + name, source), undefined);
    assert.equal(usLocality('Flooding in ' + name + ', ' + state, source)?.label, name);
  }
});

test('repeated locality names do not supply or hide a hazard keyword', () => {
  const classify = (title, incidentSiteLabel) => classifyReport({
    reportId: 'local-story', title, incidentSiteLabel, language: 'en', source: 'kcci.com',
    authority: 'local_media', publishedAt: Date.now(),
  }).incidentClass;
  assert.notEqual(classify('Storm Lake police investigate robbery in Storm Lake', 'Storm Lake'), 'hazard_weather');
  assert.equal(classify('Hurricane warning in Hurricane', 'Hurricane'), 'hazard_weather');
  assert.equal(classify('Storm warning in Storm Lake', 'Storm Lake'), 'hazard_weather');
});

test('US sources reach incidents with separate rights, warning expiry and state counts', async t => {
  const env = process.env;
  process.env = { ...env, US_INCIDENT_PILOT: '1', US_INCIDENT_CBS_RIGHTS: '0', US_INCIDENT_NWS: '1',
    US_INCIDENT_LOCAL_RIGHTS: 'www.kgw.com,www.kptv.com,www.kcci.com,dsp.delaware.gov',
    UPSTASH_REDIS_REST_URL: 'https://redis.invalid', UPSTASH_REDIS_REST_TOKEN: 'fixture' };
  t.after(() => { process.env = env; });
  const now = Date.now();
  const iso = offset => new Date(now + offset).toISOString();
  const warning = { id: 'https://api.weather.gov/alerts/urn:oid:2.49.0.1.1', properties: {
    status: 'Actual', severity: 'Severe', event: 'Flood Warning', messageType: 'Update',
    sent: iso(-60000), expires: iso(60000), geocode: { SAME: ['037103'], UGC: ['NCC103'] },
    affectedZones: ['https://api.weather.gov/zones/county/NCC103'],
  } };
  const feed = { type: 'FeatureCollection', updated: iso(-1000), features: [warning] };
  const ct = { ...warning, properties: { ...warning.properties,
    geocode: { SAME: ['009001'], UGC: ['CTC001'] }, affectedZones: ['https://api.weather.gov/zones/county/CTC001'],
  } };
  const [notice] = nwsNotices({ ...feed, features: [ct] }, now);
  assert.equal(nwsLocation(notice.county).label, 'Fairfield County');
  assert.equal(nwsLocation('09015').label, 'Windham County');
  assert.throws(() => nwsNotices({ ...feed, updated: iso(-7200000) }, now));
  for (const change of [{ status: 'Test' }, { messageType: 'Cancel' }, { expires: iso(-1) },
    { geocode: { SAME: ['006027'], UGC: ['CAZ519'] }, affectedZones: ['https://api.weather.gov/zones/forecast/CAZ519'] },
    { geocode: { SAME: ['037103'] } }, { geocode: { SAME: ['037103'], UGC: ['NCC105'] } },
    { affectedZones: ['https://api.weather.gov/zones/forecast/NCZ103'] },
    { affectedZones: [...warning.properties.affectedZones, 'https://api.weather.gov/zones/county/NCC105'] },
    { geocode: { SAME: ['037103','037105'], UGC: ['NCC103'] } }, { geocode: { SAME: ['137103'], UGC: ['NCC103'] } }]) {
    assert.deepEqual(nwsNotices({ ...feed, features: [{ ...warning, properties: { ...warning.properties, ...change } }] }, now), []);
  }
  const rows = [];
  let failWrites = false;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const host = new URL(url).hostname;
    if (host === 'redis.invalid') return Response.json(JSON.parse(init.body).map(cmd => {
      if (cmd[0] === 'EVAL' && cmd.length >= 7) {
        if (failWrites) return { result: 0 };
        for (let i = 5; i < cmd.length; i += 3) rows.push(JSON.parse(cmd[i]));
        return { result: 1 };
      }
      return { result: cmd[0] === 'GET' ? null : [] };
    }));
    if (host === 'api.weather.gov') return Response.json(feed);
    if (host === 'earthquake.usgs.gov') return Response.json({ type: 'FeatureCollection', features: [] });
    if (!LOCAL_BY_SOURCE.has(host.replace(/^www\./, ''))) return new Response('<rss><channel/></rss>');
    const title = host === 'www.kcci.com' ? 'Storm Lake police investigate robbery in Storm Lake, IA'
      : host === 'dsp.delaware.gov' ? 'Police investigate shooting in Dover'
      : 'Police investigate a shooting that left three people injured in Portland';
    return new Response(`<rss><channel><item><title>${title}</title><link>https://${host}/story</link>
      <pubDate>${new Date(now - 60000).toUTCString()}</pubDate></item></channel></rss>`);
  });
  const summary = await seedEuPublicSafetyReports();
  assert.equal(summary.usStates.OR.fetched, 2);
  assert.equal(summary.usStates.OR.located, 2);
  assert.equal(summary.usStates.CA.enabled, 0);
  assert.equal(rows.length, 4);
  failWrites = true;
  const failed = await seedEuPublicSafetyReports();
  assert.equal(failed.sources.find(s => s.sourceId === 'kgw.com').status, 'write-error');
  assert.deepEqual(failed.usStates.OR, summary.usStates.OR);
  failWrites = false;
  const read = async (cmd, key) => {
    if (key.endsWith(':last-run')) return JSON.stringify(summary);
    if (cmd === 'SMEMBERS') return [];
    if (cmd === 'HSCAN') return ['0', key.endsWith(':us:' + iso(-60000).slice(0, 10))
      ? rows.flatMap(r => [r.reportId, JSON.stringify(r)]) : []];
    return null;
  };
  const records = async at => (await produceIncidents(read, at)).store.incidents;
  const first = await produceIncidents(read, now + 1000);
  const initial = first.store.incidents;
  const alerts = items => items.filter(i => i.sources.some(s => s.source === NWS));
  assert.equal(alerts(initial)[0].location.label, 'Jones County');
  assert.equal(alerts(initial)[0].location.coordinates, undefined);
  // Keep the same stored snapshot across expiry, before the next worker build.
  const { executeListIncidents } = await import('../server/worldmonitor/incidents/v1/list-incidents.ts');
  const { executeListIncidentChanges } = await import('../server/worldmonitor/incidents/v1/list-incident-changes.ts');
  const options = {
    nowMs: now + 59999,
    accessScope: { tier: 2, principalScope: 'fixture', commercialRedistributionAllowed: true },
    dataSource: { loadSnapshot: async () => ({
      records: alerts(initial), revokedUrls: new Set(), restrictedIncidentIds: new Set(),
      sourceObservations: new Map(), retentionDays: 7, unavailableIntervals: [], storeUnavailable: false,
    }) },
  };
  const query = { countries: ['US'] };
  const active = await executeListIncidents(query, options);
  assert.equal(active.incidents.length, 1);
  const expired = { ...options, nowMs: now + 60000 };
  assert.equal((await executeListIncidents(query, expired)).incidents.length, 0);
  const delta = await executeListIncidentChanges({ ...query, checkpoint: active.syncCheckpoint }, expired);
  assert.deepEqual(delta.changes.map(c => [c.changeType, c.incidentId]), [['removed', active.incidents[0].id]]);
  summary.sources.find(s => s.sourceId === NWS).observedAt = now + 2000;
  const repeated = await produceIncidents(async (cmd, key) => {
    if (key === STORE_KEY) return JSON.stringify(first.store);
    if (key === RECONCILE_STATE_KEY) return JSON.stringify(first.reconcileState);
    return read(cmd, key);
  }, now + 3000);
  assert.deepEqual(alerts(repeated.store.incidents), alerts(initial));
  assert.equal(initial.find(i => i.location.label === 'Dover').sources[0].authority, 'official');
  const portland = initial.filter(i => i.location.label === 'Portland');
  assert.equal(portland.length, 1);
  assert.equal(portland[0].confidence, 'single_source');
  assert.equal(portland[0].corroboration.independentFamilyCount, 1);
  assert.equal(portland[0].corroboration.totalReportCount, 2);
  assert.ok(!initial.some(i => i.location.label === 'Storm Lake' && i.incidentClass === 'hazard_weather'));
  assert.equal(alerts(await records(now + 61000)).length, 0);
  process.env.US_INCIDENT_LOCAL_RIGHTS = '';
  process.env.US_INCIDENT_NWS = '0';
  assert.equal((await records(now + 2000)).length, 0);
});

test('US local media dedup collapses verbatim reprints as single_source and preserves window, state, and agency boundaries', async t => {
  const deMedia = US_LOCAL_FEEDS.find(f => f.state === 'DE' && !f.agency);
  assert.ok(deMedia, 'expected at least one DE local media feed');
  const env = process.env;
  process.env = {
    ...env,
    US_INCIDENT_PILOT: '1',
    US_INCIDENT_CBS_RIGHTS: '0',
    US_INCIDENT_NWS: '0',
    US_INCIDENT_LOCAL_RIGHTS: `www.kgw.com,www.kptv.com,www.wmtw.com,dsp.delaware.gov,${deMedia.host}`,
  };
  t.after(() => { process.env = env; });

  const baseHour = Math.floor(Date.now() / 3600000) * 3600000;
  const now = baseHour + 600000;
  const makeRow = (id, sourceId, host, title, publishedAt) => ({
    reportId: `${sourceId}:${id}`,
    sourceId,
    category: 'public_safety',
    language: 'en',
    canonicalUrl: `https://${host}/story-${id}`,
    title,
    permittedSnippet: '',
    sourcePublishedAt: publishedAt,
    ingestedAt: publishedAt + 1000,
    revision: 1,
    geographicScope: 'regional',
    rights: { commercialRedistribution: true, snippetAllowed: false, maxSnippetChars: 0, retentionDays: 7 },
    retainedFrom: 'scheduled-ingestion',
  });
  const produceFor = async (rows) => {
    const days = new Set(rows.map(r => `:us:${new Date(r.sourcePublishedAt).toISOString().slice(0, 10)}`));
    const sources = [...new Set(rows.map(r => r.sourceId))].map(sourceId => ({ sourceId, status: 'ok' }));
    const read = async (cmd, key) => {
      if (key.endsWith(':last-run')) return JSON.stringify({ finishedAt: now, sources });
      if (cmd === 'SMEMBERS') return [];
      if (cmd === 'HSCAN') {
        const matched = [...days].some(suffix => key.endsWith(suffix))
          ? rows.filter(r => key.endsWith(`:us:${new Date(r.sourcePublishedAt).toISOString().slice(0, 10)}`))
          : [];
        return ['0', matched.flatMap(r => [r.reportId, JSON.stringify(r)])];
      }
      return null;
    };
    return (await produceIncidents(read, now)).store.incidents;
  };

  // Identical short headlines from two OR outlets within 6h merge as one single_source reprint.
  const shortPair = await produceFor([
    makeRow('s1', 'kgw.com', 'www.kgw.com', 'Police investigate shooting in Portland', baseHour + 1000),
    makeRow('s2', 'kptv.com', 'www.kptv.com', 'Police investigate shooting in Portland', baseHour + 2000),
  ]);
  assert.equal(shortPair.length, 1);
  assert.equal(shortPair[0].confidence, 'single_source');
  assert.equal(shortPair[0].corroboration.independentFamilyCount, 1);
  assert.equal(shortPair[0].sources.length, 2);

  // Identical headlines crossing a UTC hour boundary (2s apart) still collapse as one single_source reprint.
  const longPortland = 'Police investigate a shooting that left three people injured in Portland';
  const crossHour = await produceFor([
    makeRow('h1', 'kgw.com', 'www.kgw.com', longPortland, baseHour - 1000),
    makeRow('h2', 'kptv.com', 'www.kptv.com', longPortland, baseHour + 1000),
  ]);
  assert.equal(crossHour.length, 1);
  assert.equal(crossHour[0].confidence, 'single_source');
  assert.equal(crossHour[0].corroboration.independentFamilyCount, 1);

  // Identical headlines >6h apart stay separate.
  const outsideWindow = await produceFor([
    makeRow('w1', 'kgw.com', 'www.kgw.com', longPortland, baseHour - 7 * 3600000),
    makeRow('w2', 'kptv.com', 'www.kptv.com', longPortland, baseHour + 1000),
  ]);
  assert.equal(outsideWindow.length, 2);

  // Identical headlines from different states (OR vs ME) stay separate.
  const crossState = await produceFor([
    makeRow('st1', 'kgw.com', 'www.kgw.com', longPortland, baseHour + 1000),
    makeRow('st2', 'wmtw.com', 'www.wmtw.com', longPortland, baseHour + 2000),
  ]);
  assert.equal(crossState.length, 2);
  assert.deepEqual(crossState.map(i => i.location.adminCodes.admin1).sort(), ['ME', 'OR']);

  // State agency report keeps official authority and stays separate from local media syndication.
  const longDover = 'State police investigate a shooting that left two people injured in Dover';
  const agencyVsMedia = await produceFor([
    makeRow('a1', 'dsp.delaware.gov', 'dsp.delaware.gov', longDover, baseHour + 1000),
    makeRow('a2', deMedia.sourceId, deMedia.host, longDover, baseHour + 2000),
  ]);
  assert.equal(agencyVsMedia.length, 2);
  assert.equal(agencyVsMedia.find(i => i.sources.some(s => s.source === 'dsp.delaware.gov')).sources[0].authority, 'official');
});

test('US local media corroborates same-city multi-outlet reports without merging distinct events or neighboring cities', async t => {
  const env = process.env;
  process.env = {
    ...env,
    US_INCIDENT_PILOT: '1',
    US_INCIDENT_CBS_RIGHTS: '0',
    US_INCIDENT_NWS: '0',
    US_INCIDENT_LOCAL_RIGHTS: [
      'www.abc15.com', 'www.12news.com', 'www.fox10phoenix.com', 'www.azfamily.com',
      'www.wapt.com', 'www.wlbt.com', 'www.waff.com', 'www.wbrc.com',
      'www.kgw.com', 'www.kptv.com', 'www.wmtw.com', 'dsp.delaware.gov',
      US_LOCAL_FEEDS.find(f => f.state === 'DE' && !f.agency).host,
    ].join(','),
  };
  t.after(() => { process.env = env; });

  const now = Date.UTC(2027, 0, 1, 16, 0, 0);
  const min = 60_000;
  const makeRow = (id, sourceId, host, title, publishedAt) => ({
    reportId: `${sourceId}:${id}`,
    sourceId,
    category: 'public_safety',
    language: 'en',
    canonicalUrl: `https://${host}/story-${id}`,
    title,
    permittedSnippet: '',
    sourcePublishedAt: publishedAt,
    ingestedAt: publishedAt + 1000,
    revision: 1,
    geographicScope: 'regional',
    rights: { commercialRedistribution: true, snippetAllowed: false, maxSnippetChars: 0, retentionDays: 7 },
    retainedFrom: 'scheduled-ingestion',
  });
  const produceFor = async (rows, live = undefined) => {
    const sources = [...new Set(rows.map(r => r.sourceId))].map(sourceId => ({ sourceId, status: 'ok' }));
    const read = async (cmd, key) => {
      if (key.endsWith(':last-run')) return JSON.stringify({ finishedAt: now, sources });
      if (cmd === 'SMEMBERS') return [];
      if (cmd === 'HSCAN') {
        const matched = rows.filter(r => key.endsWith(`:us:${new Date(r.sourcePublishedAt).toISOString().slice(0, 10)}`));
        return ['0', matched.flatMap(r => [r.reportId, JSON.stringify(r)])];
      }
      return null;
    };
    return (await produceIncidents(read, now, undefined, live)).store.incidents;
  };
  const liveUnknown = {
    us: true,
    apiKey: 'fixture',
    now: () => now,
    fetchFn: async () => Response.json({ answers: { incident: { choice: 'unknown' } } }),
  };

  // Live Glendale, AZ 3-outlet shooting collapses into 1 corroborated incident.
  const glendale = await produceFor([
    makeRow('g1', 'fox10phoenix.com', 'www.fox10phoenix.com', 'Glendale shooting: Armed man killed after boy calls 911', now - 90 * min),
    makeRow('g2', 'abc15.com', 'www.abc15.com', 'Man dead, following officer involved shooting in Glendale', now - 50 * min),
    makeRow('g3', '12news.com', 'www.12news.com', '52-year-old man dead after police shooting in Glendale', now - 30 * min),
  ]);
  assert.equal(glendale.length, 1);
  assert.equal(glendale[0].location.label, 'Glendale');
  assert.equal(glendale[0].confidence, 'corroborated');
  assert.equal(glendale[0].corroboration.independentFamilyCount, 3);
  assert.equal(glendale[0].sources.length, 3);

  // Live Mesa, AZ dump-truck crash (admitted via US consensus) corroborates across 2 outlets while a different pedestrian crash in the same city stays separate.
  const mesa = await produceFor([
    makeRow('m0', 'abc15.com', 'www.abc15.com', 'Teen girl dies after being hit by car in Mesa early Wednesday morning', now - 90 * min),
    makeRow('m1', '12news.com', 'www.12news.com', 'Loop 202 sign destroyed after hit by dump truck in Mesa', now - 64 * min),
    makeRow('m2', 'azfamily.com', 'www.azfamily.com', 'Dump truck bed destroys overhead sign, damages overpass on Loop 202 in Mesa', now - 60 * min),
  ], liveUnknown);
  assert.equal(mesa.length, 2);
  const loop202 = mesa.find(i => i.sources.length === 2);
  assert.ok(loop202, 'expected Loop 202 dump truck reports to merge');
  assert.equal(loop202.confidence, 'corroborated');
  assert.equal(loop202.corroboration.independentFamilyCount, 2);

  // Live Amite County, MS fatal crash corroborates across 2 outlets.
  const amite = await produceFor([
    makeRow('am1', 'wapt.com', 'www.wapt.com', 'MHP investigating fatal crash in Amite County', now - 90 * min),
    makeRow('am2', 'wlbt.com', 'www.wlbt.com', 'One dead after single-vehicle crash in Amite County', now - 45 * min),
  ], liveUnknown);
  assert.equal(amite.length, 1);
  assert.equal(amite[0].confidence, 'corroborated');

  // Live Forestdale, AL 8-word verbatim reprint merges as single_source (not corroborated).
  const forestdale = await produceFor([
    makeRow('f1', 'waff.com', 'www.waff.com', 'Man killed during reported home invasion in Forestdale', now - 30 * min),
    makeRow('f2', 'wbrc.com', 'www.wbrc.com', 'Man killed during reported home invasion in Forestdale', now - 30 * min),
  ], liveUnknown);
  assert.equal(forestdale.length, 1);
  assert.equal(forestdale[0].confidence, 'single_source');
  assert.equal(forestdale[0].corroboration.independentFamilyCount, 1);

  // Neighboring cities (<25 km apart: Glendale vs Phoenix) must NOT merge.
  const neighbors = await produceFor([
    makeRow('n1', 'abc15.com', 'www.abc15.com', 'Man dead, following officer involved shooting in Glendale', now - 40 * min),
    makeRow('n2', '12news.com', 'www.12news.com', 'Man dead after police shooting in Phoenix', now - 30 * min),
  ]);
  assert.equal(neighbors.length, 2);
  assert.deepEqual(neighbors.map(i => i.location.label).sort(), ['Glendale', 'Phoenix']);

  // Distinct event types in the same city (crash vs fire; shooting vs stabbing) must NOT merge.
  const crashVsFire = await produceFor([
    makeRow('cf1', '12news.com', 'www.12news.com', 'Driver seriously injured after hit by steel beams on I-10 in Phoenix', now - 90 * min),
    makeRow('cf2', 'abc15.com', 'www.abc15.com', 'Man found dead following early-morning house fire in Phoenix Thursday', now - 30 * min),
  ], liveUnknown);
  assert.equal(crashVsFire.length, 2);

  const shootingVsStabbing = await produceFor([
    makeRow('ss1', 'abc15.com', 'www.abc15.com', 'Man dead after shooting in Glendale', now - 60 * min),
    makeRow('ss2', '12news.com', 'www.12news.com', 'Man hospitalized after stabbing in Glendale', now - 30 * min),
  ]);
  assert.equal(shootingVsStabbing.length, 2);

  // Gunfire phrase "opens fire" must classify as shooting, not merge with a house fire.
  const opensFireVsFire = await produceFor([
    makeRow('of1', 'abc15.com', 'www.abc15.com', 'Man shot after suspect opens fire on officers in Glendale', now - 60 * min),
    makeRow('of2', '12news.com', 'www.12news.com', 'Man found dead following early-morning house fire in Glendale', now - 30 * min),
  ], liveUnknown);
  assert.equal(opensFireVsFire.length, 2);

  // Fire responder phrases ("Fire crews") must not add a fire subject and merge shooting with stabbing.
  const fireCrews = await produceFor([
    makeRow('fc1', 'kgw.com', 'www.kgw.com', 'Fire crews respond after shooting in Portland', now - 60 * min),
    makeRow('fc2', 'kptv.com', 'www.kptv.com', 'Fire crews respond after stabbing in Portland', now - 30 * min),
  ]);
  assert.equal(fireCrews.length, 2);

  // Conflicting named sites within one city must not merge (including shared venue type
  // nouns like "Central Mall" vs "Desert Mall" or through an intervening generic report).
  const conflictingSites = await produceFor([
    makeRow('cs1', 'abc15.com', 'www.abc15.com', 'Shooting at Central Mall in Phoenix', now - 60 * min),
    makeRow('cs2', '12news.com', 'www.12news.com', 'Shooting at Riverside Park in Phoenix', now - 30 * min),
  ]);
  assert.equal(conflictingSites.length, 2);

  const sharedVenueType = await produceFor([
    makeRow('svt1', 'abc15.com', 'www.abc15.com', 'Shooting at Central Mall in Phoenix', now - 60 * min),
    makeRow('svt2', '12news.com', 'www.12news.com', 'Shooting at Desert Mall in Phoenix', now - 30 * min),
  ]);
  assert.equal(sharedVenueType.length, 2);

  // Venue names starting with a sublocation word ("Courtyard") and venues following a leading
  // time phrase ("at night at Central Mall") must still participate in site-conflict checks.
  const courtyardVsMall = await produceFor([
    makeRow('cm1', 'abc15.com', 'www.abc15.com', 'Man dead after shooting at Courtyard by Marriott in Phoenix', now - 60 * min),
    makeRow('cm2', '12news.com', 'www.12news.com', 'Man killed after shooting at Central Mall in Phoenix', now - 30 * min),
  ]);
  assert.equal(courtyardVsMall.length, 2);

  const timeBeforeVenue = await produceFor([
    makeRow('tv1', 'abc15.com', 'www.abc15.com', 'Man dead after shooting at night at Central Mall in Phoenix', now - 60 * min),
    makeRow('tv2', '12news.com', 'www.12news.com', 'Man killed after shooting on Monday at Riverside Park in Phoenix', now - 30 * min),
  ]);
  assert.equal(timeBeforeVenue.length, 2);

  // A shared street ("on Main Street") must not override conflicting venue names ("Central Mall" vs "Desert Mall").
  const sharedStreetConflictingVenues = await produceFor([
    makeRow('ssv1', 'abc15.com', 'www.abc15.com', 'Man dead after shooting at Central Mall on Main Street in Phoenix', now - 60 * min),
    makeRow('ssv2', '12news.com', 'www.12news.com', 'Man killed after shooting at Desert Mall on Main Street in Phoenix', now - 30 * min),
  ]);
  assert.equal(sharedStreetConflictingVenues.length, 2);

  // A generic sublocation ("at a parking lot") does not create a conflicting named site against a venue.
  const venueAndGenericParkingLot = await produceFor([
    makeRow('vg1', 'abc15.com', 'www.abc15.com', 'Man dead after shooting at Central Mall in Phoenix', now - 60 * min),
    makeRow('vg2', '12news.com', 'www.12news.com', 'Man killed after shooting at a parking lot in Phoenix', now - 30 * min),
  ]);
  assert.equal(venueAndGenericParkingLot.length, 1);
  assert.equal(venueAndGenericParkingLot[0].confidence, 'corroborated');

  // Venue names starting with a road word ("Lane Bryant") remain venues, and distinct road types
  // ("Central Parkway" vs "Central Avenue") remain distinct corridors.
  const laneBryantVsMall = await produceFor([
    makeRow('lb1', 'abc15.com', 'www.abc15.com', 'Man dead after shooting at Lane Bryant in Phoenix', now - 60 * min),
    makeRow('lb2', '12news.com', 'www.12news.com', 'Man killed after shooting at Central Mall in Phoenix', now - 30 * min),
  ]);
  assert.equal(laneBryantVsMall.length, 2);

  const distinctRoadTypes = await produceFor([
    makeRow('drt1', 'abc15.com', 'www.abc15.com', 'Shooting on Central Parkway in Phoenix', now - 60 * min),
    makeRow('drt2', '12news.com', 'www.12news.com', 'Shooting on Central Avenue in Phoenix', now - 30 * min),
  ]);
  assert.equal(distinctRoadTypes.length, 2);

  // Generic highway alias ("Highway 101" vs "US 101") corroborates, while distinct route systems ("US 27" vs "SR 27") stay separate.
  const highwayAlias = await produceFor([
    makeRow('ha1', 'kgw.com', 'www.kgw.com', 'Fatal crash on Highway 101 in Newport', now - 60 * min),
    makeRow('ha2', 'kptv.com', 'www.kptv.com', 'One dead after crash on US 101 in Newport', now - 30 * min),
  ], liveUnknown);
  assert.equal(highwayAlias.length, 1);
  assert.equal(highwayAlias[0].confidence, 'corroborated');

  const distinctRouteSystems = await produceFor([
    makeRow('drs1', 'abc15.com', 'www.abc15.com', 'Fatal crash on US 27 in Phoenix', now - 90 * min),
    makeRow('drs2', 'fox10phoenix.com', 'www.fox10phoenix.com', 'Fatal crash on Highway 27 in Phoenix', now - 60 * min),
    makeRow('drs3', '12news.com', 'www.12news.com', 'One dead after crash on SR 27 in Phoenix', now - 30 * min),
  ], liveUnknown);
  assert.equal(distinctRouteSystems.length, 2);

  // Update phrases ("new shooting details") corroborate without splitting, while numbered updates ("Second fatal shooting details") keep marker 2.
  const newDetails = await produceFor([
    makeRow('nd1', 'abc15.com', 'www.abc15.com', 'Police release details after fatal shooting in Phoenix', now - 60 * min),
    makeRow('nd2', '12news.com', 'www.12news.com', 'Police release new shooting details after deadly incident in Phoenix', now - 30 * min),
  ]);
  assert.equal(newDetails.length, 1);
  assert.equal(newDetails[0].confidence, 'corroborated');

  const secondShootingDetails = await produceFor([
    makeRow('ssd1', 'abc15.com', 'www.abc15.com', 'Second fatal shooting reported in Phoenix', now - 60 * min),
    makeRow('ssd2', '12news.com', 'www.12news.com', 'Second fatal shooting details released in Phoenix', now - 30 * min),
  ]);
  assert.equal(secondShootingDetails.length, 1);
  assert.equal(secondShootingDetails[0].confidence, 'corroborated');

  const interveningGeneric = await produceFor([
    makeRow('ig1', 'abc15.com', 'www.abc15.com', 'Man dead after shooting at Central Mall in Phoenix', now - 90 * min),
    makeRow('ig2', '12news.com', 'www.12news.com', 'Man killed after shooting in Phoenix', now - 60 * min),
    makeRow('ig3', 'fox10phoenix.com', 'www.fox10phoenix.com', 'Man dies after shooting at Riverside Park in Phoenix', now - 30 * min),
  ]);
  assert.equal(interveningGeneric.length, 2);

  // Explicit new-event wording ("Second fatal shooting") must not merge into an earlier fatal shooting,
  // while a numbered victim ("Second shooting victim") and sublocations ("parking lot") at the same venue corroborate.
  const explicitSecond = await produceFor([
    makeRow('es1', 'abc15.com', 'www.abc15.com', 'Man dead after shooting in Phoenix', now - 60 * min),
    makeRow('es2', '12news.com', 'www.12news.com', 'Second fatal shooting reported in Phoenix', now - 30 * min),
  ]);
  assert.equal(explicitSecond.length, 2);

  const numberedVictimAndSublocation = await produceFor([
    makeRow('nv1', 'abc15.com', 'www.abc15.com', 'Man dead after shooting at Central Mall in Phoenix', now - 90 * min),
    makeRow('nv2', '12news.com', 'www.12news.com', 'Second shooting victim dies at Central Mall in Phoenix', now - 60 * min),
    makeRow('nv3', 'fox10phoenix.com', 'www.fox10phoenix.com', 'Man killed after shooting at Central Mall parking lot in Phoenix', now - 30 * min),
  ]);
  assert.equal(numberedVictimAndSublocation.length, 1);
  assert.equal(numberedVictimAndSublocation[0].sources.length, 3);
  assert.equal(numberedVictimAndSublocation[0].confidence, 'corroborated');

  const sameSite = await produceFor([
    makeRow('sm1', 'abc15.com', 'www.abc15.com', 'Shooting at Central Mall leaves 2 injured in Phoenix', now - 60 * min),
    makeRow('sm2', '12news.com', 'www.12news.com', 'Two hospitalized after Central Mall shooting in Phoenix', now - 30 * min),
  ]);
  assert.equal(sameSite.length, 1);
  assert.equal(sameSite[0].sources.length, 2);
  assert.equal(sameSite[0].confidence, 'corroborated');

  // Distinct non-fatal shootings with no shared event detail must not merge on shooting alone.
  const bareShootings = await produceFor([
    makeRow('bs1', 'abc15.com', 'www.abc15.com', 'Man injured after shooting in Phoenix', now - 60 * min),
    makeRow('bs2', '12news.com', 'www.12news.com', 'Woman hospitalized after shooting in Phoenix', now - 30 * min),
  ]);
  assert.equal(bareShootings.length, 2);

  // County reports (precision: region) enforce state boundaries, 6h window, event evidence, same-station, and agency isolation.
  const crossStateCounty = await produceFor([
    makeRow('csc1', 'kgw.com', 'www.kgw.com', 'Police investigate shooting in Washington County', now - 60 * min),
    makeRow('csc2', 'wmtw.com', 'www.wmtw.com', 'Police investigate shooting in Washington County', now - 30 * min),
  ]);
  assert.equal(crossStateCounty.length, 2);
  assert.deepEqual(crossStateCounty.map(i => i.location.adminCodes.admin1).sort(), ['ME', 'OR']);

  const countyWindow = await produceFor([
    makeRow('cw1', 'kgw.com', 'www.kgw.com', 'Police investigate shooting in Washington County', now - 8 * 60 * min),
    makeRow('cw2', 'kptv.com', 'www.kptv.com', 'Police investigate shooting in Washington County', now - 30 * min),
  ]);
  assert.equal(countyWindow.length, 2);

  const countyDistinctEvents = await produceFor([
    makeRow('cde1', 'wapt.com', 'www.wapt.com', 'Police investigate shooting in Amite County', now - 60 * min),
    makeRow('cde2', 'wlbt.com', 'www.wlbt.com', 'Police investigate stabbing in Amite County', now - 30 * min),
  ]);
  assert.equal(countyDistinctEvents.length, 2);

  const countySameStation = await produceFor([
    makeRow('css1', 'wapt.com', 'www.wapt.com', 'Man dead after shooting in Amite County', now - 60 * min),
    makeRow('css2', 'wapt.com', 'www.wapt.com', 'Man killed after shooting in Amite County', now - 30 * min),
  ]);
  assert.equal(countySameStation.length, 2);

  const deMedia = US_LOCAL_FEEDS.find(f => f.state === 'DE' && !f.agency);
  const countyAgencyFirst = await produceFor([
    makeRow('caf1', 'dsp.delaware.gov', 'dsp.delaware.gov', 'State police investigate fatal shooting in Kent County', now - 60 * min),
    makeRow('caf2', deMedia.sourceId, deMedia.host, 'Police investigate fatal shooting in Kent County', now - 30 * min),
  ]);
  assert.equal(countyAgencyFirst.length, 2);

  // Same publisher publishing two different articles in the same city must NOT merge.
  const sameOutlet = await produceFor([
    makeRow('so1', 'abc15.com', 'www.abc15.com', 'Man dead after shooting in Glendale', now - 60 * min),
    makeRow('so2', 'abc15.com', 'www.abc15.com', 'Man killed after shooting in Glendale', now - 30 * min),
  ]);
  assert.equal(sameOutlet.length, 2);

  const outlets = ['abc15.com', '12news.com', 'fox10phoenix.com'];
  const headlines = (...titles) => titles.map((title, i) =>
    makeRow(`h${i}`, outlets[i], `www.${outlets[i]}`, title, now - (titles.length - i) * 30 * min));
  const shape = incidents => incidents.map(i => `${i.sources.length}:${i.confidence}`).sort();
  const permutations = list => list.length < 2 ? [list]
    : list.flatMap((item, i) => permutations(list.toSpliced(i, 1)).map(rest => [item, ...rest]));

  // Every pair describes two events. Check both intake orders.
  for (const pair of [
    // Contradictory victims
    ['Man killed after shooting in Phoenix', 'Woman killed after shooting in Phoenix'],
    ['Man killed after shooting in Phoenix', 'Teen girl dead after shooting in Phoenix'],
    ['19-year-old killed after shooting in Phoenix', '45-year-old dead after shooting in Phoenix'],
    ['19-year-old man killed after shooting, 30-year-old man arrested in Phoenix', '45-year-old man killed after shooting in Phoenix'],
    ['Motorcyclist killed after crash in Phoenix', 'Pedestrian killed after crash in Phoenix'],
    ['One dead after house fire in Phoenix', 'One killed after warehouse fire in Phoenix'],
    ['Man survives non-fatal shooting in Phoenix', 'Man killed after fatal shooting in Phoenix'],
    ['No fatalities after shooting in Phoenix', 'Man killed after shooting in Phoenix'],
    ['No one killed after shooting in Phoenix', 'Man dead after shooting in Phoenix'],
    ['Nobody was killed after shooting in Phoenix', 'Man dead after shooting in Phoenix'],
    // Stock headline words are not evidence
    ['Shooting leaves man injured in Phoenix', 'Shooting leaves two wounded in Phoenix'],
    ['19-year-old hurt after shooting in Phoenix', 'Shooting leaves 19-year-old injured in Phoenix'],
    ['Police investigate shooting that injured man in Phoenix', 'Police investigate overnight shooting in Phoenix'],
    ['Firefighters battle house fire in Phoenix', 'House fire displaces family in Phoenix'],
    ['Shooting at gas station in Phoenix', 'Man injured after shooting at gas station in Phoenix'],
    // Different types can share a detail
    ['Teacher Ramirez dead after shooting in Phoenix', 'Teacher Ramirez dead after stabbing in Phoenix'],
    // Conflicting sites
    ['Man dead after Central Mall shooting in Phoenix', 'Man killed after Desert Mall shooting in Phoenix'],
    ['Man dead after Central Mall shooting in Phoenix', 'Man killed after shooting at Riverside Park in Phoenix'],
    ['Shooting on Main Street at First Avenue in Phoenix', 'Shooting on Main Street at Second Avenue in Phoenix'],
    ['Shooting on North Central Avenue in Phoenix', 'Shooting on South Central Avenue in Phoenix'],
    ['Shooting on N. Central Avenue in Phoenix', 'Shooting on S. Central Avenue in Phoenix'],
    // Explicit new event
    ['Another fatal shooting reported in Phoenix', 'Another fatal shooting in Phoenix'],
  ]) {
    for (const order of permutations(pair)) {
      assert.deepEqual(shape(await produceFor(headlines(...order), liveUnknown)),
        ['1:single_source', '1:single_source'], order.join(' | '));
    }
  }

  // The same event described with and without an optional qualifier.
  for (const pair of [
    ['Shooting on North Central Avenue in Phoenix', 'Man injured after shooting on Central Avenue in Phoenix'],
    ['Shooting on N Central Avenue in Phoenix', 'Man injured after shooting on North Central Avenue in Phoenix'],
    ['Man killed after shooting in Phoenix', 'Man, woman arrested after fatal shooting in Phoenix'],
    ['Woman killed after shooting in Phoenix', 'Man arrested after fatal shooting in Phoenix'],
    ['19-year-old man killed after shooting in Phoenix', '30-year-old man arrested after fatal shooting in Phoenix'],
    ['19-year-old killed after shooting in Phoenix', '30-year-old charged after fatal shooting in Phoenix'],
    ['Woman killed after shooting in Phoenix', 'Man, 30, arrested after fatal shooting in Phoenix'],
    ['Man injured following officer involved shooting in Phoenix', 'One wounded after police shooting in Phoenix'],
  ]) {
    for (const order of permutations(pair)) {
      assert.deepEqual(shape(await produceFor(headlines(...order), liveUnknown)), ['2:corroborated'], order.join(' | '));
    }
  }

  // Copies that differ only in punctuation, attribution or day are one source.
  for (const pair of [
    ['Shooting in Phoenix', 'Shooting in Phoenix!'],
    ['Man killed after shooting in Phoenix, police say', 'Man killed after shooting in Phoenix'],
    ['Man killed after shooting in Phoenix on Friday', 'Man killed after shooting in Phoenix'],
    ['Man killed after shooting in Phoenix, police say Friday', 'Man killed after shooting in Phoenix'],
    ['Man killed after shooting in Phoenix Friday morning, police say', 'Man killed after shooting in Phoenix.'],
  ]) {
    for (const order of permutations(pair)) {
      assert.deepEqual(shape(await produceFor(headlines(...order))), ['2:single_source'], order.join(' | '));
    }
  }

  // A report naming two events cannot chain them together, in any intake order.
  for (const order of permutations([
    'Man dead after shooting in Phoenix',
    'Man killed after shooting, crash in Phoenix',
    'Motorcyclist killed after crash in Phoenix',
  ])) {
    const chained = await produceFor(headlines(...order), liveUnknown);
    assert.ok(chained.every(i => i.sources.length < 3), order.join(' | '));
  }

  // A generic report that fits two incidents joins neither. A named site settles it.
  const twoSites = ['Man killed after shooting at Central Mall in Phoenix', 'Man killed after shooting at Riverside Park in Phoenix'];
  assert.deepEqual(shape(await produceFor(headlines(...twoSites, 'Police investigate fatal shooting in Phoenix'))),
    ['1:single_source', '1:single_source', '1:single_source']);
  const settled = await produceFor(headlines(...twoSites, 'One dead after Riverside Park shooting in Phoenix'));
  assert.deepEqual(shape(settled), ['1:single_source', '2:corroborated']);
  assert.ok(settled.find(i => i.sources.length === 2).sources.some(s => /Riverside Park in/.test(s.originalTitle)));

  // A local report never joins an official record, including an exact-point earthquake at the same city.
  for (const order of [[60, 30], [30, 60]]) {
    const quake = {
      ...makeRow('us1', 'USGS Earthquakes', 'earthquake.usgs.gov', 'M 4.1 earthquake - Phoenix, Arizona', now - order[0] * min),
      canonicalUrl: 'https://earthquake.usgs.gov/earthquakes/eventpage/us1',
      correctionId: '1',
      eventLocation: { latitude: 33.4484, longitude: -112.074, label: 'Phoenix, Arizona', countryCode: 'US' },
    };
    const flood = makeRow('fl1', '12news.com', 'www.12news.com', 'Flooding forces evacuations in Phoenix', now - order[1] * min);
    assert.deepEqual(shape(await produceFor([quake, flood])), ['1:confirmed', '1:single_source']);
  }

  // CBS and state agency records stay separate from matching local stories in both orders.
  process.env.US_INCIDENT_CBS_RIGHTS = '1';
  const chicago = US_LOCAL_FEEDS.find(f => f.state === 'IL' && !f.agency);
  process.env.US_INCIDENT_LOCAL_RIGHTS += `,${chicago.host}`;
  for (const order of [[60, 30], [30, 60]]) {
    const cbs = makeRow('cbs1', CBS, 'www.cbsnews.com', 'Man dead following officer involved shooting in Chicago', now - order[0] * min);
    const local = makeRow('il1', chicago.sourceId, chicago.host, 'Man killed after police shooting in Chicago', now - order[1] * min);
    assert.deepEqual(shape(await produceFor([cbs, local])), ['1:single_source', '1:single_source']);
    const agency = makeRow('ag1', 'dsp.delaware.gov', 'dsp.delaware.gov', 'State police investigate fatal shooting in Kent County', now - order[0] * min);
    const county = makeRow('ag2', deMedia.sourceId, deMedia.host, 'Police investigate fatal shooting in Kent County', now - order[1] * min);
    assert.deepEqual(shape(await produceFor([agency, county])), ['1:confirmed', '1:single_source']);
  }
});

test('NWS parser enforces pagination, freshness, ends/expires, severity, and revocation guards', async t => {
  const now = Date.now();
  const iso = offset => new Date(now + offset).toISOString();
  const baseWarning = {
    id: 'https://api.weather.gov/alerts/urn:oid:2.49.0.1.42',
    properties: {
      status: 'Actual', severity: 'Severe', event: 'Flood Warning', messageType: 'Alert',
      sent: iso(-60000), expires: iso(120000), geocode: { SAME: ['037103'], UGC: ['NCC103'] },
      affectedZones: ['https://api.weather.gov/zones/county/NCC103'],
    },
  };
  const baseFeed = { type: 'FeatureCollection', updated: iso(-1000), features: [baseWarning] };

  assert.throws(() => nwsNotices({ ...baseFeed, pagination: { next: 'https://api.weather.gov/alerts?cursor=2' } }, now));
  assert.throws(() => nwsNotices({ ...baseFeed, updated: iso(120000) }, now));

  const earlierEnds = nwsNotices({
    ...baseFeed,
    features: [{ ...baseWarning, properties: { ...baseWarning.properties, ends: iso(30000) } }],
  }, now);
  assert.equal(earlierEnds.length, 1);
  assert.equal(earlierEnds[0].expires, Date.parse(iso(30000)));

  const extreme = nwsNotices({
    ...baseFeed,
    features: [{ ...baseWarning, properties: { ...baseWarning.properties, severity: 'Extreme' } }],
  }, now);
  assert.equal(extreme.length, 1);
  assert.equal(extreme[0].event, 'Flood Warning');

  for (const override of [
    { properties: { ...baseWarning.properties, ends: iso(-1000) } },
    { properties: { ...baseWarning.properties, ends: 'not-a-date' } },
    { properties: { ...baseWarning.properties, severity: 'Moderate' } },
    { properties: { ...baseWarning.properties, event: 'Flood Watch' } },
    { properties: { ...baseWarning.properties, sent: iso(120000) } },
    { id: 'https://evil.example/alerts/1' },
    { id: 'http://api.weather.gov/alerts/1' },
  ]) {
    assert.deepEqual(nwsNotices({ ...baseFeed, features: [{ ...baseWarning, ...override }] }, now), []);
  }

  // Seeder reports NWS_UNAVAILABLE on HTTP 503 and strips revoked alert URLs in both seeder and producer.
  const env = process.env;
  process.env = {
    ...env,
    US_INCIDENT_PILOT: '1', US_INCIDENT_CBS_RIGHTS: '0', US_INCIDENT_NWS: '1', US_INCIDENT_LOCAL_RIGHTS: '',
    UPSTASH_REDIS_REST_URL: 'https://redis.invalid', UPSTASH_REDIS_REST_TOKEN: 'fixture',
  };
  t.after(() => { process.env = env; });

  let nwsStatus = 503;
  let revoked = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const host = new URL(url).hostname;
    if (host === 'redis.invalid') return Response.json(JSON.parse(init.body).map(cmd => ({
      result: cmd[0] === 'SMEMBERS' ? revoked : cmd[0] === 'GET' ? null : cmd[0] === 'EVAL' ? 1 : [],
    })));
    if (host === 'api.weather.gov') {
      return nwsStatus === 200 ? Response.json(baseFeed) : new Response('unavailable', { status: nwsStatus });
    }
    if (host === 'earthquake.usgs.gov') return Response.json({ type: 'FeatureCollection', features: [] });
    return new Response('<rss><channel/></rss>');
  });

  const unavailable = await seedEuPublicSafetyReports();
  const nwsErr = unavailable.sources.find(s => s.sourceId === NWS);
  assert.equal(nwsErr.status, 'fetch-error');
  assert.equal(nwsErr.errorCode, 'NWS_UNAVAILABLE');

  nwsStatus = 200;
  revoked = [baseWarning.id];
  const revokedSeed = await seedEuPublicSafetyReports();
  assert.deepEqual(revokedSeed.sources.find(s => s.sourceId === NWS).notices, []);

  // Producer also filters revoked NWS URLs even if present in last-run snapshot.
  const unrevokedSummary = {
    finishedAt: now,
    sources: [{ sourceId: NWS, status: 'ok', observedAt: now, notices: nwsNotices(baseFeed, now) }],
  };
  const read = async (cmd, key) => {
    if (key.endsWith(':last-run')) return JSON.stringify(unrevokedSummary);
    if (cmd === 'SMEMBERS') return [baseWarning.id];
    if (cmd === 'HSCAN') return ['0', []];
    return null;
  };
  const produced = await produceIncidents(read, now + 1000);
  assert.equal(produced.store.incidents.filter(i => i.sources.some(s => s.source === NWS)).length, 0);
});

test('fetchFeedXml enforces exactHost, port, credentials, private IP, and DNS SSRF blocks', async t => {
  // Literal private/metadata IP is rejected before fetch.
  const metaIp = await fetchFeedXml('https://169.254.169.254/latest/meta-data/', AbortSignal.timeout(5000), null, 'WorldMonitor/1.0');
  assert.deepEqual(metaIp, { ok: false, errorCode: 'DISALLOWED_REDIRECT' });

  // DNS resolving to loopback/private IP is blocked by guarded undici dispatcher before connecting.
  const dnsRebind = await fetchFeedXml(
    'https://www.kgw.com/feeds/rss',
    AbortSignal.timeout(5000),
    ['www.kgw.com'],
    'WorldMonitor/1.0',
    { exactHost: true, resolveHostnameRecords: async () => [{ address: '127.0.0.1', family: 4 }] },
  );
  assert.deepEqual(dnsRebind, { ok: false, errorCode: 'DISALLOWED_REDIRECT' });

  // Redirect to subdomain, non-default port, or URL with credentials is blocked.
  for (const location of [
    'https://sub.kgw.com/feeds/rss',
    'https://www.kgw.com:8443/feeds/rss',
    'https://user:pass@www.kgw.com/feeds/rss',
  ]) {
    const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 302, headers: { location } }));
    const res = await fetchFeedXml('https://www.kgw.com/feeds/rss', AbortSignal.timeout(5000), ['www.kgw.com'], 'WorldMonitor/1.0', { exactHost: true });
    fetchMock.mock.restore();
    assert.deepEqual(res, { ok: false, errorCode: 'DISALLOWED_REDIRECT' }, location);
  }
});

test('seeder isolates checkpoint failures, batches checkpoints, enforces fetch deadline, and excludes malformed feeds from usStates.fetched', async t => {
  const env = process.env;
  process.env = {
    ...env,
    US_INCIDENT_PILOT: '1', US_INCIDENT_CBS_RIGHTS: '0', US_INCIDENT_NWS: '1',
    US_INCIDENT_LOCAL_RIGHTS: 'www.kgw.com,www.kptv.com',
    UPSTASH_REDIS_REST_URL: 'https://redis.invalid', UPSTASH_REDIS_REST_TOKEN: 'fixture',
  };
  t.after(() => { process.env = env; });

  const now = Date.now();
  const rssFor = (host, title) => `<rss><channel><item><title>${title}</title><link>https://${host}/story</link><pubDate>${new Date(now - 60000).toUTCString()}</pubDate></item></channel></rss>`;

  let failCheckpointSource = NWS;
  let checkpointErrorInjected = 0;
  let kptvBody = '<html><body>Cloudflare challenge</body></html>';
  const setBatchSizes = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const host = new URL(url).hostname;
    if (host === 'redis.invalid') {
      const cmds = JSON.parse(init.body);
      if (cmds.every(c => c[0] === 'SET')) setBatchSizes.push(cmds.length);
      return Response.json(cmds.map(cmd => {
        if (cmd[0] === 'SET' && failCheckpointSource && cmd[1] === checkpointKey(failCheckpointSource)) {
          checkpointErrorInjected++;
          return { error: 'ERR checkpoint write denied' };
        }
        if (cmd[0] === 'EVAL') return { result: 1 };
        return { result: cmd[0] === 'GET' ? null : cmd[0] === 'SET' ? 'OK' : [] };
      }));
    }
    if (host === 'api.weather.gov') return new Response('unavailable', { status: 503 });
    if (host === 'earthquake.usgs.gov') return Response.json({ type: 'FeatureCollection', features: [] });
    if (host === 'www.kgw.com') return new Response(rssFor(host, 'House fire in Portland'));
    if (host === 'www.kptv.com') return new Response(kptvBody);
    return new Response('<rss><channel/></rss>');
  });

  // Case A: checkpoint failure on NWS fetch-error does not abort run; checkpoints are batched; malformed kptv.com excluded from OR.fetched.
  const runA = await seedEuPublicSafetyReports();
  assert.ok(checkpointErrorInjected >= 2, 'expected both batched and single-key fallback checkpoint error on NWS');
  assert.ok(setBatchSizes.some(n => n > 1), `expected batched checkpoint SETs, got ${JSON.stringify(setBatchSizes)}`);
  assert.equal(runA.sources.find(s => s.sourceId === 'kgw.com').status, 'ok');
  assert.equal(runA.sources.find(s => s.sourceId === 'kptv.com').status, 'malformed-feed');
  assert.equal(runA.sources.find(s => s.sourceId === NWS).status, 'fetch-error');
  assert.equal(runA.usStates.OR.fetched, 1);

  // Case B: checkpoint failure on an ok source degrades only that source to write-error and adjusts storedCount.
  checkpointErrorInjected = 0;
  failCheckpointSource = 'kgw.com';
  kptvBody = rssFor('www.kptv.com', 'House fire in Salem');
  const runB = await seedEuPublicSafetyReports();
  assert.ok(checkpointErrorInjected >= 2, 'expected checkpoint error injection for kgw.com');
  assert.equal(runB.sources.find(s => s.sourceId === 'kgw.com').status, 'write-error');
  assert.equal(runB.sources.find(s => s.sourceId === 'kptv.com').status, 'ok');
  assert.equal(runB.storedCount, 1);
  assert.equal(runB.usStates.OR.fetched, 2);

  // Case C: shared fetch phase deadline derived from BUNDLE_SECTION_TIMEOUT_MS aborts hung feeds.
  process.env.BUNDLE_SECTION_TIMEOUT_MS = '80';
  failCheckpointSource = null;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const host = new URL(url).hostname;
    if (host === 'redis.invalid') {
      const cmds = JSON.parse(init.body);
      return Response.json(cmds.map(cmd => ({ result: cmd[0] === 'GET' ? null : cmd[0] === 'SET' ? 'OK' : cmd[0] === 'EVAL' ? 1 : [] })));
    }
    if (host === 'www.kgw.com') {
      return new Promise((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      });
    }
    if (host === 'www.kptv.com') return new Response(rssFor(host, 'House fire in Salem'));
    if (host === 'earthquake.usgs.gov') return Response.json({ type: 'FeatureCollection', features: [] });
    if (host === 'api.weather.gov') return new Response('unavailable', { status: 503 });
    return new Response('<rss><channel/></rss>');
  });
  const started = Date.now();
  const runC = await seedEuPublicSafetyReports();
  assert.ok(Date.now() - started < 2000, 'fetch deadline should bound hung feed');
  const kgwTimeout = runC.sources.find(s => s.sourceId === 'kgw.com');
  assert.equal(kgwTimeout.status, 'fetch-error');
  assert.equal(kgwTimeout.errorCode, 'TIMEOUT');
});

test('compressed gz64 incident store and reconcile state round-trip through producer and Edge store reader', async t => {
  const env = process.env;
  process.env = {
    ...env,
    US_INCIDENT_PILOT: '1', US_INCIDENT_CBS_RIGHTS: '0', US_INCIDENT_NWS: '0',
    US_INCIDENT_LOCAL_RIGHTS: 'www.kgw.com',
    UPSTASH_REDIS_REST_URL: 'https://redis.invalid', UPSTASH_REDIS_REST_TOKEN: 'fixture',
    LOCAL_API_MODE: '',
  };
  const { RedisIncidentDataSource, resetIncidentSnapshotMemoForTests } = await import('../server/worldmonitor/incidents/v1/store.ts');
  t.after(() => {
    process.env = env;
    resetIncidentSnapshotMemoForTests();
  });

  const now = Date.now();
  const day = new Date(now - 60000).toISOString().slice(0, 10);
  const row = {
    reportId: 'kgw.com:gz1',
    sourceId: 'kgw.com',
    category: 'public_safety',
    language: 'en',
    canonicalUrl: 'https://www.kgw.com/story-gz',
    title: 'Police investigate shooting in Portland',
    permittedSnippet: '',
    sourcePublishedAt: now - 60000,
    ingestedAt: now - 59000,
    revision: 1,
    geographicScope: 'regional',
    rights: { commercialRedistribution: true, snippetAllowed: false, maxSnippetChars: 0, retentionDays: 7 },
    retainedFrom: 'scheduled-ingestion',
  };
  const baseRead = async (cmd, key) => {
    if (key.endsWith(':last-run')) return JSON.stringify({ finishedAt: now, sources: [{ sourceId: 'kgw.com', status: 'ok' }] });
    if (cmd === 'SMEMBERS') return [];
    if (cmd === 'HSCAN') return ['0', key.endsWith(`:us:${day}`) ? [row.reportId, JSON.stringify(row)] : []];
    return null;
  };

  const first = await produceIncidents(baseRead, now);
  assert.equal(first.store.incidents.length, 1);
  const compressedEnvelope = encodeGzipPayload(JSON.stringify({ _seed: { fetchedAt: now }, data: first.store }));
  assert.ok(compressedEnvelope.startsWith(GZIP_PAYLOAD_PREFIX));

  let storedPayload;
  let storedReconcile;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (Array.isArray(body) && body[0] === 'EVAL') {
      storedPayload = body[8];
      storedReconcile = body[9];
      return Response.json({ result: [1, ''] });
    }
    if (Array.isArray(body) && Array.isArray(body[0])) {
      return Response.json(body.map(cmd => {
        if (cmd[0] === 'GET' && cmd[1] === STORE_KEY) return { result: storedPayload };
        if (cmd[0] === 'MGET') return { result: cmd.slice(1).map(() => null) };
        if (cmd[0] === 'SMEMBERS') return { result: [] };
        return { result: null };
      }));
    }
    return Response.json({ result: [] });
  });

  await publishIncidentSnapshot(first, {
    canonicalKey: STORE_KEY,
    payload: compressedEnvelope,
    ttlSeconds: 7200,
    lockFence: { lockKey: 'seed-lock:incidents', runId: 'gz-test', ttlMs: 120000 },
  });
  assert.equal(storedPayload, compressedEnvelope);
  assert.ok(typeof storedReconcile === 'string' && storedReconcile.startsWith(GZIP_PAYLOAD_PREFIX));

  // Producer transparently reads compressed gz64 prior store and reconcile state.
  const second = await produceIncidents(async (cmd, key) => {
    if (key === STORE_KEY) return storedPayload;
    if (key === RECONCILE_STATE_KEY) return storedReconcile;
    return baseRead(cmd, key);
  }, now + 1000);
  assert.deepEqual(second.store.incidents, first.store.incidents);

  // Edge RedisIncidentDataSource decodes gz64 store payload cleanly.
  resetIncidentSnapshotMemoForTests();
  const snap = await new RedisIncidentDataSource().loadSnapshot(now + 1000);
  assert.equal(snap.storeUnavailable, false);
  assert.equal(snap.records.length, 1);
  assert.equal(snap.records[0].id, first.store.incidents[0].id);

  // Corrupt gz64 payload degrades gracefully to storeUnavailable without unhandled rejection.
  storedPayload = `${GZIP_PAYLOAD_PREFIX}AAAA`;
  resetIncidentSnapshotMemoForTests();
  const corrupt = await new RedisIncidentDataSource().loadSnapshot(now + 2000);
  assert.equal(corrupt.storeUnavailable, true);
  assert.deepEqual(corrupt.records, []);
});

test('US local editorial pubDate refreshes preserve firstPublishedAt for corroboration without carrying across city edits or >36h', async t => {
  const env = process.env;
  process.env = {
    ...env,
    US_INCIDENT_PILOT: '1', US_INCIDENT_CBS_RIGHTS: '0', US_INCIDENT_NWS: '0',
    US_INCIDENT_LOCAL_RIGHTS: 'www.12news.com,www.abc15.com,www.kgw.com',
    UPSTASH_REDIS_REST_URL: 'https://redis.invalid', UPSTASH_REDIS_REST_TOKEN: 'fixture',
  };
  t.after(() => { process.env = env; });

  const now = Date.now();
  const t0 = now - 13 * 3_600_000; // Initial publication 13h ago
  const tRefresh = now - 1 * 3_600_000; // Editorial pubDate refresh 12h later (outside 6h US match window)
  const tOther = t0 + 30 * 60_000; // Second outlet published 30m after initial story

  // Persistent in-memory Redis hash backing the two seeder runs.
  const hashes = new Map();
  const setHash = (key, field, value) => {
    if (!hashes.has(key)) hashes.set(key, new Map());
    hashes.get(key).set(field, value);
  };
  const getHashPairs = (key) => {
    const m = hashes.get(key);
    if (!m) return [];
    const out = [];
    for (const [k, v] of m.entries()) out.push(k, v);
    return out;
  };

  let twelveNewsTitle = 'Fatal shooting at Arrowhead Mall in Glendale';
  let twelveNewsPub = t0;
  let kgwTitle = 'Fatal shooting in Portland';
  let kgwPub = t0;
  let oldTitle = 'Shooting at Westgate in Glendale';
  let oldPub = now - 40 * 3_600_000;

  const rssItem = (host, path, title, pubMs) =>
    `<rss><channel><item><title>${title}</title><link>https://${host}/${path}</link><pubDate>${new Date(pubMs).toUTCString()}</pubDate></item></channel></rss>`;

  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const host = new URL(url).hostname;
    if (host === 'redis.invalid') {
      const cmds = JSON.parse(init.body);
      return Response.json(cmds.map(cmd => {
        if (cmd[0] === 'HGETALL') return { result: getHashPairs(cmd[1]) };
        if (cmd[0] === 'HSCAN') return { result: ['0', getHashPairs(cmd[1])] };
        if (cmd[0] === 'HDEL') {
          const m = hashes.get(cmd[1]);
          if (m) for (const f of cmd.slice(2)) m.delete(f);
          return { result: 1 };
        }
        if (cmd[0] === 'EVAL' && cmd.length === 5) return { result: getHashPairs(cmd[3]) };
        if (cmd[0] === 'EVAL' && cmd.length >= 7) {
          for (let i = 5; i < cmd.length; i += 3) setHash(cmd[3], cmd[i - 1], cmd[i]);
          return { result: 1 };
        }
        if (cmd[0] === 'EVAL') return { result: 1 };
        return { result: cmd[0] === 'GET' ? null : cmd[0] === 'SET' ? 'OK' : [] };
      }));
    }
    if (host === 'www.12news.com') {
      return new Response(`<rss><channel><item><title>${twelveNewsTitle}</title><link>https://${host}/glendale-story</link><pubDate>${new Date(twelveNewsPub).toUTCString()}</pubDate></item><item><title>${oldTitle}</title><link>https://${host}/glendale-old</link><pubDate>${new Date(oldPub).toUTCString()}</pubDate></item></channel></rss>`);
    }
    if (host === 'www.abc15.com') return new Response(rssItem(host, 'glendale-abc15', '1 dead after shooting at Arrowhead Mall in Glendale', tOther));
    if (host === 'www.kgw.com') return new Response(rssItem(host, 'city-change', kgwTitle, kgwPub));
    if (host === 'earthquake.usgs.gov') return Response.json({ type: 'FeatureCollection', features: [] });
    return new Response('<rss><channel/></rss>');
  });

  // Run 1: initial ingestion.
  await seedEuPublicSafetyReports();

  // Run 2: 12news updates headline + pubDate 12h later (same city Glendale); kgw changes city Portland -> Eugene;
  // glendale-old updates >36h after initial pubDate so firstPublishedAt must not carry over.
  twelveNewsTitle = 'Police update fatal shooting at Arrowhead Mall in Glendale';
  twelveNewsPub = tRefresh;
  kgwTitle = 'Fatal shooting in Eugene';
  kgwPub = tRefresh;
  oldTitle = 'Suspect arrested after shooting at Westgate in Glendale';
  oldPub = tRefresh;
  await seedEuPublicSafetyReports();

  // Inspect stored records across day buckets.
  const allRows = [];
  for (const m of hashes.values()) {
    for (const v of m.values()) allRows.push(JSON.parse(v));
  }
  const twelveRev2 = allRows
    .filter(r => r.canonicalUrl === 'https://www.12news.com/glendale-story')
    .sort((a, b) => b.revision - a.revision)[0];
  assert.equal(twelveRev2.revision, 2);
  assert.equal(twelveRev2.sourcePublishedAt, Math.floor(tRefresh / 1000) * 1000);
  assert.equal(twelveRev2.firstPublishedAt, Math.floor(t0 / 1000) * 1000);

  const oldRev2 = allRows
    .filter(r => r.canonicalUrl === 'https://www.12news.com/glendale-old')
    .sort((a, b) => b.revision - a.revision)[0];
  assert.equal(oldRev2.revision, 2);
  assert.equal(oldRev2.firstPublishedAt, undefined, '>36h pubDate shift must not carry prior firstPublishedAt');

  const kgwRev2 = allRows.filter(r => r.sourceId === 'kgw.com').sort((a, b) => b.revision - a.revision)[0];
  assert.equal(kgwRev2.revision, 2);
  assert.equal(kgwRev2.firstPublishedAt, undefined, 'city-correction revision must not carry prior firstPublishedAt');

  // Producer feeds firstPublishedAt into IncidentTracker so the 12h-refreshed 12news story still
  // corroborates with abc15 into a single Arrowhead Mall incident instead of splitting.
  const read = async (cmd, key) => {
    if (key.endsWith(':last-run')) {
      return JSON.stringify({
        finishedAt: now,
        sources: [
          { sourceId: '12news.com', status: 'ok' },
          { sourceId: 'abc15.com', status: 'ok' },
          { sourceId: 'kgw.com', status: 'ok' },
        ],
      });
    }
    if (cmd === 'SMEMBERS') return [];
    if (cmd === 'HSCAN') return ['0', getHashPairs(key)];
    return null;
  };

  const produced = await produceIncidents(read, now);
  const arrowhead = produced.store.incidents.filter(i =>
    i.location.label === 'Glendale' && i.sources.some(s => s.originalUrl === 'https://www.12news.com/glendale-story'),
  );
  assert.equal(arrowhead.length, 1, 'refreshed 12news report should stay corroborated with abc15 in Glendale');
  assert.equal(arrowhead[0].sources.length, 2);
  assert.equal(arrowhead[0].confidence, 'corroborated');
});
