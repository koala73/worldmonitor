export const config = { runtime: 'edge' };

import { createDomainGateway, serverOptions } from '../../../server/gateway';
import { createInvestigationsServiceRoutes } from '../../../src/generated/server/worldmonitor/investigations/v1/service_server';
import { investigationsHandler } from '../../../server/worldmonitor/investigations/v1/handler';

export default createDomainGateway(
  createInvestigationsServiceRoutes(investigationsHandler, serverOptions),
);
