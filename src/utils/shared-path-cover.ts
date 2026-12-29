export type LonLat = readonly [number, number];

/**
 * For each path, how many paths later in the array share its exact points.
 * Later paths draw on top, so a nonzero count means the path needs a wider
 * casing to stay visible underneath them.
 */
export function sharedPathCoverCounts(paths: ReadonlyArray<ReadonlyArray<LonLat>>): number[] {
  const seen = new Map<string, number>();
  const counts: number[] = new Array(paths.length).fill(0);
  for (let i = paths.length - 1; i >= 0; i--) {
    const key = paths[i]!.map(([lon, lat]) => `${lon},${lat}`).join(';');
    const covering = seen.get(key) ?? 0;
    counts[i] = covering;
    seen.set(key, covering + 1);
  }
  return counts;
}
