import { wgiUpstreamIndicatorId } from '../scripts/shared/wgi-source-provenance.js';

const WORLD_BANK_WGI_API_PREFIX = 'https://api.worldbank.org/v2/country/all/indicator/';

export { wgiUpstreamIndicatorId };

export function wgiObservationSource(storedKey) {
  return {
    providerName: 'World Bank Open Data',
    sourceUrl: `${WORLD_BANK_WGI_API_PREFIX}${wgiUpstreamIndicatorId(storedKey)}`,
  };
}
