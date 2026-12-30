const WORLD_BANK_WGI_API_PREFIX = 'https://api.worldbank.org/v2/country/all/indicator/';

/** Producer-owned WGI request mapping for the scripts-rooted Railway image. */
export function wgiUpstreamIndicatorId(storedKey) {
  return `GOV_WGI_${storedKey}`;
}

export function wgiObservationSource(storedKey) {
  return {
    providerName: 'World Bank Open Data',
    sourceUrl: `${WORLD_BANK_WGI_API_PREFIX}${wgiUpstreamIndicatorId(storedKey)}`,
  };
}
