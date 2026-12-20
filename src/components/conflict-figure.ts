import type { ConflictFigure } from '@/types';
import { getLocale } from '@/services/i18n';
import { escapeHtml, sanitizeUrl } from '@/utils/sanitize';

/** `asOf` as a local-language date, with no day when the source gives only a month. */
function formatAsOf(asOf: string): string {
  const [year, month, day] = asOf.split('-').map(Number);
  return new Date(Date.UTC(year!, month! - 1, day ?? 1)).toLocaleDateString(getLocale(), {
    year: 'numeric',
    month: 'short',
    day: day ? 'numeric' : undefined,
    timeZone: 'UTC',
  });
}

/** Plain text, for hover labels that cannot hold a link. Escaped for HTML. */
export function conflictFigureSourceText(figure: ConflictFigure): string {
  return escapeHtml(`${figure.source} · ${formatAsOf(figure.asOf)}`);
}

export function conflictFigureSourceLink(figure: ConflictFigure): string {
  return `<a class="conflict-figure-source" href="${sanitizeUrl(figure.url)}" target="_blank" rel="noopener noreferrer">${conflictFigureSourceText(figure)}</a>`;
}
