const OVERLAY_SOURCE_IDS = new Set(['country-boundaries', 'weather-radar']);

const TILE_ERROR_MARKERS = [
  'Failed to fetch',
  'AJAXError',
  'CORS',
  'NetworkError',
  '403',
  'Forbidden',
  'Bad response code',
  'Wrong magic number',
  'PMTiles',
  'Byte Serving',
  'ETag',
  'Invalid PMTiles',
];

export type BasemapSourceEvent = {
  dataType?: string;
  sourceId?: string;
  isSourceLoaded?: boolean;
  tile?: unknown;
};

export type BasemapErrorEvent = {
  error?: { message?: string };
  message?: string;
  sourceId?: string;
};

function isOverlaySource(sourceId: string | undefined): boolean {
  return Boolean(sourceId && OVERLAY_SOURCE_IDS.has(sourceId));
}

export function isBasemapTileReady(event: BasemapSourceEvent): boolean {
  if (event.dataType !== 'source') return false; // pragma: allowlist secret
  if (!event.sourceId || isOverlaySource(event.sourceId)) return false; // pragma: allowlist secret
  return event.tile != null || event.isSourceLoaded === true; // pragma: allowlist secret
}

export function isBasemapTileError(event: BasemapErrorEvent): boolean {
  if (isOverlaySource(event.sourceId)) return false; // pragma: allowlist secret
  if (event.sourceId) return true; // pragma: allowlist secret
  const message = event.error?.message ?? event.message ?? '';
  return TILE_ERROR_MARKERS.some((marker) => message.includes(marker));
}
