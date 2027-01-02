import type {
  ServerContext,
  GetCountryEnergyProfileRequest,
  GetCountryEnergyProfileResponse,
} from '../../../../src/generated/server/worldmonitor/intelligence/v1/service_server';
import { ApiError } from '../../../../src/generated/server/worldmonitor/intelligence/v1/service_server';
import jodiMeasurementFields from '../../../../scripts/shared/jodi-measurement-fields.json';

import { getRawJson } from '../../../_shared/redis';
import { markNoCacheResponse, setResponseHeader } from '../../../_shared/response-headers';
import { ENERGY_SPINE_KEY_PREFIX, EMBER_ELECTRICITY_KEY_PREFIX, SPR_POLICIES_KEY } from '../../../_shared/cache-keys';
import { readRegionalEnergyFeeds } from './_regional-energy-feeds';
import {
  resolveEnergyImportDependency,
  UNAVAILABLE_ENERGY_IMPORT_DEPENDENCY,
  type ResolvedEnergyImportDependency,
} from './_energy-import-dependency';

interface OwidMix {
  year?: number | null;
  coalShare?: number | null;
  gasShare?: number | null;
  oilShare?: number | null;
  nuclearShare?: number | null;
  renewShare?: number | null;
  windShare?: number | null;
  solarShare?: number | null;
  hydroShare?: number | null;
}

interface GasStorage {
  fillPct?: number | null;
  fillPctChange1d?: number | null;
  trend?: string | null;
  date?: string | null;
}

interface ElectricityEntry {
  priceMwhEur?: number | null;
  source?: string | null;
  date?: string | null;
}

interface JodiProduct {
  demandKbd?: number | null;
  importsKbd?: number | null;
}

interface JodiOil {
  dataMonth?: string | null;
  gasoline?: JodiProduct | null;
  diesel?: JodiProduct | null;
  jet?: JodiProduct | null;
  lpg?: JodiProduct | null;
  crude?: { importsKbd?: number | null } | null;
}

interface JodiGas {
  dataMonth?: string | null;
  totalDemandTj?: number | null;
  lngImportsTj?: number | null;
  pipeImportsTj?: number | null;
  lngShareOfImports?: number | null;
}

interface IeaStocks {
  dataMonth?: string | null;
  daysOfCover?: number | null;
  netExporter?: boolean | null;
  belowObligation?: boolean | null;
  anomaly?: boolean | null;
}

interface EnergySpine {
  countryCode?: string;
  updatedAt?: string;
  sources?: {
    mixYear?: number | null;
    jodiOilMonth?: string | null;
    jodiGasMonth?: string | null;
    ieaStocksMonth?: string | null;
    emberMonth?: string | null;
  };
  coverage?: {
    hasMix?: boolean;
    hasJodiOil?: boolean;
    hasJodiGas?: boolean;
    hasIeaStocks?: boolean;
  };
  oil?: {
    crudeImportsKbd?: number | null;
    gasolineDemandKbd?: number | null;
    gasolineImportsKbd?: number | null;
    dieselDemandKbd?: number | null;
    dieselImportsKbd?: number | null;
    jetDemandKbd?: number | null;
    jetImportsKbd?: number | null;
    lpgDemandKbd?: number | null;
    lpgImportsKbd?: number | null;
    daysOfCover?: number;
    netExporter?: boolean;
    belowObligation?: boolean;
  };
  gas?: {
    lngImportsTj?: number | null;
    pipeImportsTj?: number | null;
    totalDemandTj?: number | null;
    lngShareOfImports?: number | null;
  };
  mix?: {
    coalShare?: number;
    gasShare?: number;
    oilShare?: number;
    nuclearShare?: number;
    renewShare?: number;
    windShare?: number;
    solarShare?: number;
    hydroShare?: number;
  };
  electricity?: {
    fossilShare?: number | null;
    renewShare?: number | null;
    nuclearShare?: number | null;
    coalShare?: number | null;
    gasShare?: number | null;
    demandTwh?: number | null;
    dataMonth?: string | null;
  } | null;
}

const EMPTY: GetCountryEnergyProfileResponse = {
  mixAvailable: false,
  mixYear: 0,
  coalShare: 0,
  gasShare: 0,
  oilShare: 0,
  nuclearShare: 0,
  renewShare: 0,
  windShare: 0,
  solarShare: 0,
  hydroShare: 0,
  importShare: 0,
  importShareAvailable: false,
  importShareYear: 0,
  importShareSource: '',
  gasStorageAvailable: false,
  gasStorageFillPct: 0,
  gasStorageChange1d: 0,
  gasStorageTrend: '',
  gasStorageDate: '',
  electricityAvailable: false,
  electricityPriceMwh: 0,
  electricitySource: '',
  electricityDate: '',
  jodiOilAvailable: false,
  jodiOilDataMonth: '',
  gasolineDemandKbd: 0,
  gasolineImportsKbd: 0,
  dieselDemandKbd: 0,
  dieselImportsKbd: 0,
  jetDemandKbd: 0,
  jetImportsKbd: 0,
  lpgDemandKbd: 0,
  lpgImportsKbd: 0,
  crudeImportsKbd: 0,
  jodiGasAvailable: false,
  jodiGasDataMonth: '',
  gasTotalDemandTj: 0,
  gasLngImportsTj: 0,
  gasPipeImportsTj: 0,
  gasLngShare: 0,
  ieaStocksAvailable: false,
  ieaStocksDataMonth: '',
  ieaDaysOfCover: 0,
  ieaNetExporter: false,
  ieaBelowObligation: false,
  emberFossilShare: 0,
  emberRenewShare: 0,
  emberNuclearShare: 0,
  emberCoalShare: 0,
  emberGasShare: 0,
  emberDemandTwh: 0,
  emberDataMonth: '',
  emberAvailable: false,
  sprRegime: 'unknown',
  sprCapacityMb: 0,
  sprOperator: '',
  sprIeaMember: false,
  sprStockholdingModel: '',
  sprNote: '',
  sprSource: '',
  sprAsOf: '',
  sprAvailable: false,
  jodiOilObservedMeasurements: [],
  jodiGasObservedMeasurements: [],
  regionalEnergyFeeds: [],
};

function n(v: number | null | undefined): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function s(v: string | null | undefined): string {
  return typeof v === 'string' ? v : '';
}

function readPath(value: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((current, part) => {
    if (current == null || typeof current !== 'object') return undefined;
    return (current as Record<string, unknown>)[part];
  }, value);
}

function observedMeasurementPaths(value: unknown, paths: readonly string[]): string[] {
  return paths.filter((path) => {
    const measurement = readPath(value, path);
    return typeof measurement === 'number' && Number.isFinite(measurement);
  });
}

export function hasJodiOilMeasurements(jodiOil: JodiOil | null): boolean {
  return getObservedJodiOilMeasurements(jodiOil).length > 0;
}

export function hasJodiGasMeasurements(jodiGas: JodiGas | null): boolean {
  return getObservedJodiGasMeasurements(jodiGas).length > 0;
}

export function getObservedJodiOilMeasurements(jodiOil: JodiOil | null): string[] {
  return jodiOil == null ? [] : observedMeasurementPaths(jodiOil, jodiMeasurementFields.oil);
}

export function getObservedJodiGasMeasurements(jodiGas: JodiGas | null): string[] {
  return jodiGas == null ? [] : observedMeasurementPaths(jodiGas, jodiMeasurementFields.gas);
}

function flattenMeasurementPath(path: string): string {
  const [head = '', ...tail] = path.split('.');
  return head + tail.map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join('');
}

function observedSpineMeasurementPaths(value: unknown, paths: readonly string[]): string[] {
  if (value == null || typeof value !== 'object') return [];
  const record = value as Record<string, unknown>;
  return paths.filter((path) => {
    const measurement = record[flattenMeasurementPath(path)];
    return typeof measurement === 'number' && Number.isFinite(measurement);
  });
}

interface SprPolicy {
  regime?: string;
  operator?: string;
  capacityMb?: number;
  ieaMember?: boolean;
  stockholdingModel?: string;
  note?: string;
  source?: string;
  asOf?: string;
}

interface SprRegistry {
  policies?: Record<string, SprPolicy>;
}

interface EmberData {
  fossilShare?: number | null;
  renewShare?: number | null;
  nuclearShare?: number | null;
  coalShare?: number | null;
  gasShare?: number | null;
  demandTwh?: number | null;
  dataMonth?: string | null;
  [key: string]: unknown;
}

function buildSprFields(sprPolicy: SprPolicy | null | undefined): Pick<
  GetCountryEnergyProfileResponse,
  'sprRegime' | 'sprCapacityMb' | 'sprOperator' | 'sprIeaMember' | 'sprStockholdingModel' | 'sprNote' | 'sprSource' | 'sprAsOf' | 'sprAvailable'
> {
  if (!sprPolicy) {
    return {
      sprRegime: 'unknown', sprCapacityMb: 0, sprOperator: '', sprIeaMember: false,
      sprStockholdingModel: '', sprNote: '', sprSource: '', sprAsOf: '', sprAvailable: false,
    };
  }
  return {
    sprRegime: s(sprPolicy.regime) || 'unknown',
    sprCapacityMb: n(sprPolicy.capacityMb),
    sprOperator: s(sprPolicy.operator),
    sprIeaMember: sprPolicy.ieaMember === true,
    sprStockholdingModel: s(sprPolicy.stockholdingModel),
    sprNote: s(sprPolicy.note),
    sprSource: s(sprPolicy.source),
    sprAsOf: s(sprPolicy.asOf),
    sprAvailable: true,
  };
}

function buildImportDependencyFields(
  dependency: ResolvedEnergyImportDependency,
): Pick<
  GetCountryEnergyProfileResponse,
  'importShare' | 'importShareAvailable' | 'importShareYear' | 'importShareSource'
> {
  return {
    importShare: dependency.value,
    importShareAvailable: dependency.available,
    importShareYear: dependency.year,
    importShareSource: dependency.source,
  };
}

function hasValidEmber(ember: EmberData | null | undefined): ember is EmberData {
  return ember != null && typeof ember.fossilShare === 'number' && Number.isFinite(ember.fossilShare);
}

function buildEmberFields(
  spineElectricity: EmberData | null | undefined,
  spineEmberMonth: string | null | undefined,
  emberData: EmberData | null | undefined,
): Pick<
  GetCountryEnergyProfileResponse,
  | 'emberFossilShare'
  | 'emberRenewShare'
  | 'emberNuclearShare'
  | 'emberCoalShare'
  | 'emberGasShare'
  | 'emberDemandTwh'
  | 'emberDataMonth'
  | 'emberAvailable'
> {
  const validSpine = hasValidEmber(spineElectricity) ? spineElectricity : null;
  const validDirect = validSpine == null && hasValidEmber(emberData) ? emberData : null;
  const resolved = validSpine ?? validDirect;
  if (!resolved) {
    return {
      emberFossilShare: 0,
      emberRenewShare: 0,
      emberNuclearShare: 0,
      emberCoalShare: 0,
      emberGasShare: 0,
      emberDemandTwh: 0,
      emberDataMonth: '',
      emberAvailable: false,
    };
  }
  return {
    emberFossilShare: n(resolved.fossilShare),
    emberRenewShare: n(resolved.renewShare),
    emberNuclearShare: n(resolved.nuclearShare),
    emberCoalShare: n(resolved.coalShare),
    emberGasShare: n(resolved.gasShare),
    emberDemandTwh: n(resolved.demandTwh),
    emberDataMonth: validSpine != null
      ? s(validSpine.dataMonth).trim() || s(spineEmberMonth).trim()
      : s(validDirect?.dataMonth).trim(),
    emberAvailable: true,
  };
}

export function buildResponseFromSpine(
  spine: EnergySpine,
  gasStorage: GasStorage | null,
  electricity: ElectricityEntry | null,
  emberData: EmberData | null,
  sprPolicy: SprPolicy | null | undefined,
  importDependency: ResolvedEnergyImportDependency = UNAVAILABLE_ENERGY_IMPORT_DEPENDENCY,
): GetCountryEnergyProfileResponse {
  const cov = spine.coverage ?? {};
  const src = spine.sources ?? {};
  const oil = spine.oil ?? {};
  const gas = spine.gas ?? {};
  const mix = spine.mix ?? {};

  const electricityAvailable = electricity != null && electricity.priceMwhEur != null;

  return {
    regionalEnergyFeeds: [],
    mixAvailable: cov.hasMix === true,
    mixYear: n(src.mixYear),
    coalShare: n(mix.coalShare),
    gasShare: n(mix.gasShare),
    oilShare: n(mix.oilShare),
    nuclearShare: n(mix.nuclearShare),
    renewShare: n(mix.renewShare),
    windShare: n(mix.windShare),
    solarShare: n(mix.solarShare),
    hydroShare: n(mix.hydroShare),
    ...buildImportDependencyFields(importDependency),

    gasStorageAvailable: gasStorage != null,
    gasStorageFillPct: n(gasStorage?.fillPct),
    gasStorageChange1d: n(gasStorage?.fillPctChange1d),
    gasStorageTrend: s(gasStorage?.trend),
    gasStorageDate: s(gasStorage?.date),

    electricityAvailable,
    electricityPriceMwh: n(electricity?.priceMwhEur),
    electricitySource: electricityAvailable ? s(electricity?.source) : '',
    electricityDate: electricityAvailable ? s(electricity?.date) : '',

    jodiOilAvailable: cov.hasJodiOil === true,
    jodiOilDataMonth: s(src.jodiOilMonth),
    gasolineDemandKbd: n(oil.gasolineDemandKbd),
    gasolineImportsKbd: n(oil.gasolineImportsKbd),
    dieselDemandKbd: n(oil.dieselDemandKbd),
    dieselImportsKbd: n(oil.dieselImportsKbd),
    jetDemandKbd: n(oil.jetDemandKbd),
    jetImportsKbd: n(oil.jetImportsKbd),
    lpgDemandKbd: n(oil.lpgDemandKbd),
    lpgImportsKbd: n(oil.lpgImportsKbd),
    crudeImportsKbd: n(oil.crudeImportsKbd),

    jodiGasAvailable: cov.hasJodiGas === true,
    jodiGasDataMonth: s(src.jodiGasMonth),
    gasTotalDemandTj: n(gas.totalDemandTj),
    gasLngImportsTj: n(gas.lngImportsTj),
    gasPipeImportsTj: n(gas.pipeImportsTj),
    gasLngShare: n(gas.lngShareOfImports != null ? gas.lngShareOfImports * 100 : null),
    jodiOilObservedMeasurements: observedSpineMeasurementPaths(oil, jodiMeasurementFields.oil),
    jodiGasObservedMeasurements: observedSpineMeasurementPaths(gas, jodiMeasurementFields.gas),

    ieaStocksAvailable: cov.hasIeaStocks === true,
    ieaStocksDataMonth: s(src.ieaStocksMonth),
    ieaDaysOfCover: n(oil.daysOfCover),
    ieaNetExporter: oil.netExporter === true,
    ieaBelowObligation: oil.belowObligation === true,

    ...buildEmberFields(spine.electricity, src.emberMonth, emberData),
    ...buildSprFields(sprPolicy),
  };
}

export async function getCountryEnergyProfile(
  ctx: ServerContext,
  req: GetCountryEnergyProfileRequest,
): Promise<GetCountryEnergyProfileResponse> {
  const code = req.countryCode?.trim().toUpperCase() ?? '';
  if (!code || code.length !== 2) return EMPTY;

  // A missing seed is valid partial coverage. A failed read cannot establish
  // absence and must not publish a successful profile with false availability.
  const readSeed = async <T>(key: string): Promise<T | null> => {
    try {
      return await getRawJson(key) as T | null;
    } catch {
      setResponseHeader(ctx.request, 'Cache-Control', 'no-store');
      throw new ApiError(503, 'Energy profile cache unavailable', '');
    }
  };

  // Always read gas-storage and electricity directly — both update sub-daily
  // (gas storage ~10:30 UTC, electricity ~14:00 UTC) while the spine seeds once
  // at 06:00 UTC. Serving them from the spine would return stale data for up to 8h.
  // The regional feeds read their own keys, so they join the same round trip.
  const [spine, gasStorage, electricity, sprRegistry, staticRecord, regionalEnergyFeeds] = await Promise.all([
    readSeed<EnergySpine>(`${ENERGY_SPINE_KEY_PREFIX}${code}`),
    readSeed<GasStorage>(`energy:gas-storage:v1:${code}`),
    readSeed<ElectricityEntry>(`energy:electricity:v1:${code}`),
    readSeed<SprRegistry>(SPR_POLICIES_KEY),
    readSeed<unknown>(`resilience:static:${code}`),
    readRegionalEnergyFeeds(code, getRawJson),
  ]);

  const sprPolicy = sprRegistry?.policies?.[code] ?? null;
  const importDependency = resolveEnergyImportDependency(staticRecord);
  if (regionalEnergyFeeds.some(feed => feed.status === 'error')) markNoCacheResponse(ctx.request);

  if (spine != null && typeof spine === 'object' && spine.coverage != null) {
    let emberFallback: EmberData | null = null;
    if (!hasValidEmber(spine.electricity)) {
      const directEmber = await readSeed<EmberData>(`${EMBER_ELECTRICITY_KEY_PREFIX}${code}`);
      if (directEmber && typeof directEmber === 'object') {
        emberFallback = directEmber as EmberData;
      }
    }
    return { ...buildResponseFromSpine(spine, gasStorage, electricity, emberFallback, sprPolicy, importDependency), regionalEnergyFeeds };
  }

  const [mix, jodiOil, jodiGas, ieaStocks, emberData] =
    await Promise.all([
      readSeed<OwidMix>(`energy:mix:v1:${code}`),
      readSeed<JodiOil>(`energy:jodi-oil:v1:${code}`),
      readSeed<JodiGas>(`energy:jodi-gas:v1:${code}`),
      readSeed<IeaStocks>(`energy:iea-oil-stocks:v1:${code}`),
      readSeed<EmberData>(`${EMBER_ELECTRICITY_KEY_PREFIX}${code}`),
    ]);

  const electricityAvailable = electricity != null && electricity.priceMwhEur != null;

  return {
    regionalEnergyFeeds,
    mixAvailable: mix != null,
    mixYear: n(mix?.year),
    coalShare: n(mix?.coalShare),
    gasShare: n(mix?.gasShare),
    oilShare: n(mix?.oilShare),
    nuclearShare: n(mix?.nuclearShare),
    renewShare: n(mix?.renewShare),
    windShare: n(mix?.windShare),
    solarShare: n(mix?.solarShare),
    hydroShare: n(mix?.hydroShare),
    ...buildImportDependencyFields(importDependency),

    gasStorageAvailable: gasStorage != null,
    gasStorageFillPct: n(gasStorage?.fillPct),
    gasStorageChange1d: n(gasStorage?.fillPctChange1d),
    gasStorageTrend: s(gasStorage?.trend),
    gasStorageDate: s(gasStorage?.date),

    electricityAvailable,
    electricityPriceMwh: n(electricity?.priceMwhEur),
    electricitySource: electricityAvailable ? s(electricity?.source) : '',
    electricityDate: electricityAvailable ? s(electricity?.date) : '',

    jodiOilAvailable: hasJodiOilMeasurements(jodiOil),
    jodiOilDataMonth: s(jodiOil?.dataMonth),
    gasolineDemandKbd: n(jodiOil?.gasoline?.demandKbd),
    gasolineImportsKbd: n(jodiOil?.gasoline?.importsKbd),
    dieselDemandKbd: n(jodiOil?.diesel?.demandKbd),
    dieselImportsKbd: n(jodiOil?.diesel?.importsKbd),
    jetDemandKbd: n(jodiOil?.jet?.demandKbd),
    jetImportsKbd: n(jodiOil?.jet?.importsKbd),
    lpgDemandKbd: n(jodiOil?.lpg?.demandKbd),
    lpgImportsKbd: n(jodiOil?.lpg?.importsKbd),
    crudeImportsKbd: n(jodiOil?.crude?.importsKbd),

    jodiGasAvailable: hasJodiGasMeasurements(jodiGas),
    jodiGasDataMonth: s(jodiGas?.dataMonth),
    gasTotalDemandTj: n(jodiGas?.totalDemandTj),
    gasLngImportsTj: n(jodiGas?.lngImportsTj),
    gasPipeImportsTj: n(jodiGas?.pipeImportsTj),
    gasLngShare: n(jodiGas?.lngShareOfImports != null ? jodiGas.lngShareOfImports * 100 : null),
    jodiOilObservedMeasurements: getObservedJodiOilMeasurements(jodiOil),
    jodiGasObservedMeasurements: getObservedJodiGasMeasurements(jodiGas),

    ieaStocksAvailable: ieaStocks != null && (ieaStocks.netExporter === true || (ieaStocks.daysOfCover != null && ieaStocks.anomaly !== true)),
    ieaStocksDataMonth: s(ieaStocks?.dataMonth),
    ieaDaysOfCover: n(ieaStocks?.daysOfCover),
    ieaNetExporter: ieaStocks?.netExporter === true,
    ieaBelowObligation: ieaStocks?.belowObligation === true,

    ...buildEmberFields(null, null, emberData),
    ...buildSprFields(sprPolicy),
  };
}
