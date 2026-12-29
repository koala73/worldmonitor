import { ensureHydrated, getHydratedData } from '@/services/bootstrap';
import {
  createHydratedRegistryStore,
  type BootstrapReader,
  type OnDemandLoader,
} from './create-hydrated-registry-store';

export interface RawPipelineRegistry {
  pipelines?: Record<string, unknown>;
  classifierVersion?: string;
  updatedAt?: string;
}

function defaultBootstrapReader(key: string): unknown {
  if (key === 'pipelinesGas') return getHydratedData('pipelinesGas');
  if (key === 'pipelinesOil') return getHydratedData('pipelinesOil');
  return getHydratedData(key);
}

function defaultOnDemandLoader(key: string): Promise<unknown | undefined> {
  if (key === 'pipelinesGas') return ensureHydrated('pipelinesGas');
  if (key === 'pipelinesOil') return ensureHydrated('pipelinesOil');
  return ensureHydrated(key);
}

const store = createHydratedRegistryStore<'gas' | 'oil', RawPipelineRegistry>({
  keys: { gas: 'pipelinesGas', oil: 'pipelinesOil' },
  defaultBootstrapReader,
  defaultOnDemandLoader,
});

export const getCachedPipelineRegistries = store.getCached;
export const ensurePipelineRegistriesHydrated = store.ensureHydrated;
export const setCachedPipelineRegistries = store.setFromRpc;
export const __resetPipelineRegistryStoreForTests = store.resetForTests;
export const __setBootstrapReaderForTests = (fn: BootstrapReader): void => store.setBootstrapReaderForTests(fn);
export const __setOnDemandLoaderForTests = (fn: OnDemandLoader): void => store.setOnDemandLoaderForTests(fn);
