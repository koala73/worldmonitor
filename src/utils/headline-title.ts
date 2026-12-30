const SUFFIX_SEPARATORS = new Set(['-', '\u2013', '\u2014', '|']);
const isSpace = (ch: string | undefined): boolean => ch !== undefined && /\s/.test(ch);

/**
 * The headline without a trailing " - Publisher" that names its own source.
 * Aggregated feeds append the outlet ("... - Bangkok Post"), and an outlet
 * named after a country ("Vietnam News", "Thai PBS World") would otherwise
 * attribute every story it carries to that country. Only the item's own
 * source is removed, so "Talks resume - Vietnam" keeps its country.
 */
export function withoutOwnSourceSuffix(title: string, source: string | null | undefined): string {
  const name = (source ?? '').trim().toLowerCase();
  if (!name) return title;
  // Match the WHOLE trailing source name, then its separator: a source such as
  // "Thailand - News" contains a separator itself. Linear, with no regex: a
  // regex here backtracked quadratically on whitespace runs in feed titles.
  const trimmed = title.trimEnd();
  if (trimmed.length <= name.length || trimmed.slice(-name.length).toLowerCase() !== name) return title;
  const head = trimmed.slice(0, trimmed.length - name.length);
  if (!isSpace(head[head.length - 1])) return title;
  const rest = head.trimEnd();
  const separator = rest[rest.length - 1];
  if (!separator || !SUFFIX_SEPARATORS.has(separator) || !isSpace(rest[rest.length - 2])) return title;
  return rest.slice(0, -1).trimEnd();
}
