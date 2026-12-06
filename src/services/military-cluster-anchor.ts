/**
 * Pick the member closest to the group's centroid so cluster discs always
 * anchor on a real aircraft or vessel instead of empty sky or water.
 */
export function pickClusterAnchor<T extends { lat: number; lon: number }>(members: readonly T[]): T {
  const first = members[0];
  if (!first) {
    throw new Error('pickClusterAnchor requires at least one member');
  }
  const rad = Math.PI / 180;
  const avgLat = members.reduce((sum, m) => sum + m.lat, 0) / members.length;
  // Circular mean so groups straddling the antimeridian stay in the Pacific.
  const avgLon = Math.atan2(
    members.reduce((sum, m) => sum + Math.sin(m.lon * rad), 0),
    members.reduce((sum, m) => sum + Math.cos(m.lon * rad), 0),
  ) / rad;
  const cosLat = Math.cos(avgLat * rad);
  let anchor = first;
  let minDistSq = Infinity;
  for (const m of members) {
    const dLat = m.lat - avgLat;
    let dLon = m.lon - avgLon;
    if (dLon > 180) dLon -= 360;
    else if (dLon < -180) dLon += 360;
    const scaledLon = dLon * cosLat;
    const distSq = dLat * dLat + scaledLon * scaledLon;
    if (distSq < minDistSq) {
      minDistSq = distSq;
      anchor = m;
    }
  }
  return anchor;
}
