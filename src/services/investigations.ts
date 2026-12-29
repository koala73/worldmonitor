import {
  InvestigationsServiceClient,
  type GetInvestigationResponse,
  type GetInvestigationUserStateResponse,
  type GetSensorHealthResponse,
  type InvestigationEvidenceItem,
  type InvestigationRecord,
  type InvestigationTripwireSummary,
  type InvestigationVoteTallies,
  type ListInvestigationsResponse,
  type ListZeroDaySensorsResponse,
  type PinInvestigationResponse,
  type SubscribeInvestigationTripwireResponse,
  type UserInvestigationVote,
  type VoteInvestigationResponse,
  type ZeroDaySensorSummary,
} from '@/generated/client/worldmonitor/investigations/v1/service_client';
import { getRpcBaseUrl } from '@/services/rpc-client';
import { premiumFetch } from '@/services/premium-fetch';
import { INVESTIGATION_SUBSCRIPTION_CAP } from '../../shared/investigation-domain';
import {
  INVESTIGATION_WAR_ROOM_PANEL_KEY,
  parseInvestigationIdParam,
  getActiveInvestigationSnapshot,
  setActiveInvestigationSnapshot,
  subscribeActiveInvestigation,
  type ActiveInvestigationSnapshot,
} from '@/services/investigation-state';

export type {
  ActiveInvestigationSnapshot,
  GetInvestigationResponse,
  GetInvestigationUserStateResponse,
  GetSensorHealthResponse,
  InvestigationEvidenceItem,
  InvestigationRecord,
  InvestigationTripwireSummary,
  InvestigationVoteTallies,
  ListInvestigationsResponse,
  ListZeroDaySensorsResponse,
  PinInvestigationResponse,
  SubscribeInvestigationTripwireResponse,
  UserInvestigationVote,
  VoteInvestigationResponse,
  ZeroDaySensorSummary,
};

export {
  INVESTIGATION_SUBSCRIPTION_CAP,
  INVESTIGATION_WAR_ROOM_PANEL_KEY,
  parseInvestigationIdParam,
  getActiveInvestigationSnapshot,
  setActiveInvestigationSnapshot,
  subscribeActiveInvestigation,
};

export interface InvestigationsCallOptions {
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export interface InvestigationsRpcClient {
  listInvestigations(req: { status: string; countryIso2: string; limit: number }, options?: InvestigationsCallOptions): Promise<ListInvestigationsResponse>;
  getInvestigation(req: { investigationId: string }, options?: InvestigationsCallOptions): Promise<GetInvestigationResponse>;
  listZeroDaySensors(req: { status: string; limit: number }, options?: InvestigationsCallOptions): Promise<ListZeroDaySensorsResponse>;
  getSensorHealth(req: { sensorId: string }, options?: InvestigationsCallOptions): Promise<GetSensorHealthResponse>;
  getInvestigationUserState(req: { variant: string }, options?: InvestigationsCallOptions): Promise<GetInvestigationUserStateResponse>;
  subscribeInvestigationTripwire(req: {
    investigationId: string;
    subscribed: boolean;
    clientRequestId: string;
  }, options?: InvestigationsCallOptions): Promise<SubscribeInvestigationTripwireResponse>;
  voteInvestigation(req: {
    investigationId: string;
    verdict: string;
    reasonCode: string;
    clientRequestId: string;
  }, options?: InvestigationsCallOptions): Promise<VoteInvestigationResponse>;
  pinInvestigation(req: {
    investigationId: string;
    pinned: boolean;
    variant: string;
    clientRequestId: string;
  }, options?: InvestigationsCallOptions): Promise<PinInvestigationResponse>;
}

let _client: InvestigationsRpcClient | null = null;

function getClient(): InvestigationsRpcClient {
  if (!_client) {
    _client = new InvestigationsServiceClient(getRpcBaseUrl(), { fetch: premiumFetch });
  }
  return _client;
}

function makeClientRequestId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export async function fetchInvestigationsList(
  params: { status?: string; countryIso2?: string; limit?: number } = {},
  client: InvestigationsRpcClient = getClient(),
): Promise<ListInvestigationsResponse> {
  return client.listInvestigations({
    status: params.status ?? '',
    countryIso2: params.countryIso2 ?? '',
    limit: params.limit ?? 25,
  });
}

export async function fetchInvestigationDetail(
  investigationId: string,
  client: InvestigationsRpcClient = getClient(),
): Promise<GetInvestigationResponse> {
  return client.getInvestigation({ investigationId });
}

export async function fetchZeroDaySensorsList(
  params: { status?: string; limit?: number } = {},
  client: InvestigationsRpcClient = getClient(),
): Promise<ListZeroDaySensorsResponse> {
  return client.listZeroDaySensors({
    status: params.status ?? '',
    limit: params.limit ?? 25,
  });
}

export async function fetchSensorHealth(
  sensorId: string,
  client: InvestigationsRpcClient = getClient(),
): Promise<GetSensorHealthResponse> {
  return client.getSensorHealth({ sensorId });
}

export async function fetchInvestigationUserState(
  variant = 'full',
  client: InvestigationsRpcClient = getClient(),
): Promise<GetInvestigationUserStateResponse> {
  return client.getInvestigationUserState({ variant });
}

export async function setInvestigationTripwireSubscription(
  investigationId: string,
  subscribed: boolean,
  clientRequestId?: string,
  client: InvestigationsRpcClient = getClient(),
  callOptions?: InvestigationsCallOptions,
): Promise<SubscribeInvestigationTripwireResponse> {
  const req = {
    investigationId,
    subscribed,
    clientRequestId: clientRequestId ?? makeClientRequestId('tripwire'),
  };
  return callOptions
    ? client.subscribeInvestigationTripwire(req, callOptions)
    : client.subscribeInvestigationTripwire(req);
}

export async function submitInvestigationVote(
  investigationId: string,
  verdict: 'signal' | 'slop',
  options: { reasonCode?: string; clientRequestId?: string; voterKind?: 'agent'; signal?: AbortSignal } = {},
  client: InvestigationsRpcClient = getClient(),
): Promise<VoteInvestigationResponse> {
  const req = {
    investigationId,
    verdict,
    reasonCode: options.reasonCode ?? '',
    clientRequestId: options.clientRequestId ?? makeClientRequestId('vote'),
  };
  const callOptions: InvestigationsCallOptions | undefined =
    options.voterKind === 'agent' || options.signal
      ? {
          ...(options.voterKind === 'agent' ? { headers: { 'X-WorldMonitor-Voter-Kind': 'agent' } } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        }
      : undefined;
  return callOptions
    ? client.voteInvestigation(req, callOptions)
    : client.voteInvestigation(req);
}

export async function setInvestigationPinned(
  investigationId: string,
  pinned: boolean,
  variant = 'full',
  clientRequestId?: string,
  client: InvestigationsRpcClient = getClient(),
  callOptions?: InvestigationsCallOptions,
): Promise<PinInvestigationResponse> {
  const req = {
    investigationId,
    pinned,
    variant,
    clientRequestId: clientRequestId ?? makeClientRequestId('pin'),
  };
  return callOptions
    ? client.pinInvestigation(req, callOptions)
    : client.pinInvestigation(req);
}
