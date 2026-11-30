import {
  ValidationError,
  type InvestigationsServiceHandler,
  type ServerContext,
  type VoteInvestigationRequest,
  type VoteInvestigationResponse,
} from '../../../../src/generated/server/worldmonitor/investigations/v1/service_server';
import { setCachedJson } from '../../../_shared/redis';
import {
  INVESTIGATIONS_TALLIES_KEY_PREFIX,
  INVESTIGATIONS_TALLIES_TTL_SECONDS,
  VOTER_KIND_HEADER,
  assertValidInvestigationId,
  callConvexInvestigationAction,
  isVerifiedInternalMcpRequest,
  normalizeOptionalClientRequestId,
  normalizeOptionalReasonCode,
  projectVoteTallies,
  requireTrustedUserId,
  throwInvestigationActionError,
} from '../../../_shared/investigations-client';

export const voteInvestigation: InvestigationsServiceHandler['voteInvestigation'] = async (
  ctx: ServerContext,
  req: VoteInvestigationRequest,
): Promise<VoteInvestigationResponse> => {
  const userId = requireTrustedUserId(ctx);
  const investigationId = assertValidInvestigationId(req.investigationId);
  const verdict = typeof req.verdict === 'string' ? req.verdict.trim().toLowerCase() : '';
  if (verdict !== 'signal' && verdict !== 'slop') {
    throw new ValidationError([
      { field: 'verdict', description: 'verdict must be "signal" or "slop"' },
    ]);
  }
  const reasonCode = normalizeOptionalReasonCode(req.reasonCode);
  const clientRequestId = normalizeOptionalClientRequestId(req.clientRequestId) || crypto.randomUUID();
  // Hosted MCP always votes as 'agent'. Browser callers default to 'human' and
  // may only self-identify downward as 'agent' (e.g. WebMCP browser tools) so
  // an agent vote never overwrites the account owner's human vote row.
  const requestedAgentKind = ctx.request.headers.get(VOTER_KIND_HEADER)?.trim().toLowerCase() === 'agent';
  const voterKind = isVerifiedInternalMcpRequest(ctx.request) || requestedAgentKind ? 'agent' : 'human';

  const result = await callConvexInvestigationAction({
    action: 'vote',
    userId,
    investigationId,
    voterKind,
    verdict,
    ...(reasonCode ? { reasonCode } : {}),
    clientRequestId,
  });

  if (!result.ok) {
    throwInvestigationActionError(result);
  }

  const tallies = projectVoteTallies(result.data.tallies) ?? {
    humanSignal: 0,
    humanSlop: 0,
    agentSignal: 0,
    agentSlop: 0,
  };
  await setCachedJson(
    `${INVESTIGATIONS_TALLIES_KEY_PREFIX}${investigationId}`,
    tallies,
    INVESTIGATIONS_TALLIES_TTL_SECONDS,
  ).catch(() => false);

  return {
    investigationId,
    verdict: typeof result.data.verdict === 'string' ? result.data.verdict : verdict,
    voterKind: typeof result.data.voterKind === 'string' ? result.data.voterKind : voterKind,
    tallies,
    idempotent: result.data.idempotent === true,
  };
};
