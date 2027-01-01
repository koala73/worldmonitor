import type { StoredFraming } from '../../shared/media-framing.js';

export function encodeFramingStore<T>(store: T): T | { framingGzipV1: string; gzipCrc32: number };
export function decodeFramingStore(value: unknown, options?: { allowPartialLegacy?: boolean }):
  Pick<StoredFraming, 'method' | 'promptVersion'> & { labels: Record<string, unknown> } | null;
