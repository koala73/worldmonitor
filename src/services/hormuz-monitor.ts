import { getRpcBaseUrl } from '@/services/rpc-client';
import { SupplyChainServiceClient } from '@/services/generated-rpc-clients';
import type {
  FujairahCall,
  GetHormuzMonitorResponse,
  GulfStsTransfer,
  StraitCrossing,
} from '@/generated/client/worldmonitor/supply_chain/v1/service_client';

const client = new SupplyChainServiceClient(getRpcBaseUrl(), {
  fetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args),
});

export interface HormuzBypassMarker {
  kind: 'fujairah' | 'sts';
  lat: number;
  lon: number;
  title: string;
  subtitle: string;
  barrels: number;
  durationHours: number;
  sanctioned: boolean;
  status: string;
  closestKm?: number;
  dwt?: number;
}

export type { FujairahCall, GetHormuzMonitorResponse, GulfStsTransfer, StraitCrossing };

export async function fetchHormuzMonitor(
  opts?: { signal?: AbortSignal },
): Promise<GetHormuzMonitorResponse> {
  return client.getHormuzMonitor({}, opts?.signal ? { signal: opts.signal } : undefined);
}

export function buildHormuzBypassMarkers(resp: GetHormuzMonitorResponse): HormuzBypassMarker[] {
  const markers: HormuzBypassMarker[] = [];

  for (const call of resp.calls ?? []) {
    if (!Number.isFinite(call.lat) || !Number.isFinite(call.lon)) continue;
    markers.push({
      kind: 'fujairah',
      lat: call.lat,
      lon: call.lon,
      title: call.vesselName || 'Fujairah Tanker',
      subtitle: [call.flag, call.dwt > 0 ? `${Math.round(call.dwt / 1000)}k DWT` : ''].filter(Boolean).join(' · '),
      barrels: call.estBarrels,
      durationHours: call.durationHours,
      sanctioned: call.sanctioned,
      status: call.status || 'loading',
      dwt: call.dwt,
    });
  }

  for (const sts of resp.stsTransfers ?? []) {
    if (!Number.isFinite(sts.lat) || !Number.isFinite(sts.lon)) continue;
    const pairTitle = sts.vesselBName && sts.vesselBName !== 'Unknown'
      ? `${sts.vesselAName} ↔ ${sts.vesselBName}`
      : sts.vesselAName || 'Gulf of Oman STS';
    const flags = [sts.vesselAFlag, sts.vesselBFlag].filter(Boolean).join(' / ');
    markers.push({
      kind: 'sts',
      lat: sts.lat,
      lon: sts.lon,
      title: pairTitle,
      subtitle: flags || 'Gulf of Oman STS',
      barrels: sts.estBarrels,
      durationHours: sts.durationHours,
      sanctioned: sts.sanctioned,
      status: sts.status || 'transfer',
      closestKm: sts.closestKm,
    });
  }

  return markers;
}
