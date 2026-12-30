import type { GeoPoint } from '../../../shared/orbital/pass-geometry.js';
import type { EventAnchor, EventPair } from './event-imagery';

/** Window event a map popup's "Open evidence" sends with the object's point; the app opens the point lookup. */
export const ORBITAL_EVIDENCE_EVENT = 'wm:orbital-open-evidence';

export interface OrbitalEvidenceDetail extends GeoPoint {
  cropHalfSizeKm?: number;
}

/** Window event a map popup's imagery compare action sends with the point, anchor, and found pair; the app opens Compare. */
export const ORBITAL_EVENT_COMPARE_EVENT = 'wm:orbital-open-event-compare';

export interface OrbitalEventCompareDetail {
  point: GeoPoint;
  anchor: EventAnchor;
  pair: Extract<EventPair, { status: 'ok' }>;
}
