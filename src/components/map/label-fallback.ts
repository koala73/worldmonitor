/**
 * Map tooltip modules stay free of the i18n service so node tests can import
 * them; the renderer passes its translator in, and English is the fallback.
 */
export type MapLabelTranslate = (key: string, vars?: Record<string, string | number>) => string;

export function labelOr(
  translate: MapLabelTranslate | undefined,
  key: string,
  english: string,
  vars: Record<string, string | number> = {},
): string {
  if (translate) {
    const value = translate(key, vars);
    // A label still loading comes back as its key, with an invisible mark when it takes values.
    if (value && !value.startsWith(key)) return value;
  }
  return english.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(vars[name] ?? ''));
}
