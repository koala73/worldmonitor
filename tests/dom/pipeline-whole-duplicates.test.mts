import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { CountryDeepDivePanel } from '@/components/CountryDeepDivePanel';
import { PipelineStatusPanel } from '@/components/PipelineStatusPanel';
import {
  __resetPipelineRegistryStoreForTests as resetPipelines,
  __setBootstrapReaderForTests as setPipelineBootstrap,
  __setOnDemandLoaderForTests as setPipelineLoader,
} from '@/shared/pipeline-registry-store';
import {
  __resetStorageFacilityRegistryStoreForTests as resetStorage,
  __setBootstrapReaderForTests as setStorageBootstrap,
  __setOnDemandLoaderForTests as setStorageLoader,
} from '@/shared/storage-facility-registry-store';
import {
  __resetFuelShortageRegistryStoreForTests as resetShortages,
  __setBootstrapReaderForTests as setShortageBootstrap,
} from '@/shared/fuel-shortage-registry-store';
import { initTestI18n } from './helpers/i18n.mts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const shippedGas = JSON.parse(readFileSync(resolve(__dirname, '../../scripts/data/pipelines-gas.json'), 'utf8'));
const shippedOil = JSON.parse(readFileSync(resolve(__dirname, '../../scripts/data/pipelines-oil.json'), 'utf8'));

const gasFixture = {
  pipelines: {
    'meg-maghreb-europe': shippedGas.pipelines['meg-maghreb-europe'],
    'maghreb-europe-gas-pipeline-dz': shippedGas.pipelines['maghreb-europe-gas-pipeline-dz'],
    'progress-urengoy-uzhhorod': shippedGas.pipelines['progress-urengoy-uzhhorod'],
    'progress-gas-pipeline-ru': shippedGas.pipelines['progress-gas-pipeline-ru'],
    'brotherhood-soyuz': shippedGas.pipelines['brotherhood-soyuz'],
    'urengoy-pomary-uzhgorod-gas-pipeline-ru': shippedGas.pipelines['urengoy-pomary-uzhgorod-gas-pipeline-ru'],
    'yamal-europe': shippedGas.pipelines['yamal-europe'],
    'bovanenkovo-ukhta-gas-pipeline-pipeline-1-ru': shippedGas.pipelines['bovanenkovo-ukhta-gas-pipeline-pipeline-1-ru'],
  },
  classifierVersion: 'v1',
  updatedAt: '2026-12-05T00:00:00Z',
};

const oilFixture = {
  pipelines: {
    'btc': shippedOil.pipelines['btc'],
    'baku-tbilisi-ceyhan-pipeline-az': shippedOil.pipelines['baku-tbilisi-ceyhan-pipeline-az'],
    'druzhba-north': shippedOil.pipelines['druzhba-north'],
    'druzhba-oil-pipeline-mozyr-brest-oil-pipeline-by': shippedOil.pipelines['druzhba-oil-pipeline-mozyr-brest-oil-pipeline-by'],
  },
  classifierVersion: 'v1',
  updatedAt: '2026-12-05T00:00:00Z',
};

const panels: PipelineStatusPanel[] = [];

beforeAll(async () => {
  await initTestI18n();
});

beforeEach(() => {
  resetPipelines();
  resetStorage();
  resetShortages();
  document.body.replaceChildren();
  setPipelineBootstrap((key) => (key === 'pipelinesGas' ? gasFixture : key === 'pipelinesOil' ? oilFixture : undefined));
  setPipelineLoader(async (key) => (key === 'pipelinesGas' ? gasFixture : key === 'pipelinesOil' ? oilFixture : undefined));
  setStorageBootstrap(() => ({ facilities: {} }));
  setStorageLoader(async () => ({ facilities: {} }));
  setShortageBootstrap(() => ({ shortages: {} }));
});

afterEach(() => {
  for (const panel of panels.splice(0)) panel.destroy();
  document.body.replaceChildren();
  resetPipelines();
  resetStorage();
  resetShortages();
});

async function settle() {
  await vi.dynamicImportSettled();
  await new Promise((resolve) => setTimeout(resolve, 25));
}

async function waitForRows(element: HTMLElement, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (element.querySelectorAll('tr.pp-row').length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for pipeline rows to render`);
}

describe('pipeline UI consumers exclude whole-pipeline GEM copies (#12313)', () => {
  it('PipelineStatusPanel omits whole-pipeline GEM copies on bootstrap paint while keeping curated rows and multi-project sections', async () => {
    const panel = new PipelineStatusPanel();
    panels.push(panel);
    document.body.append(panel.getElement());
    panel.notifyConnected();
    await panel.fetchData();
    await waitForRows(panel.getElement());

    const rowIds = [...panel.getElement().querySelectorAll<HTMLTableRowElement>('tr.pp-row')]
      .map((row) => row.dataset.pipelineId);

    expect(rowIds).not.toContain('maghreb-europe-gas-pipeline-dz');
    expect(rowIds).not.toContain('progress-gas-pipeline-ru');
    expect(rowIds).not.toContain('urengoy-pomary-uzhgorod-gas-pipeline-ru');
    expect(rowIds).not.toContain('baku-tbilisi-ceyhan-pipeline-az');

    expect(rowIds).toContain('meg-maghreb-europe');
    expect(rowIds).toContain('progress-urengoy-uzhhorod');
    expect(rowIds).toContain('brotherhood-soyuz');
    expect(rowIds).toContain('btc');
    expect(rowIds).toContain('bovanenkovo-ukhta-gas-pipeline-pipeline-1-ru');
    expect(rowIds).toContain('druzhba-oil-pipeline-mozyr-brest-oil-pipeline-by');

    // presentCountryDetail shares the same bootstrap filter, so a shadowed
    // GEM copy whose country list includes PT cannot be opened for PT either.
    await expect(panel.presentCountryDetail('PT', 'maghreb-europe-gas-pipeline-dz'))
      .rejects.toThrow('Pipeline is not in this country.');
  });

  it('CountryDeepDivePanel omits whole-pipeline GEM copies before country filtering (no DZ double-count, no PT leak)', async () => {
    const makeCountryFixture = (code: string) => {
      const panel = Object.create(CountryDeepDivePanel.prototype) as CountryDeepDivePanel;
      const body = document.createElement('div');
      const controller = new AbortController();
      Reflect.set(panel, 'energyBody', body);
      Reflect.set(panel, 'currentCode', code);
      Reflect.set(panel, 'abortController', controller);
      Reflect.set(panel, 'atlasRevision', 0);
      Reflect.set(panel, 'source', { mode: 'website', supply: { listEnergyDisruptions: async () => ({ events: [] }) } });
      return { body, render: () => Reflect.get(panel, 'renderAtlasExposure').call(panel) };
    };

    const dz = makeCountryFixture('DZ');
    dz.render();
    await settle();
    const dzButtons = [...dz.body.querySelectorAll('button')].map((b) => b.textContent);
    expect(dzButtons).toEqual(['Maghreb–Europe Gas Pipeline (GME)']);
    expect(dz.body.textContent).toContain('1 pipeline');

    const pt = makeCountryFixture('PT');
    pt.render();
    await settle();
    expect(pt.body.querySelectorAll('button')).toHaveLength(0);
  });
});
