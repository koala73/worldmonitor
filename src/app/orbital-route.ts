import type { GeoPoint } from '../../shared/orbital/pass-geometry.js';
import type { OrbitalTrackSurface } from '@/app/orbital-watch';
import { takeOrbitalShareLink } from '@/app/orbital-share-link';
import { buildOrbitalShareFragment, parseOrbitalShareFragment } from '@/utils/urlState';
import { reportOpenFailure } from '@/services/open-failure';
import { ORBITAL_EVENT_COMPARE_EVENT, ORBITAL_EVIDENCE_EVENT, type OrbitalEventCompareDetail, type OrbitalEvidenceDetail } from '@/services/orbital/evidence-event';
import { normalizeCropHalfSizeKm } from '@/shared/storage-evidence';

export interface OrbitalRoute {
  point: GeoPoint;
}

const ROUTE_RE = /^#?orbital=(-?\d{1,2}(?:\.\d+)?),(-?\d{1,3}(?:\.\d+)?)(?:&view=full)?$/;

/** Reads `#orbital=<lat>,<lon>`, accepting the `&view=full` that older links carry. */
export function parseOrbitalRoute(hash: string): OrbitalRoute | null {
  const match = ROUTE_RE.exec(hash);
  if (!match) return null;
  const lat = Number(match[1]);
  const lon = Number(match[2]);
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { point: { lat, lon } };
}

/**
 * A route followed from an older or hand-written link is rewritten at the share link's
 * precision (0.01 degrees, no `&view=full`) so the address bar and history hold no finer
 * place. Returns the route as rewritten.
 */
function roundRouteInPlace(route: OrbitalRoute): OrbitalRoute {
  const rounded = `#${buildOrbitalShareFragment(route.point, null)}`;
  if (window.location.hash !== rounded) {
    const url = new URL(window.location.href);
    url.hash = rounded;
    try {
      history.replaceState(history.state, '', url.toString());
    } catch {
      // A sandboxed or file document can refuse; the lookup still opens.
    }
  }
  return parseOrbitalRoute(rounded) ?? route;
}

function applyRoute(map: () => OrbitalTrackSurface | null, isCurrent: () => boolean): void {
  const parsed = parseOrbitalRoute(window.location.hash);
  const route = parsed && roundRouteInPlace(parsed);
  void import('@/app/orbital-watch').then(({ openOrbitalWatch }) => {
    if (route && isCurrent()) openOrbitalWatch(route.point, document.getElementById('mapContainer'), map());
  }).catch((error) => {
    if (route && isCurrent()) reportOpenFailure('orbital-watch')(error);
  });
}

/** Opens the lookup when the page loads or navigates to an orbital route. */
export function watchOrbitalRoute(map: () => OrbitalTrackSurface | null = () => null): () => void {
  // A share link (0.01-degree point, optional pass) is taken by App once the map is up. A finer
  // route from an older link is rewritten as that share link here, so App opens it once.
  const initial = parseOrbitalRoute(window.location.hash);
  if (initial && !parseOrbitalShareFragment(window.location.hash)) roundRouteInPlace(initial);
  let routed = parseOrbitalRoute(window.location.hash) !== null;
  let disposed = false;
  let epoch = 0;
  const onHashChange = () => {
    // A share link pasted into this tab opens with its pass and leaves the live URL, as on a fresh load.
    if (parseOrbitalShareFragment(window.location.hash)) {
      const link = takeOrbitalShareLink();
      routed = false;
      if (link) {
        const currentEpoch = ++epoch;
        const isCurrent = () => !disposed && currentEpoch === epoch;
        void import('@/app/orbital-watch')
          .then(({ openOrbitalShareLink }) => {
            if (isCurrent()) openOrbitalShareLink(link, document.getElementById('mapContainer'), map());
          })
          .catch((error) => {
            if (isCurrent()) reportOpenFailure('orbital-watch')(error);
          });
      }
      return;
    }
    const next = parseOrbitalRoute(window.location.hash) !== null;
    if (next || routed) {
      const currentEpoch = ++epoch;
      const isCurrent = () => !disposed && currentEpoch === epoch;
      applyRoute(map, isCurrent);
    } else if (window.location.hash !== '') {
      // Navigating to a non-orbital hash cancels any pending share-link import,
      // while a queued empty-hash event after takeOrbitalShareLink() does not.
      ++epoch;
    }
    routed = next;
  };
  window.addEventListener('hashchange', onHashChange);
  return () => {
    disposed = true;
    window.removeEventListener('hashchange', onHashChange);
  };
}

/** Opens the point lookup's sheet when a map popup's "Open evidence" sends its object's point, and Compare on its "Before / after". */
export function watchOrbitalEvidence(map: () => OrbitalTrackSurface | null = () => null): () => void {
  let disposed = false;
  const onEvidence = (event: Event) => {
    const detail = (event as CustomEvent<OrbitalEvidenceDetail>).detail;
    if (!detail || !Number.isFinite(detail.lat) || !Number.isFinite(detail.lon)) return;
    const cropHalfSizeKm = normalizeCropHalfSizeKm(detail.cropHalfSizeKm);
    void import('@/app/orbital-watch').then(({ openOrbitalWatch }) => {
      if (disposed) return;
      openOrbitalWatch(
        { lat: detail.lat, lon: detail.lon },
        document.getElementById('mapContainer'),
        map(),
        cropHalfSizeKm !== undefined ? { cropHalfSizeKm } : {},
      );
    }).catch((error) => {
      if (!disposed) reportOpenFailure('orbital-watch')(error);
    });
  };
  const onEventCompare = (event: Event) => {
    const detail = (event as CustomEvent<OrbitalEventCompareDetail>).detail;
    if (!detail?.pair) return;
    void import('@/app/orbital-watch').then(({ openOrbitalEventCompare }) => {
      if (!disposed) openOrbitalEventCompare(detail, () => !disposed);
    }).catch((error) => {
      if (!disposed) reportOpenFailure('orbital-watch')(error);
    });
  };
  window.addEventListener(ORBITAL_EVIDENCE_EVENT, onEvidence);
  window.addEventListener(ORBITAL_EVENT_COMPARE_EVENT, onEventCompare);
  return () => {
    disposed = true;
    window.removeEventListener(ORBITAL_EVIDENCE_EVENT, onEvidence);
    window.removeEventListener(ORBITAL_EVENT_COMPARE_EVENT, onEventCompare);
  };
}
