/**
 * Screen offsets that fan out markers sharing one coordinate, so each stays clickable.
 *
 * Several AI datacenter rows sit on the same point on purpose: the phases of one cluster, or
 * clusters at one lab (#12331). Drawn at the same pixel, only the top marker can be picked.
 * Markers in a group of two or more go on a ring around the point, `spacingPx` apart; the
 * ring grows with the group, so the coordinate itself stays where the source puts it.
 */
export function markerStackOffsets(
  items: readonly { id: string; lat: number; lon: number }[],
  spacingPx = 12,
): Map<string, [number, number]> {
  const groups = new Map<string, string[]>();
  for (const item of items) {
    const key = `${item.lat},${item.lon}`;
    const group = groups.get(key);
    if (group) group.push(item.id);
    else groups.set(key, [item.id]);
  }
  const offsets = new Map<string, [number, number]>();
  for (const ids of groups.values()) {
    if (ids.length < 2) continue;
    // Chord between neighbours = spacingPx: r = s / (2 sin(pi/n)).
    const radius = spacingPx / (2 * Math.sin(Math.PI / ids.length));
    ids.forEach((id, i) => {
      const angle = -Math.PI / 2 + (2 * Math.PI * i) / ids.length;
      offsets.set(id, [Math.round(radius * Math.cos(angle)), Math.round(radius * Math.sin(angle))]);
    });
  }
  return offsets;
}
