export const config = { runtime: 'edge' };

import { createDomainGateway, serverOptions } from '../../../server/gateway';
import { createIncidentsServiceRoutes } from '../../../src/generated/server/worldmonitor/incidents/v1/service_server';
import { incidentsHandler } from '../../../server/worldmonitor/incidents/v1/handler';

export default createDomainGateway(
  createIncidentsServiceRoutes(incidentsHandler, serverOptions),
);
