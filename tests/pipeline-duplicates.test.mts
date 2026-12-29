import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { listPipelines } from '../server/worldmonitor/supply-chain/v1/list-pipelines.ts';
import { getPipelineDetail } from '../server/worldmonitor/supply-chain/v1/get-pipeline-detail.ts';
import {
  WHOLE_PIPELINE_DUPLICATES,
  excludeWholePipelineDuplicates,
  isShadowedWholePipelineDuplicate,
} from '../src/shared/pipeline-duplicates.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const loadJson = (rel: string) => JSON.parse(readFileSync(resolve(__dirname, rel), 'utf8'));

const gasRegistry = loadJson('../scripts/data/pipelines-gas.json');
const oilRegistry = loadJson('../scripts/data/pipelines-oil.json');
const routeMap = loadJson('../scripts/data/pipeline-route-map.json');
const gasRoutes = loadJson('../src/data/pipeline-routes-gas.json');
const oilRoutes = loadJson('../src/data/pipeline-routes-oil.json');

function expectedWholePipelineDuplicates(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [fuel, routesFile] of [['gas', gasRoutes], ['oil', oilRoutes]] as const) {
    const mapForFuel = routeMap[fuel] as Record<string, string[] | { projects: string[] }>;
    for (const [dupId, curatedId] of Object.entries(routesFile.duplicates as Record<string, string>)) {
      const mapping = mapForFuel[curatedId];
      const projects = Array.isArray(mapping) ? mapping : mapping?.projects;
      if (projects?.length === 1) out[dupId] = curatedId;
    }
  }
  return out;
}

const WHOLE_DUPLICATES = expectedWholePipelineDuplicates();

const CONTRADICTING_GAS_PAIRS = [
  ['maghreb-europe-gas-pipeline-dz', 'meg-maghreb-europe'],
  ['progress-gas-pipeline-ru', 'progress-urengoy-uzhhorod'],
  ['urengoy-pomary-uzhgorod-gas-pipeline-ru', 'brotherhood-soyuz'],
] as const;

const MULTI_PROJECT_SECTIONS = [
  'bovanenkovo-ukhta-gas-pipeline-pipeline-1-ru',
  'druzhba-oil-pipeline-kuibyshev-unecha-mozyr-1-ru',
  'druzhba-oil-pipeline-mozyr-brest-oil-pipeline-by',
] as const;

function stubRegistries(
  t: { mock: { method: Function }; after: Function },
  gas: unknown = gasRegistry,
  oil: unknown = oilRegistry,
): void {
  const env = { ...process.env };
  t.after(() => { process.env = env; });
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.fixture';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'fixture';
  process.env.VERCEL_ENV = 'production';
  t.mock.method(globalThis, 'fetch', async (url: string | URL) => {
    const key = decodeURIComponent(new URL(String(url)).pathname);
    const payload = key.includes(':gas:') ? gas : oil;
    return Response.json({ result: payload ? JSON.stringify(payload) : null });
  });
}

describe('WHOLE_PIPELINE_DUPLICATES stays in sync with shipped GEM route files', () => {
  test('matches every single-project duplicate across oil and gas and excludes multi-project sections', () => {
    assert.deepEqual({ ...WHOLE_PIPELINE_DUPLICATES }, WHOLE_DUPLICATES);
    for (const sectionId of MULTI_PROJECT_SECTIONS) {
      assert.equal(Object.hasOwn(WHOLE_PIPELINE_DUPLICATES, sectionId), false, `${sectionId} is a multi-project section`);
    }
  });

  test('ignores Object.prototype keys and handles missing registries safely', () => {
    assert.equal(isShadowedWholePipelineDuplicate('toString', gasRegistry.pipelines), false);
    assert.equal(isShadowedWholePipelineDuplicate('constructor', gasRegistry.pipelines), false);
    assert.equal(isShadowedWholePipelineDuplicate('maghreb-europe-gas-pipeline-dz', null), false);
    assert.deepEqual(
      excludeWholePipelineDuplicates([{ id: 'toString' }, { id: 'constructor' }]),
      [{ id: 'toString' }, { id: 'constructor' }],
    );
  });
});

describe('supply-chain pipeline handlers exclude whole-pipeline GEM duplicates (#12313)', () => {
  test('listPipelines omits all whole-pipeline GEM copies while keeping curated entries and multi-project sections', async (t) => {
    stubRegistries(t);
    const res = await listPipelines({}, { commodityType: '' });
    const byId = new Map(res.pipelines.map((p) => [p.id, p]));

    for (const [dupId, curatedId] of CONTRADICTING_GAS_PAIRS) {
      assert.equal(byId.has(dupId), false, `GEM copy ${dupId} must be omitted from listPipelines`);
      const curated = byId.get(curatedId);
      assert.ok(curated, `curated entry ${curatedId} must remain in listPipelines`);
      assert.equal(curated.evidence?.physicalState, 'offline');
    }

    for (const [dupId, curatedId] of Object.entries(WHOLE_DUPLICATES)) {
      assert.equal(byId.has(dupId), false, `whole-pipeline duplicate ${dupId} must be omitted`);
      assert.equal(byId.has(curatedId), true, `curated entry ${curatedId} must remain`);
    }

    for (const sectionId of MULTI_PROJECT_SECTIONS) {
      assert.equal(byId.has(sectionId), true, `multi-project section ${sectionId} must remain listed`);
    }
  });

  test('getPipelineDetail refuses shadowed whole-pipeline GEM copies and still serves curated entries and sections', async (t) => {
    stubRegistries(t);
    for (const [dupId, curatedId] of CONTRADICTING_GAS_PAIRS) {
      const dupDetail = await getPipelineDetail({}, { pipelineId: dupId });
      assert.equal(dupDetail.unavailable, true, `GEM copy ${dupId} detail must be unavailable when shadowed`);
      assert.equal(dupDetail.pipeline, undefined);

      const curDetail = await getPipelineDetail({}, { pipelineId: curatedId });
      assert.equal(curDetail.unavailable, false);
      assert.equal(curDetail.pipeline?.id, curatedId);
      assert.equal(curDetail.pipeline?.evidence?.physicalState, 'offline');
    }

    for (const sectionId of MULTI_PROJECT_SECTIONS) {
      const secDetail = await getPipelineDetail({}, { pipelineId: sectionId });
      assert.equal(secDetail.unavailable, false, `multi-project section ${sectionId} detail must stay available`);
      assert.equal(secDetail.pipeline?.id, sectionId);
    }
  });

  test('whole-pipeline GEM copy is retained if its curated entry is absent from the registry snapshot', async (t) => {
    const onlyDupGas = {
      pipelines: {
        'maghreb-europe-gas-pipeline-dz': gasRegistry.pipelines['maghreb-europe-gas-pipeline-dz'],
      },
      classifierVersion: 'v1',
      updatedAt: '2026-12-05T00:00:00Z',
    };
    stubRegistries(t, onlyDupGas, { pipelines: {}, classifierVersion: 'v1', updatedAt: '2026-12-05T00:00:00Z' });

    const listRes = await listPipelines({}, { commodityType: 'gas' });
    assert.deepEqual(listRes.pipelines.map((p) => p.id), ['maghreb-europe-gas-pipeline-dz']);

    const detailRes = await getPipelineDetail({}, { pipelineId: 'maghreb-europe-gas-pipeline-dz' });
    assert.equal(detailRes.unavailable, false);
    assert.equal(detailRes.pipeline?.id, 'maghreb-europe-gas-pipeline-dz');
  });
});
