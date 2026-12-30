import type { InfrastructureServiceHandler } from '../../../../src/generated/server/worldmonitor/infrastructure/v1/service_server';

import { getCableHealth } from './get-cable-health';
import { listInternetConnectivity } from './list-internet-connectivity';
import { listInternetDdosAttacks } from './list-ddos-attacks';
import { listInternetOutages } from './list-internet-outages';
import { listInternetTrafficAnomalies } from './list-traffic-anomalies';
import { listServiceStatuses } from './list-service-statuses';
import { getTemporalBaseline } from './get-temporal-baseline';
import { recordBaselineSnapshot } from './record-baseline-snapshot';
import { listTemporalAnomalies } from './list-temporal-anomalies';
import { getIpGeo } from './get-ip-geo';
import { reverseGeocode } from './reverse-geocode';
import { searchPlace } from './search-place';
import { getBootstrapData } from './get-bootstrap-data';

export const infrastructureHandler: InfrastructureServiceHandler = {
  getCableHealth,
  listInternetConnectivity,
  listInternetDdosAttacks,
  listInternetOutages,
  listInternetTrafficAnomalies,
  listServiceStatuses,
  getTemporalBaseline,
  recordBaselineSnapshot,
  listTemporalAnomalies,
  getIpGeo,
  reverseGeocode,
  searchPlace,
  getBootstrapData,
};
