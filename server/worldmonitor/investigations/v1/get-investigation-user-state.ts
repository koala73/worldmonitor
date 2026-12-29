import {
  ApiError,
  type GetInvestigationUserStateRequest,
  type GetInvestigationUserStateResponse,
  type InvestigationsServiceHandler,
  type ServerContext,
  type UserInvestigationVote,
} from '../../../../src/generated/server/worldmonitor/investigations/v1/service_server';
import { INVESTIGATION_SUBSCRIPTION_CAP } from '../../../../shared/investigation-domain';
import { isRecord } from '../../../_shared/cache-contract';
import {
  callConvexInvestigationAction,
  normalizePreferenceVariant,
  requireTrustedUserId,
} from '../../../_shared/investigations-client';

export const getInvestigationUserState: InvestigationsServiceHandler['getInvestigationUserState'] = async (
  ctx: ServerContext,
  req: GetInvestigationUserStateRequest,
): Promise<GetInvestigationUserStateResponse> => {
  const userId = requireTrustedUserId(ctx);
  const variant = normalizePreferenceVariant(req.variant);

  const result = await callConvexInvestigationAction({
    action: 'user_state',
    userId,
    variant,
  });

  if (!result.ok) {
    throw new ApiError(result.status, result.message, result.error);
  }

  const pinnedInvestigationIds = Array.isArray(result.data.pinnedInvestigationIds)
    ? result.data.pinnedInvestigationIds.filter((id): id is string => typeof id === 'string')
    : [];
  const subscribedInvestigationIds = Array.isArray(result.data.subscribedInvestigationIds)
    ? result.data.subscribedInvestigationIds.filter((id): id is string => typeof id === 'string')
    : [];
  const votes: UserInvestigationVote[] = [];
  if (Array.isArray(result.data.votes)) {
    for (const raw of result.data.votes) {
      if (!isRecord(raw) || typeof raw.investigationId !== 'string') continue;
      votes.push({
        investigationId: raw.investigationId,
        verdict: typeof raw.verdict === 'string' ? raw.verdict : '',
        voterKind: typeof raw.voterKind === 'string' ? raw.voterKind : 'human',
        updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
      });
    }
  }

  return {
    pinnedInvestigationIds,
    subscribedInvestigationIds,
    maxSubscriptions:
      typeof result.data.maxSubscriptions === 'number' && Number.isFinite(result.data.maxSubscriptions)
        ? Math.max(1, Math.trunc(result.data.maxSubscriptions))
        : INVESTIGATION_SUBSCRIPTION_CAP,
    votes,
  };
};
