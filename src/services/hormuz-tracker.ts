import { toApiUrl } from '@/services/runtime';

export interface HormuzSeries {
  date: string;
  value: number;
}

export interface HormuzChart {
  label: string;
  title: string;
  series: HormuzSeries[];
}

export interface HormuzLiveSummary {
  periodHours: number;
  totalCrossings: number;
  inbound: number;
  outbound: number;
  outboundIran: number;
  outboundOman: number;
  outboundUnidentified: number;
  inStrait: number;
  persianGulfShips: number;
  gulfOfOmanShips: number;
  totalShips: number;
  oilExportBarrels24h: number;
  oilExportCrudeBarrels24h: number;
  oilExportPetrochemBarrels24h: number;
}

export interface HormuzLiveFlows {
  strait24hMbd: number;
  strait7dAvgMbd: number;
  fujairah24hMbd: number;
  fujairah7dAvgMbd: number;
  stsExports24hMbd: number;
  stsExports7dAvgMbd: number;
  totalMeasured24hMbd: number;
  totalMeasured7dAvgMbd: number;
  prewarStraitMbd: number;
  prewarFujairahMbd: number;
  prewarTotalMbd: number;
  gas7dAvgKt: number;
  dryCargo24hKt: number;
  dryCargo7dAvgKt: number;
  dryCargoIn24hKt: number;
  dryCargoOut24hKt: number;
}

export interface HormuzLiveDaily {
  crossings: Array<{ date: string; inbound: number; outbound: number; inStrait: number }>;
  oil: Array<{ date: string; crudeBarrels: number; petrochemBarrels: number; totalBarrels: number; ships: number }>;
  gas: Array<{ date: string; tons: number; ships: number }>;
  dryCargo: Array<{ date: string; inTons: number; outTons: number; totalTons: number; ships: number }>;
  fujairah: Array<{ date: string; barrels: number; calls: number }>;
  stsExports: Array<{ date: string; barrels: number; transfers: number }>;
}

export interface HormuzLiveMonitor {
  fetchedAt: number;
  lastPoll: string | null;
  stale?: boolean;
  summary: HormuzLiveSummary;
  flows: HormuzLiveFlows;
  daily: HormuzLiveDaily;
  sanctionedCrossings24h: number | null;
  sanctionsSource: string | null;
  attribution: { source: string; url: string; license?: string };
}

export interface HormuzTrackerData {
  fetchedAt: number;
  updatedDate: string | null;
  title: string | null;
  summary: string | null;
  paragraphs: string[];
  status: 'closed' | 'disrupted' | 'restricted' | 'open';
  charts: HormuzChart[];
  attribution: { source: string; url: string };
  liveMonitor?: HormuzLiveMonitor;
}

export async function fetchHormuzTracker(): Promise<HormuzTrackerData | null> {
  try {
    const resp = await fetch(toApiUrl('/api/supply-chain/hormuz-tracker'), {
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) return null;
    const raw = (await resp.json()) as HormuzTrackerData;
    return raw.attribution ? raw : null;
  } catch {
    return null;
  }
}
