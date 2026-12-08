import { SAFE_INVESTIGATION_ID_RE } from '../../shared/investigation-domain';

export const INVESTIGATION_WAR_ROOM_PANEL_KEY = 'investigation-war-room';

export function parseInvestigationIdParam(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw.trim().toLowerCase();
  return SAFE_INVESTIGATION_ID_RE.test(normalized) ? normalized : undefined;
}

export interface ActiveInvestigationSnapshot {
  investigationId: string;
  title: string;
  domain: string;
  status: string;
  countryIso2: string;
  region: string;
  thesisSummary: string;
  nullHypothesisSummary: string;
  forecastProbability: number;
  baseRateBaseline: number;
  tripwireCondition: string;
  tripwireDeadline: number;
  tripwireStatus: string;
  sensorStatus: string;
  sensorDomain: string;
  transient: boolean;
  pinned: boolean;
  following: boolean;
  updatedAt: number;
}

type SnapshotListener = (snapshot: ActiveInvestigationSnapshot | null) => void;

let activeSnapshot: ActiveInvestigationSnapshot | null = null;
let openRequests = 0;

/** Counts War Room opens of any kind (pinned, transient, analyst) so a slow open can tell it was overtaken. */
export function noteInvestigationOpenRequested(): void {
  openRequests += 1;
}

export function getInvestigationOpenRequestCount(): number {
  return openRequests;
}
const snapshotListeners = new Set<SnapshotListener>();

export function getActiveInvestigationSnapshot(): ActiveInvestigationSnapshot | null {
  return activeSnapshot ? { ...activeSnapshot } : null;
}

export function setActiveInvestigationSnapshot(next: ActiveInvestigationSnapshot | null): void {
  activeSnapshot = next ? { ...next } : null;
  for (const listener of [...snapshotListeners]) {
    try {
      listener(activeSnapshot ? { ...activeSnapshot } : null);
    } catch {
      // Never let a listener disrupt War Room rendering.
    }
  }
}

export function subscribeActiveInvestigation(listener: SnapshotListener): () => void {
  snapshotListeners.add(listener);
  return () => {
    snapshotListeners.delete(listener);
  };
}
