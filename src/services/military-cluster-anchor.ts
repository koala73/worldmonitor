/**
 * Pick the member closest to the group's centroid so cluster discs always
 * anchor on a real aircraft or vessel instead of empty sky or water.
 */
export function pickClusterAnchor<T extends { lat: number; lon: number }>(members: readonly T[]): T {
  const avgLat = members.reduce((sum, m) => sum + m.lat, 0) / members.length;
  const avgLon = members.reduce((sum, m) => sum + m.lon, 0) / members.length;
  const cosLat = Math.cos((avgLat * Math.PI) / 180);
  let anchor = members[0]!;
  let minDistSq = Infinity;
  for (const m of members) {
    const dLat = m.lat - avgLat;
    const dLon = (m.lon - avgLon) * cosLat;
    const distSq = dLat * dLat + dLon * dLon;
    if (distSq < minDistSq) {
      minDistSq = distSq;
      anchor = m;
    }
  }
  return anchor;
}
