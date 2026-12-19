// EMSC-CSEM SeismicPortal FDSN EMSC-RTS, CC BY 4.0. The caller supplies
// the trusted request URL. Never follow links from the response itself.
export function parseEmscGeojson(collection, { catalogUrl, nowMs = Date.now() }) {
  const detail = new URL('/eventdetails.html', catalogUrl);
  if (detail.protocol !== 'https:' || detail.host !== 'www.seismicportal.eu'
      || detail.username || detail.password) {
    throw new TypeError('Expected an EMSC SeismicPortal catalog URL');
  }
  const features = collection?.features;
  // A partial page must not replace a complete snapshot. The caller requests
  // the global M4.5+ week and passes all pages as one collection.
  if (collection?.type !== 'FeatureCollection' || !Array.isArray(features)
      || (collection.metadata?.totalCount != null && collection.metadata.totalCount !== features.length)) {
    throw new SyntaxError('Incomplete EMSC earthquake collection');
  }

  const revisions = new Map();
  const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
  for (const feature of features) {
    const p = feature?.properties;
    const id = p?.unid ?? feature?.id;
    if (feature?.type !== 'Feature' || p?.source_catalog !== 'EMSC-RTS'
        || typeof id !== 'string' || !id.trim() || id.length > 95
        || typeof p.time !== 'string' || typeof p.lastupdate !== 'string'
        || !utc.test(p.time) || !utc.test(p.lastupdate)
        || (feature.id != null && feature.id !== id)) continue;

    const occurredAt = Date.parse(p.time);
    const updatedAt = Date.parse(p.lastupdate);
    if (!Number.isFinite(occurredAt) || !Number.isFinite(updatedAt)
        || occurredAt <= 0 || occurredAt > nowMs || updatedAt < occurredAt || updatedAt > nowMs) continue;
    // Date.parse truncates sub-millisecond corrections. Compare the fixed-width
    // UTC timestamps without the final Z so fractional digits sort in order.
    const revision = p.lastupdate.slice(0, -1);
    const previous = revisions.get(id);
    if (previous && previous.revision >= revision) continue;
    revisions.set(id, { feature, occurredAt, updatedAt, revision });
  }

  const earthquakes = [];
  let withdrawnAt = null;
  let newestAt = null;
  let oldestAt = null;
  for (const [id, { feature, occurredAt, updatedAt }] of revisions) {
    const p = feature.properties;
    // Select the latest revision BEFORE filtering, so a downgrade or
    // reclassification cannot leave an obsolete, publishable event behind.
    if (feature.geometry?.type !== 'Point' || !Array.isArray(feature.geometry.coordinates)) continue;
    const [longitude, latitude, elevation] = feature.geometry.coordinates;
    // FDSN depth is positive down in km. The optional GeoJSON Z is its inverse.
    const depthKm = p.depth ?? (Number.isFinite(elevation) ? -elevation : null);
    if (![longitude, latitude, p.mag, depthKm].every(Number.isFinite)
        || Math.abs(longitude) > 180 || Math.abs(latitude) > 90) continue;

    if (p.evtype !== 'ke') {
      // A validated quarry blast withdraws the earthquake. Unknown codes
      // cannot establish coverage on their own.
      if (p.evtype === 'qb') withdrawnAt = Math.max(withdrawnAt ?? updatedAt, updatedAt);
      continue;
    }

    detail.searchParams.set('unid', id);
    earthquakes.push({
      id: `emsc:${id}`, source: 'emsc', sourceUrl: detail.href,
      location: { latitude, longitude }, depthKm, magnitude: p.mag,
      place: String(p.flynn_region ?? ''), occurredAt,
    });
    newestAt = Math.max(newestAt ?? updatedAt, updatedAt);
    oldestAt = Math.min(oldestAt ?? occurredAt, occurredAt);
  }
  // Use the correction clock only when no earthquakes remain. A failed fetch
  // would instead restore the previous snapshot, including the withdrawn event.
  if (!earthquakes.length && withdrawnAt === null) throw new SyntaxError('No usable EMSC earthquake records');
  return { earthquakes, newestAt: newestAt ?? withdrawnAt, oldestAt };
}
