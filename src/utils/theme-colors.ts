const colorCache = new Map<string, string>();
let cacheTheme = '';

/**
 * Read a CSS custom property value from the document root.
 * Caches values per theme — cache auto-invalidates when data-theme changes.
 * @param varName CSS variable name including -- prefix (e.g., '--semantic-critical')
 * @returns The computed color value string
 */
export function getCSSColor(varName: string): string {
  const currentTheme = document.documentElement.dataset.theme || 'dark';
  if (currentTheme !== cacheTheme) {
    colorCache.clear();
    cacheTheme = currentTheme;
  }
  const cached = colorCache.get(varName);
  if (cached) return cached;
  const value = getComputedStyle(document.documentElement)
    .getPropertyValue(varName).trim();
  colorCache.set(varName, value);
  return value;
}

/**
 * Invalidate the color cache. Call when theme changes to ensure
 * next getCSSColor() reads reflect the new theme.
 */
export function invalidateColorCache(): void {
  colorCache.clear();
  cacheTheme = '';
}

/**
 * The text form of a severity colour. Panels keep one `var(--semantic-*)`
 * value for a bar, dot or border and the label beside it, but the fill tokens
 * are too light for text on a light panel (critical #ff4444 is 3.6:1 on
 * white). Light theme defines darker `--semantic-*-text` variants; dark theme
 * does not, so the fallback keeps the fill colour there. The plain tone
 * tokens (--green, --red, --yellow) have -text variants too. Any other value
 * (a neutral token, a text form already, a series literal) passes through.
 */
export function semanticText(color: string): string {
  const m = /^var\(--(semantic-[a-z]+|green|red|yellow)\)$/.exec(color);
  return m ? `var(--${m[1]}-text, var(--${m[1]}))` : color;
}
