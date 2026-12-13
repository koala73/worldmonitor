import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  TPS_CALLS_KEY,
  TPS_CALLS_MAX_CONTENT_AGE_MIN,
  TPS_CALLS_PACKAGE_NAME,
  TPS_CALLS_PAGE_CAP,
  TPS_CALLS_REQUIRED_FIELDS,
  TPS_CALLS_RESOURCE_NAME,
  TPS_CALLS_SERVICE_ITEM_ID,
  TPS_CALLS_ATTRIBUTION,
  TPS_CALLS_SEMANTIC,
  TPS_MCI_KEY,
  TPS_MCI_MAX_CONTENT_AGE_MIN,
  TPS_MCI_PAGE_CAP,
  TPS_MCI_REQUIRED_FIELDS,
  TPS_MCI_SERVICE_ITEM_ID,
  TPS_MCI_SEMANTIC,
  TPS_OGL_ATTRIBUTION,
  buildTpsCallsSnapshot,
  buildTpsMciSnapshot,
  fetchTpsCallsAttended,
  fetchTpsMci,
  fetchTpsMciNewestReportDate,
  fetchTpsOpenData,
  interpretArcGisPage,
  isAllowedTpsCkanUrl,
  normalizeTpsMciFeature,
  parseTpsMciFeatures,
  queryArcGisPages,
  resolveTpsPublish,
  tpsContentMeta,
  utcEpochToIso,
  validateTpsCallsSnapshot,
  validateTpsMciSnapshot,
} from '../scripts/lib/tps-open-data.mjs';
import { runTpsSeed } from '../scripts/lib/tps-seed-runner.mjs';
import { TPS_ON_DEMAND_SECTIONS } from '../scripts/seed-tps-open-data.mjs';

const REPORT = Date.UTC(2026, 5, 30, 0, 0, 0);
const OCC = Date.UTC(2026, 5, 29, 12, 0, 0);

function mciAttrs(overrides = {}) {
  return {
    OBJECTID: 1,
    EVENT_UNIQUE_ID: 'GO-2026-100',
    REPORT_DATE: REPORT,
    OCC_DATE: OCC,
    DIVISION: 'D51',
    LOCATION_TYPE: 'Streets, Roads, Highways (Bicycle Path, Private Road)',
    PREMISES_TYPE: 'Outside',
    UCR_CODE: '1430',
    UCR_EXT: '100',
    OFFENCE: 'Assault',
    CSI_CATEGORY: 'Assault',
    HOOD_158: '168',
    NEIGHBOURHOOD_158: 'Downtown Yonge East',
    HOOD_140: '75',
    NEIGHBOURHOOD_140: 'Church-Yonge Corridor',
    LONG_WGS84: -79.3791,
    LAT_WGS84: 43.6561,
    ...overrides,
  };
}

function callsAttrs(overrides = {}) {
  return {
    ObjectId: 1,
    EVENT_YEAR: 2025,
    DIVISION_ORIGINAL: 'D51',
    DIVISION_FINAL: 'D51',
    HOOD_158: '168',
    NEIGHBOURHOOD_158: 'Downtown Yonge East',
    EVENT_COUNT: 42,
    ...overrides,
  };
}

function feature(attributes) {
  return { attributes };
}

function pageBody(features, { exceeded = false } = {}) {
  return { features, exceededTransferLimit: exceeded };
}

function jsonResponse(body, { status = 200 } = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function metadataBody({ maxRecordCount, fields, dataLastEditDate = 1784207489712, serviceItemId }) {
  return {
    maxRecordCount,
    serviceItemId,
    editingInfo: { dataLastEditDate, lastEditDate: dataLastEditDate },
    fields: fields.map((name) => ({ name })),
  };
}

function callsPackageBody(overrides = {}) {
  return {
    success: true,
    result: {
      id: TPS_CALLS_SERVICE_ITEM_ID,
      name: TPS_CALLS_PACKAGE_NAME,
      metadata_modified: '2026-07-29T12:49:18.968270',
      resources: [{
        id: 'f11a8485-808b-487a-86d0-848d96c68e86',
        name: TPS_CALLS_RESOURCE_NAME,
        format: 'JSON',
        datastore_active: true,
      }],
      ...overrides,
    },
  };
}

function requestParams(url, init = {}) {
  return init.body == null ? new URL(url).searchParams : new URLSearchParams(init.body);
}

// The Calls walk is two-phase: one fields=_id sweep that freezes the row
// identity set, then the offset pages checked against it.
function isCallsIdsRequest(url) {
  return new URL(url).searchParams.get('fields') === '_id';
}

function callsIdsBody(resourceId, ids) {
  return {
    success: true,
    result: {
      resource_id: resourceId,
      total: ids.length,
      fields: [{ id: '_id' }],
      records: ids.map((_id) => ({ _id })),
    },
  };
}

function stableFetch(features, metadata = null, objectIdField = 'OBJECTID') {
  return async (url, init = {}) => {
    const parsed = new URL(url);
    if (parsed.searchParams.get('returnIdsOnly') === 'true') {
      return jsonResponse({
        objectIdFieldName: objectIdField,
        objectIds: features.map((row) => row.attributes[objectIdField]),
      });
    }
    if (parsed.searchParams.has('outStatistics')) {
      const dates = features.map((row) => row.attributes.REPORT_DATE).filter(Number.isFinite);
      return jsonResponse({ features: [{ attributes: { newestReportDate: dates.length ? Math.max(...dates) : null } }] });
    }
    const params = requestParams(url, init);
    if (!params.has('objectIds')) return jsonResponse(metadata);
    const ids = params.get('objectIds').split(',').map(Number);
    return jsonResponse(pageBody(features.filter((row) => ids.includes(row.attributes[objectIdField]))));
  };
}

describe('TPS Open Data pagination and semantics (#7012, #7036)', () => {
  it('retries only the timed-out ArcGIS read with a fresh deadline and the same frozen IDs', async () => {
    const rows = [feature(mciAttrs()), feature(mciAttrs({ OBJECTID: 2, EVENT_UNIQUE_ID: 'GO-2026-101' }))];
    const respond = stableFetch(rows, metadataBody({
      maxRecordCount: TPS_MCI_PAGE_CAP, fields: TPS_MCI_REQUIRED_FIELDS, serviceItemId: TPS_MCI_SERVICE_ITEM_ID,
    }));
    const reads = [];
    const result = await fetchTpsMci({
      pageSize: 1,
      fetchImpl: async (url, init) => {
        const params = requestParams(url, init);
        const stage = params.get('objectIds') ?? (params.has('returnIdsOnly') ? 'ids' : params.has('outStatistics') ? 'newest' : 'metadata');
        reads.push({ stage, init });
        if (stage === '2' && reads.length === 5) throw new DOMException('timed out', 'TimeoutError');
        return respond(url, init);
      },
    });
    assert.deepEqual(reads.map(r => r.stage), ['metadata', 'newest', 'ids', '1', '2', '2']);
    assert.notEqual(reads[4].init.signal, reads[5].init.signal);
    assert.equal(reads[4].init.body, reads[5].init.body);
    assert.equal(result.ok, true);
    assert.equal(result.snapshot.records.length, 2);
  });

  it('retries a stalled ArcGIS body once but rejects malformed JSON immediately', async () => {
    let reads = 0;
    const fetchImpl = async () => {
      reads++;
      if (reads === 1) {
        const stalled = new Response();
        stalled.arrayBuffer = async () => { throw new DOMException('timed out', 'TimeoutError'); };
        return stalled;
      }
      return jsonResponse({ features: [feature({ newestReportDate: REPORT })] });
    };
    assert.equal(await fetchTpsMciNewestReportDate({ fetchImpl }), REPORT);
    assert.equal(reads, 2);
    await assert.rejects(fetchTpsMciNewestReportDate({
      fetchImpl: async () => { reads++; return new Response('{'); },
    }), /malformed_json:mci:newest/);
    assert.equal(reads, 3);
  });

  it('caps both ArcGIS attempts and stays inside smaller caller budgets', async (t) => {
    const deadlines = [];
    t.mock.method(AbortSignal, 'timeout', ms => {
      deadlines.push(ms);
      return AbortSignal.abort(new DOMException('timed out', 'TimeoutError'));
    });
    const fetchImpl = async (_url, { signal }) => signal.throwIfAborted();
    for (const [timeoutMs, expected] of [[undefined, [10_000, 10_000]], [5001, [2501, 2500]], [1, [1]]]) {
      await assert.rejects(fetchTpsMciNewestReportDate({ fetchImpl, timeoutMs }), /timeout:mci:newest/);
      assert.deepEqual(deadlines.splice(0), expected);
    }
  });

  it('bounds repeated metadata timeouts and never retries an HTTP rejection', async () => {
    for (const [status, expectedCalls] of [[null, 2], [429, 1]]) {
      let calls = 0;
      const result = await fetchTpsMci({ fetchImpl: async () => {
        calls++;
        if (status) return jsonResponse({}, { status });
        throw new DOMException('timed out', 'TimeoutError');
      } });
      assert.equal(calls, expectedCalls);
      assert.equal(result.ok, false);
      assert.equal(result.reason, status ? 'http_429:metadata' : 'timeout:metadata');
    }
  });

  it('pages past the 2000-record MCI cap', async () => {
    const first = Array.from({ length: 2000 }, (_, i) => feature(mciAttrs({ OBJECTID: i + 1, EVENT_UNIQUE_ID: `GO-2026-${i}` })));
    const second = Array.from({ length: 250 }, (_, i) => feature(mciAttrs({ OBJECTID: 2001 + i, EVENT_UNIQUE_ID: `GO-2026-${2000 + i}` })));
    const result = await queryArcGisPages({
      queryUrl: 'https://services.arcgis.com/S9th0jAJ7bqgIRjw/arcgis/rest/services/Major_Crime_Indicators_Open_Data/FeatureServer/0/query',
      pageSize: TPS_MCI_PAGE_CAP,
      maxPages: 3,
      orderByFields: 'OBJECTID',
      objectIdField: 'OBJECTID',
      fetchImpl: stableFetch([...first, ...second]),
      label: 'mci',
    });
    assert.equal(result.features.length, 2250);
    assert.equal(result.pages, 2);
    assert.ok(result.features.length > TPS_MCI_PAGE_CAP);
  });

  it('sends large MCI object-ID pages in bounded form POST bodies', async () => {
    const objectIds = Array.from({ length: 2001 }, (_, index) => index + 1);
    const pageRequests = [];
    const fetchImpl = async (url, init = {}) => {
      const parsed = new URL(url);
      if (parsed.searchParams.get('returnIdsOnly') === 'true') {
        return jsonResponse({ objectIdFieldName: 'OBJECTID', objectIds });
      }
      pageRequests.push({ url, init });
      const ids = requestParams(url, init).get('objectIds').split(',').map(Number);
      return jsonResponse(pageBody(ids.map((OBJECTID) => feature({ OBJECTID }))));
    };

    const result = await queryArcGisPages({
      queryUrl: 'https://services.arcgis.com/S9th0jAJ7bqgIRjw/arcgis/rest/services/Major_Crime_Indicators_Open_Data/FeatureServer/0/query',
      pageSize: TPS_MCI_PAGE_CAP,
      maxPages: 2,
      orderByFields: 'OBJECTID',
      objectIdField: 'OBJECTID',
      fetchImpl,
      label: 'mci',
    });

    assert.equal(result.features.length, 2001);
    assert.equal(pageRequests.length, 2);
    assert.ok(pageRequests.every(({ url }) => url.length < 512));
    assert.ok(pageRequests.every(({ init }) => init.method === 'POST'));
    assert.ok(pageRequests.every(({ init }) => init.headers['Content-Type'] === 'application/x-www-form-urlencoded'));
    assert.equal(requestParams(pageRequests[0].url, pageRequests[0].init).get('objectIds').split(',').length, 2000);
  });

  it('discovers and pages the active Toronto CKAN Calls resource', async () => {
    const packageId = 'bfffadee-e6e5-4404-8455-e67e9ea11ba7';
    const packageName = 'police-annual-statistical-report-calls-for-service-attended';
    const resourceId = 'replacement-resource-id';
    const rows = [
      { _id: 1, INDEX_: '1', ...callsAttrs({ ObjectId: undefined }) },
      { _id: 2, INDEX_: '2', ...callsAttrs({ ObjectId: undefined, EVENT_YEAR: 2024 }) },
      { _id: 3, INDEX_: '3', ...callsAttrs({ ObjectId: undefined, EVENT_YEAR: 2023 }) },
    ];
    let packageRequests = 0;
    let idsRequests = 0;
    const offsets = [];
    const fetchImpl = async (url) => {
      const parsed = new URL(url);
      if (parsed.hostname !== 'ckan0.cf.opendata.inter.prod-toronto.ca') {
        return jsonResponse({}, { status: 404 });
      }
      if (parsed.pathname === '/api/3/action/package_show') {
        packageRequests += 1;
        assert.equal(parsed.searchParams.get('id'), packageName);
        return jsonResponse(callsPackageBody({
          resources: [{
            id: resourceId,
            name: TPS_CALLS_RESOURCE_NAME,
            format: 'JSON',
            datastore_active: true,
          }],
        }));
      }
      if (parsed.pathname === '/api/3/action/datastore_search') {
        assert.equal(parsed.searchParams.get('resource_id'), resourceId);
        if (isCallsIdsRequest(url)) {
          idsRequests += 1;
          return jsonResponse(callsIdsBody(resourceId, rows.map((row) => row._id)));
        }
        const offset = Number(parsed.searchParams.get('offset'));
        const limit = Number(parsed.searchParams.get('limit'));
        offsets.push(offset);
        return jsonResponse({
          success: true,
          result: {
            resource_id: resourceId,
            total: rows.length,
            fields: ['_id', ...TPS_CALLS_REQUIRED_FIELDS].map((id) => ({ id })),
            records: rows.slice(offset, offset + limit),
          },
        });
      }
      return jsonResponse({}, { status: 404 });
    };

    const result = await fetchTpsCallsAttended({
      fetchImpl,
      pageSize: 2,
      maxPages: 2,
      now: Date.UTC(2026, 8, 3),
    });

    assert.equal(result.ok, true, result.reason);
    assert.equal(result.snapshot.catalogItem, packageId);
    assert.deepEqual(result.snapshot.records.map((row) => row.objectId), [1, 2, 3]);
    assert.equal(packageRequests, 1);
    assert.equal(idsRequests, 1);
    assert.deepEqual(offsets, [0, 2]);
  });

  it('fails closed when the Toronto CKAN package or page contract changes', async () => {
    assert.equal(isAllowedTpsCkanUrl('https://ckan0.cf.opendata.inter.prod-toronto.ca/api/3/action/package_show?id=x'), true);
    assert.equal(isAllowedTpsCkanUrl('https://example.com/api/3/action/package_show?id=x'), false);
    assert.equal(isAllowedTpsCkanUrl('https://ckan0.cf.opendata.inter.prod-toronto.ca/api/3/action/status_show'), false);

    const wrongPackage = await fetchTpsCallsAttended({
      packageBody: callsPackageBody({ id: 'wrong' }),
      fetchImpl: async () => jsonResponse({}),
    });
    assert.match(wrongPackage.reason, /service_item_mismatch:calls:wrong/);

    const missingResource = await fetchTpsCallsAttended({
      packageBody: callsPackageBody({ resources: [] }),
      fetchImpl: async () => jsonResponse({}),
    });
    assert.match(missingResource.reason, /active_resource_missing/);

    const ambiguousResource = await fetchTpsCallsAttended({
      packageBody: callsPackageBody({
        resources: [
          { id: 'a', name: TPS_CALLS_RESOURCE_NAME, format: 'JSON', datastore_active: true },
          { id: 'b', name: TPS_CALLS_RESOURCE_NAME, format: 'JSON', datastore_active: true },
        ],
      }),
      fetchImpl: async () => jsonResponse({}),
    });
    assert.match(ambiguousResource.reason, /active_resource_ambiguous/);

    const missingField = await fetchTpsCallsAttended({
      packageBody: callsPackageBody(),
      fetchImpl: async (url) => {
        const resourceId = new URL(url).searchParams.get('resource_id');
        if (isCallsIdsRequest(url)) return jsonResponse(callsIdsBody(resourceId, [1]));
        return jsonResponse({
          success: true,
          result: {
            resource_id: resourceId,
            total: 1,
            fields: [{ id: '_id' }],
            records: [{ _id: 1, ...callsAttrs({ ObjectId: undefined }) }],
          },
        });
      },
    });
    assert.match(missingField.reason, /datastore_missing_EVENT_YEAR/);

    const emptyDatastore = await fetchTpsCallsAttended({
      packageBody: callsPackageBody(),
      fetchImpl: async (url) => {
        const resourceId = new URL(url).searchParams.get('resource_id');
        return jsonResponse(callsIdsBody(resourceId, []));
      },
    });
    assert.match(emptyDatastore.reason, /pagination_incomplete:calls:empty_datastore/);

    const partialPage = await fetchTpsCallsAttended({
      packageBody: callsPackageBody(),
      pageSize: 2,
      maxPages: 1,
      fetchImpl: async (url) => {
        const resourceId = new URL(url).searchParams.get('resource_id');
        if (isCallsIdsRequest(url)) return jsonResponse(callsIdsBody(resourceId, [1, 2]));
        return jsonResponse({
          success: true,
          result: {
            resource_id: resourceId,
            total: 2,
            fields: ['_id', ...TPS_CALLS_REQUIRED_FIELDS].map((fieldId) => ({ id: fieldId })),
            records: [{ _id: 1, ...callsAttrs({ ObjectId: undefined }) }],
          },
        });
      },
    });
    assert.match(partialPage.reason, /pagination_incomplete:calls:partial_page/);

    const duplicateId = await fetchTpsCallsAttended({
      packageBody: callsPackageBody(),
      pageSize: 1,
      maxPages: 2,
      fetchImpl: async (url) => {
        const resourceId = new URL(url).searchParams.get('resource_id');
        if (isCallsIdsRequest(url)) return jsonResponse(callsIdsBody(resourceId, [1, 2]));
        return jsonResponse({
          success: true,
          result: {
            resource_id: resourceId,
            total: 2,
            fields: ['_id', ...TPS_CALLS_REQUIRED_FIELDS].map((fieldId) => ({ id: fieldId })),
            records: [{ _id: 1, ...callsAttrs({ ObjectId: undefined }) }],
          },
        });
      },
    });
    assert.match(duplicateId.reason, /schema_drift:calls:invalid_object_id/);

    // A row deleted before the cursor plus one appended keeps total and per-row
    // uniqueness intact; only the frozen identity set catches the swap.
    const shiftedRows = await fetchTpsCallsAttended({
      packageBody: callsPackageBody(),
      pageSize: 1,
      maxPages: 2,
      fetchImpl: async (url) => {
        const parsed = new URL(url);
        const resourceId = parsed.searchParams.get('resource_id');
        if (isCallsIdsRequest(url)) return jsonResponse(callsIdsBody(resourceId, [1, 2]));
        const offset = Number(parsed.searchParams.get('offset'));
        return jsonResponse({
          success: true,
          result: {
            resource_id: resourceId,
            total: 2,
            fields: ['_id', ...TPS_CALLS_REQUIRED_FIELDS].map((fieldId) => ({ id: fieldId })),
            records: [{ _id: offset === 0 ? 1 : 3, ...callsAttrs({ ObjectId: undefined }) }],
          },
        });
      },
    });
    assert.match(shiftedRows.reason, /pagination_incomplete:calls:object_id_set_mismatch/);

    let page = 0;
    const changedTotal = await fetchTpsCallsAttended({
      packageBody: callsPackageBody(),
      pageSize: 1,
      maxPages: 2,
      fetchImpl: async (url) => {
        const parsed = new URL(url);
        const resourceId = parsed.searchParams.get('resource_id');
        if (isCallsIdsRequest(url)) return jsonResponse(callsIdsBody(resourceId, [1, 2]));
        page += 1;
        const id = page;
        return jsonResponse({
          success: true,
          result: {
            resource_id: resourceId,
            total: page === 1 ? 2 : 3,
            fields: ['_id', ...TPS_CALLS_REQUIRED_FIELDS].map((fieldId) => ({ id: fieldId })),
            records: [{ _id: id, ...callsAttrs({ ObjectId: undefined }) }],
          },
        });
      },
    });
    assert.match(changedTotal.reason, /pagination_incomplete:calls:total_changed/);
  });

  it('keeps several offence/victim rows for one EVENT_UNIQUE_ID', () => {
    const rows = parseTpsMciFeatures([
      feature(mciAttrs({ OBJECTID: 10, UCR_CODE: '1430', OFFENCE: 'Assault' })),
      feature(mciAttrs({ OBJECTID: 11, UCR_CODE: '1430', UCR_EXT: '200', OFFENCE: 'Assault With Weapon' })),
      feature(mciAttrs({ OBJECTID: 12, UCR_CODE: '1610', CSI_CATEGORY: 'Robbery', OFFENCE: 'Robbery' })),
    ]);
    assert.equal(rows.length, 3);
    assert.equal(new Set(rows.map((row) => row.eventUniqueId)).size, 1);
    assert.deepEqual(rows.map((row) => row.id), ['tps-mci:10', 'tps-mci:11', 'tps-mci:12']);
  });

  it('preserves UTC dates and approximate offset coordinates', () => {
    const row = normalizeTpsMciFeature(feature(mciAttrs()));
    assert.equal(utcEpochToIso(REPORT), '2026-06-30T00:00:00.000Z');
    assert.equal(row.reportDate, '2026-06-30T00:00:00.000Z');
    assert.equal(row.occDate, '2026-06-29T12:00:00.000Z');
    assert.equal(row.lon, -79.3791);
    assert.equal(row.lat, 43.6561);
    assert.equal(row.approximate, true);
    assert.equal(row.geocoded, false);
    assert.equal(row.snapped, false);
    assert.equal(row.live, false);
    assert.equal(row.semantic, TPS_MCI_SEMANTIC);
  });

  it('fails closed on schema drift, 4xx/5xx, malformed JSON, and partial pages', async () => {
    assert.throws(
      () => interpretArcGisPage({ body: { features: [feature(mciAttrs())], exceededTransferLimit: true }, pageSize: 2000, label: 'mci' }),
      /partial_page/,
    );
    assert.throws(
      () => normalizeTpsMciFeature(feature({ OBJECTID: 1, EVENT_UNIQUE_ID: 'GO-1' })),
      /schema_drift/,
    );

    const http502 = await fetchTpsMci({
      metadata: { maxRecordCount: 2000, fields: TPS_MCI_REQUIRED_FIELDS, editingInfo: { dataLastEditDate: 1 }, serviceItemId: TPS_MCI_SERVICE_ITEM_ID },
      fetchImpl: async () => jsonResponse({ error: 'no' }, { status: 502 }),
    });
    assert.equal(http502.ok, false);
    assert.match(http502.reason, /http_502/);

    const malformed = await fetchTpsMci({
      metadata: { maxRecordCount: 2000, fields: TPS_MCI_REQUIRED_FIELDS, editingInfo: { dataLastEditDate: 1 }, serviceItemId: TPS_MCI_SERVICE_ITEM_ID },
      fetchImpl: async () => new Response('{not json', { status: 200, headers: { 'content-type': 'application/json' } }),
    });
    assert.equal(malformed.ok, false);
    assert.match(malformed.reason, /malformed_json|shape_break/);
  });

  it('health uses dataLastEditDate and newest content date/year, not fetch time', () => {
    const snapshot = buildTpsMciSnapshot({
      records: [normalizeTpsMciFeature(feature(mciAttrs()))],
      editingInfo: { dataLastEditDate: 1784207489712 },
      fetchedAt: '2026-08-21T00:00:00.000Z',
    });
    const meta = tpsContentMeta(snapshot);
    assert.equal(meta.dataLastEditDate, 1784207489712);
    assert.equal(meta.newestContentAt, REPORT);
    assert.notEqual(meta.newestItemAt, Date.parse(snapshot.fetchedAt));
    assert.equal(meta.newestItemAt, Math.min(1784207489712, REPORT));
    assert.equal(meta.oldestItemAt, meta.newestItemAt);

    const calls = buildTpsCallsSnapshot({
      records: [{ eventYear: 2025 }],
      editingInfo: { dataLastEditDate: 1784654305769 },
      fetchedAt: '2026-08-21T00:00:00.000Z',
    });
    const callsMeta = tpsContentMeta(calls);
    assert.equal(callsMeta.newestContentYear, 2025);
    assert.equal(callsMeta.dataLastEditDate, 1784654305769);
    assert.equal(callsMeta.newestItemAt, Math.min(1784654305769, Date.UTC(2025, 11, 31)));
    assert.equal(calls.attribution, TPS_CALLS_ATTRIBUTION);
    assert.doesNotMatch(calls.attribution, /Open Government Licence/);
    assert.equal(tpsContentMeta(buildTpsMciSnapshot({ records: [], editingInfo: { dataLastEditDate: 1 } })), null);
    assert.equal(TPS_MCI_MAX_CONTENT_AGE_MIN, 120 * 24 * 60);
    assert.equal(TPS_CALLS_MAX_CONTENT_AGE_MIN, 400 * 24 * 60);
  });

  it('one source failing keeps the other last-good snapshot', async () => {
    const goodMci = buildTpsMciSnapshot({
      records: [normalizeTpsMciFeature(feature(mciAttrs()))],
      editingInfo: { dataLastEditDate: 1 },
    });
    const goodCalls = buildTpsCallsSnapshot({
      records: [{
        id: 'tps-calls:1',
        objectId: 1,
        semantic: TPS_CALLS_SEMANTIC,
        source: 'tps-calls-attended',
        official: true,
        live: false,
        incidentPoint: false,
        eventYear: 2025,
        eventCount: 3,
      }],
      editingInfo: { dataLastEditDate: 2 },
    });
    assert.equal(validateTpsMciSnapshot(goodMci), true);
    assert.equal(validateTpsCallsSnapshot(goodCalls), true);

    const mciFail = resolveTpsPublish({ ok: false, reason: 'http_503' }, goodMci, validateTpsMciSnapshot);
    assert.equal(mciFail.keepLastGood, true);
    assert.equal(mciFail.sourceState, 'degraded');
    const callsOk = resolveTpsPublish({ ok: true, snapshot: goodCalls }, null, validateTpsCallsSnapshot);
    assert.equal(callsOk.persist, true);
    assert.notEqual(TPS_MCI_KEY, TPS_CALLS_KEY);
    assert.notEqual(TPS_MCI_SEMANTIC, TPS_CALLS_SEMANTIC);

    const combined = await fetchTpsOpenData({
      lastGood: { mci: goodMci, calls: goodCalls },
      fetchImpl: async () => jsonResponse({ error: 'down' }, { status: 503 }),
    });
    assert.equal(combined.mci.keepLastGood, true);
    assert.equal(combined.calls.keepLastGood, true);
    assert.match(TPS_OGL_ATTRIBUTION, /Open Government Licence - Ontario/);
  });

  it('pins the official layer IDs and page caps', () => {
    assert.equal(TPS_MCI_PAGE_CAP, 2000);
    assert.equal(TPS_CALLS_PAGE_CAP, 1000);
    assert.equal(TPS_MCI_KEY, 'safety:toronto:tps-mci:v1');
    assert.equal(TPS_CALLS_KEY, 'safety:toronto:tps-calls-attended:v1');
    assert.ok(TPS_MCI_REQUIRED_FIELDS.includes('EVENT_UNIQUE_ID'));
    assert.ok(TPS_MCI_REQUIRED_FIELDS.includes('LONG_WGS84'));
  });

  it('freezes object IDs before paging so live insertions cannot duplicate or omit rows', async () => {
    const original = [4, 3, 2, 1].map((id) => feature(mciAttrs({ OBJECTID: id, REPORT_DATE: REPORT + id })));
    let idsSnapshotted = false;
    const fetchImpl = async (url, init = {}) => {
      const parsed = new URL(url);
      if (parsed.searchParams.get('returnIdsOnly') === 'true') {
        idsSnapshotted = true;
        return jsonResponse({ objectIdFieldName: 'OBJECTID', objectIds: [4, 3, 2, 1] });
      }
      assert.equal(idsSnapshotted, true);
      const requested = requestParams(url, init).get('objectIds').split(',').map(Number);
      const liveRows = [feature(mciAttrs({ OBJECTID: 5, REPORT_DATE: REPORT + 5 })), ...original];
      return jsonResponse(pageBody(liveRows.filter((row) => requested.includes(row.attributes.OBJECTID))));
    };
    const result = await queryArcGisPages({
      queryUrl: 'https://services.arcgis.com/S9th0jAJ7bqgIRjw/arcgis/rest/services/Major_Crime_Indicators_Open_Data/FeatureServer/0/query',
      pageSize: 2,
      maxPages: 2,
      orderByFields: 'REPORT_DATE DESC,OBJECTID',
      objectIdField: 'OBJECTID',
      fetchImpl,
      label: 'mci',
    });
    assert.deepEqual(result.features.map((row) => row.attributes.OBJECTID), [4, 3, 2, 1]);
  });

  it('fails closed before paging when the frozen ID set exceeds the page budget', async () => {
    await assert.rejects(
      queryArcGisPages({
        queryUrl: 'https://services.arcgis.com/S9th0jAJ7bqgIRjw/arcgis/rest/services/Major_Crime_Indicators_Open_Data/FeatureServer/0/query',
        pageSize: 2,
        maxPages: 2,
        orderByFields: 'OBJECTID',
        objectIdField: 'OBJECTID',
        fetchImpl: async () => jsonResponse({ objectIdFieldName: 'OBJECTID', objectIds: [1, 2, 3, 4, 5] }),
        label: 'mci',
      }),
      /pagination_incomplete:mci:max_pages_2/,
    );
  });

  it('fails closed when a page does not return the exact frozen IDs', async () => {
    let call = 0;
    await assert.rejects(
      queryArcGisPages({
        queryUrl: 'https://services.arcgis.com/S9th0jAJ7bqgIRjw/arcgis/rest/services/Major_Crime_Indicators_Open_Data/FeatureServer/0/query',
        pageSize: 2,
        maxPages: 1,
        orderByFields: 'OBJECTID',
        objectIdField: 'OBJECTID',
        fetchImpl: async (url, init = {}) => {
          call += 1;
          return call === 1
            ? jsonResponse({ objectIdFieldName: 'OBJECTID', objectIds: [1, 2] })
            : jsonResponse(pageBody([
              feature(mciAttrs({
                OBJECTID: Number(requestParams(url, init).get('objectIds').split(',')[0]),
              })),
            ]));
        },
        label: 'mci',
      }),
      /object_id_mismatch/,
    );
  });

  it('runs each TPS resource with its own canonical key and fail-closed hooks', async () => {
    const calls = [];
    const runSeedImpl = async (domain, resource, key, fetchSnapshot, options) => {
      calls.push({ domain, resource, key, snapshot: await fetchSnapshot(), options });
    };
    await runTpsSeed('mci', {
      runSeedImpl,
      fetchMci: async () => ({ ok: false, reason: 'http_503' }),
    });
    await runTpsSeed('calls', {
      runSeedImpl,
      fetchCalls: async () => ({ ok: false, reason: 'timeout' }),
    });
    assert.deepEqual(calls.map((entry) => entry.key), [TPS_MCI_KEY, TPS_CALLS_KEY]);
    assert.deepEqual(calls.map((entry) => entry.resource), ['tps-mci', 'tps-calls-attended']);
    assert.equal(calls[0].snapshot.sourceUnavailable, true);
    assert.equal(calls[0].options.validateFn(calls[0].snapshot), false);
    assert.equal((await calls[0].options.afterValidationSkip(calls[0].snapshot)).freshnessMetaPatch.sourceState, 'degraded');
    assert.equal(calls[0].options.contentMeta, tpsContentMeta);
    assert.equal(TPS_ON_DEMAND_SECTIONS.length, 2);
    assert.deepEqual(TPS_ON_DEMAND_SECTIONS.map((section) => section.canonicalKey), [TPS_MCI_KEY, TPS_CALLS_KEY]);
  });

  it('rejects a pre-CKAN Calls snapshot as last-good so the retired licence cannot be served', () => {
    const current = buildTpsCallsSnapshot({ records: [], editingInfo: { dataLastEditDate: 1 } });
    assert.equal(validateTpsCallsSnapshot(current), true);
    assert.equal(
      validateTpsCallsSnapshot({ ...current, attribution: TPS_OGL_ATTRIBUTION }),
      false,
      'a snapshot still asserting OGL-Ontario must not pass as last-good',
    );
    assert.equal(
      validateTpsCallsSnapshot({ ...current, catalogItem: '46c7581a136445c78831acb657a4fb0d' }),
      false,
      'a snapshot pinned to the retired ArcGIS service item must not pass as last-good',
    );
  });

  // Production on 2026-10-08: the layer's newest REPORT_DATE was 2026-06-30
  // and its data was last edited 2026-07-16. A window counted back from the
  // run date started 2026-07-10, matched no rows, and published an empty MCI
  // key. TPS publishes quarterly, so the window ends where the data does.
  function capturedWheres(newestReportDate) {
    const wheres = [];
    const fetchImpl = async (url, init = {}) => {
      const params = requestParams(url, init);
      if (params.get('returnIdsOnly') === 'true') wheres.push(params.get('where'));
      return stableFetch([feature(mciAttrs({ REPORT_DATE: newestReportDate }))])(url, init);
    };
    return { wheres, fetchImpl };
  }

  // The data edit date sits months after the newest row here, as it does when
  // TPS corrects an old record. Anchoring on it would skip every row.
  it('counts the MCI lookback back from the newest REPORT_DATE, not the run or edit date', async () => {
    const { wheres, fetchImpl } = capturedWheres(Date.UTC(2026, 5, 30));
    const result = await fetchTpsMci({
      metadata: {
        maxRecordCount: 2000,
        fields: TPS_MCI_REQUIRED_FIELDS,
        editingInfo: { dataLastEditDate: Date.UTC(2026, 8, 20) },
        serviceItemId: TPS_MCI_SERVICE_ITEM_ID,
      },
      now: Date.UTC(2026, 9, 8),
      fetchImpl,
    });
    assert.equal(result.ok, true);
    assert.equal(result.snapshot.records.length, 1);
    assert.deepEqual(wheres, ["REPORT_DATE >= timestamp '2026-05-31T00:00:00'"]);
  });

  it('never counts the MCI lookback from a REPORT_DATE after the run date', async () => {
    const { wheres, fetchImpl } = capturedWheres(Date.UTC(2026, 11, 1));
    await fetchTpsMci({
      metadata: {
        maxRecordCount: 2000,
        fields: TPS_MCI_REQUIRED_FIELDS,
        editingInfo: { dataLastEditDate: Date.UTC(2026, 11, 1) },
        serviceItemId: TPS_MCI_SERVICE_ITEM_ID,
      },
      now: Date.UTC(2026, 9, 8),
      fetchImpl,
    });
    assert.deepEqual(wheres, ["REPORT_DATE >= timestamp '2026-09-08T00:00:00'"]);
  });

  it('fails closed when the layer reports no newest REPORT_DATE', async () => {
    const result = await fetchTpsMci({
      metadata: {
        maxRecordCount: 2000,
        fields: TPS_MCI_REQUIRED_FIELDS,
        editingInfo: { dataLastEditDate: 1 },
        serviceItemId: TPS_MCI_SERVICE_ITEM_ID,
      },
      fetchImpl: stableFetch([]),
    });
    assert.equal(result.ok, false);
    assert.match(result.reason, /schema_drift:mci:newest_report_date/);
  });

  it('pins each fetched source to its current official identity', async () => {
    const mci = await fetchTpsMci({
      metadata: { maxRecordCount: 2000, fields: TPS_MCI_REQUIRED_FIELDS, editingInfo: { dataLastEditDate: 1 }, serviceItemId: 'wrong' },
      fetchImpl: async () => jsonResponse({}),
    });
    assert.match(mci.reason, /service_item_mismatch/);
    assert.equal(TPS_MCI_SERVICE_ITEM_ID, '0a239a5563a344a3bbf8452504ed8d68');
    assert.equal(TPS_CALLS_SERVICE_ITEM_ID, 'bfffadee-e6e5-4404-8455-e67e9ea11ba7');
  });
});
