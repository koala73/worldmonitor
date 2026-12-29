// The AIS feeds behind the ship data on screen, as the vessel snapshot reports
// them in `status.sources`. The map shows their credits and coverage gaps
// (shared/ais-source-notices.ts). The density poll and the live-tanker layer
// run independently, so both report here.

type Listener = (sources: readonly string[]) => void;

let current: readonly string[] = [];
const listeners = new Set<Listener>();

export function getAisSources(): readonly string[] {
  return current;
}

/**
 * Record the sources of an authoritative snapshot that was served.
 * `undefined` (legacy cache entry or partial stub) leaves the current list
 * untouched; an explicit `[]` clears it. Feed order is preserved.
 */
export function recordAisSources(sources: readonly string[] | undefined): void {
  if (sources === undefined) return;
  const next = [...new Set(sources.filter(Boolean))];
  if (next.length === current.length && next.every((s, i) => s === current[i])) return;
  current = next;
  for (const listener of listeners) {
    try {
      listener(current);
    } catch {
      // One listener must not stop the others.
    }
  }
}

export function onAisSourcesChange(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
