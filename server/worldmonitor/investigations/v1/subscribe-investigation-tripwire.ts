import type {
  InvestigationsServiceHandler,
  ServerContext,
  SubscribeInvestigationTripwireRequest,
  SubscribeInvestigationTripwireResponse,
} from '../../../../src/generated/server/worldmonitor/investigations/v1/service_server';
import { INVESTIGATION_SUBSCRIPTION_CAP } from '../../../../shared/investigation-domain';
import {
  assertValidInvestigationId,
  callConvexInvestigationAction,
  normalizeOptionalClientRequestId,
  requireTrustedUserId,
  throwInvestigationActionError,
} from '../../../_shared/investigations-client';

export const subscribeInvestigationTripwire: InvestigationsServiceHandler['subscribeInvestigationTripwire'] = async (
  ctx: ServerContext,
  req: SubscribeInvestigationTripwireRequest,
): Promise<SubscribeInvestigationTripwireResponse> => {
  const userId = requireTrustedUserId(ctx);
  const investigationId = assertValidInvestigationId(req.investigationId);
  const clientRequestId = normalizeOptionalClientRequestId(req.clientRequestId);
  const action = req.subscribed ? 'subscribe_tripwire' : 'unsubscribe_tripwire';

  const result = await callConvexInvestigationAction({
    action,
    userId,
    investigationId,
    ...(clientRequestId ? { clientRequestId } : {}),
  });

  if (!result.ok) {
    throwInvestigationActionError(result);
  }

  return {
    investigationId,
    subscribed: result.data.subscribed === true,
    activeSubscriptionCount:
      typeof result.data.activeSubscriptionCount === 'number' && Number.isFinite(result.data.activeSubscriptionCount)
        ? Math.max(0, Math.trunc(result.data.activeSubscriptionCount))
        : 0,
    maxSubscriptions:
      typeof result.data.maxSubscriptions === 'number' && Number.isFinite(result.data.maxSubscriptions)
        ? Math.max(1, Math.trunc(result.data.maxSubscriptions))
        : INVESTIGATION_SUBSCRIPTION_CAP,
    idempotent: result.data.idempotent === true,
  };
};
