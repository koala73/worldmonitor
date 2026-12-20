import { ensureHydrated } from '@/services/bootstrap';
import { CYBER_INCIDENTS_WINDOW_DAYS, isCyberIncidentsSnapshot, type CyberIncident } from '../../shared/cyber-incidents';

const WINDOW_MS = CYBER_INCIDENTS_WINDOW_DAYS * 24 * 60 * 60_000;

let lastValid: CyberIncident[] | undefined;

/**
 * Incidents last reported inside the window, or null when no valid snapshot
 * has been read. A failed or malformed read keeps the previous incidents.
 */
export async function fetchCyberIncidents(signal?: AbortSignal, now = Date.now()): Promise<CyberIncident[] | null> {
  const raw = await ensureHydrated('cyberIncidents', signal);
  if (isCyberIncidentsSnapshot(raw)) lastValid = raw.incidents;
  if (!lastValid) return null;
  return lastValid.filter(incident => now - incident.lastReportedAt <= WINDOW_MS);
}
