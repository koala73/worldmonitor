import { ensureHydrated, getHydratedData } from '@/services/bootstrap';
import {
  createHydratedRegistryStore,
  type BootstrapReader,
  type OnDemandLoader,
} from './create-hydrated-registry-store';

export interface RawStorageFacilityRegistry {
  facilities?: Record<string, unknown>;
  classifierVersion?: string;
  updatedAt?: string;
}

function defaultBootstrapReader(key: string): unknown {
  if (key === 'storageFacilities') return getHydratedData('storageFacilities');
  return getHydratedData(key);
}

function defaultOnDemandLoader(key: string): Promise<unknown | undefined> {
  if (key === 'storageFacilities') return ensureHydrated('storageFacilities');
  return ensureHydrated(key);
}

const store = createHydratedRegistryStore<'registry', RawStorageFacilityRegistry>({
  keys: { registry: 'storageFacilities' },
  defaultBootstrapReader,
  defaultOnDemandLoader,
});

export const getCachedStorageFacilityRegistry = store.getCached;
export const ensureStorageFacilityRegistryHydrated = store.ensureHydrated;
export function setCachedStorageFacilityRegistry(registry: RawStorageFacilityRegistry): void {
  store.setFromRpc({ registry });
}
export const __resetStorageFacilityRegistryStoreForTests = store.resetForTests;
export const __setBootstrapReaderForTests = (fn: BootstrapReader): void => store.setBootstrapReaderForTests(fn);
export const __setOnDemandLoaderForTests = (fn: OnDemandLoader): void => store.setOnDemandLoaderForTests(fn);
