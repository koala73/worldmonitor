const OVERLAY_SOURCE_IDS = new Set(['country-boundaries', 'weather-radar']);
const NON_TILE_SOURCE_DATA_TYPES = new Set(['metadata', 'visibility', 'idle']);

const TILE_ERROR_MARKERS = [
  'Failed to fetch',
  'Load failed',
  'AJAXError',
  'CORS',
  'NetworkError',
  'Forbidden',
  'Bad response code',
  'Wrong magic number',
  'PMTiles',
  'Byte Serving',
  'ETag',
];

const HTTP_403_RE = /\b403\b/;

export type BasemapSourceEvent = {
  dataType?: string;
  sourceId?: string;
  sourceDataType?: string;
  isSourceLoaded?: boolean;
  tile?: unknown;
};

export type BasemapErrorEvent = {
  error?: { message?: string; status?: number };
  message?: string;
  sourceId?: string;
};

function isOverlaySource(sourceId: string | undefined): boolean {
  return Boolean(sourceId && OVERLAY_SOURCE_IDS.has(sourceId));
}

export function isBasemapTileReady(event: BasemapSourceEvent): boolean {
  if (event.dataType !== 'source') return false;
  if (!event.sourceId || isOverlaySource(event.sourceId)) return false;
  if (event.sourceDataType && NON_TILE_SOURCE_DATA_TYPES.has(event.sourceDataType)) return false;
  if (event.tile == null) return false;
  if (typeof event.tile === 'object' && 'state' in event.tile && (event.tile as { state?: unknown }).state === 'errored') {
    return false;
  }
  return true;
}

export function isBasemapTileError(event: BasemapErrorEvent): boolean {
  if (isOverlaySource(event.sourceId)) return false;
  if (event.sourceId) return true;
  if (event.error?.status === 403) return true;
  const message = event.error?.message ?? event.message ?? '';
  return HTTP_403_RE.test(message) || TILE_ERROR_MARKERS.some((marker) => message.includes(marker));
}
