export interface ChokepointLiveMonitorView {
  in24h: number;
  out24h: number;
  oil7d: number;
  bypass7d: number;
  darkOut: number;
}

export interface ChokepointStatusView {
  disruptionScore: string;
  status: string;
  congestion: string | null;
  navigationalWarnings: string | null;
  aisDisruptions: string | null;
  description: string | null;
  officialLatestDate: string | null;
  officialLatestTotal: number | null;
  officialAvg7d: number | null;
  baselineAvgDaily: number | null;
  baselineFrom: string | null;
  baselineTo: string | null;
  weekMovement: string | null;
  fetchedAt: number;
  partial: boolean;
  liveMonitor?: ChokepointLiveMonitorView;
}

export function chokepointStatusViewModel(
  payload: unknown,
  chokepointId: string,
  now?: number,
): ChokepointStatusView;

export const TRAFFIC_STATUS_BANDS: readonly { readonly below: number; readonly label: string }[];
export const CHOKEPOINT_SCORE_BANDS: readonly { readonly below: number; readonly label: string }[];

export function trafficStatusLabel(baselineShare: string | null | undefined): string | null;
