import type {
  InvestigationsServiceHandler,
  PinInvestigationRequest,
  PinInvestigationResponse,
  ServerContext,
} from '../../../../src/generated/server/worldmonitor/investigations/v1/service_server';
import {
  assertValidInvestigationId,
  callConvexInvestigationAction,
  normalizeOptionalClientRequestId,
  normalizePreferenceVariant,
  requireTrustedUserId,
  throwInvestigationActionError,
} from '../../../_shared/investigations-client';

export const pinInvestigation: InvestigationsServiceHandler['pinInvestigation'] = async (
  ctx: ServerContext,
  req: PinInvestigationRequest,
): Promise<PinInvestigationResponse> => {
  const userId = requireTrustedUserId(ctx);
  const investigationId = assertValidInvestigationId(req.investigationId);
  const variant = normalizePreferenceVariant(req.variant);
  const clientRequestId = normalizeOptionalClientRequestId(req.clientRequestId);

  const result = await callConvexInvestigationAction({
    action: 'pin',
    userId,
    investigationId,
    pinned: req.pinned === true,
    variant,
    ...(clientRequestId ? { clientRequestId } : {}),
  });

  if (!result.ok) {
    throwInvestigationActionError(result);
  }

  const pinnedInvestigationIds = Array.isArray(result.data.pinnedInvestigationIds)
    ? result.data.pinnedInvestigationIds.filter((id): id is string => typeof id === 'string')
    : [];

  return {
    investigationId,
    pinned: result.data.pinned === true,
    pinnedInvestigationIds,
    idempotent: result.data.idempotent === true,
  };
};
