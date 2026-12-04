import { TIER1_COUNTRIES } from '@/config/countries';

type IntlDisplayNamesCtor = new (
  locales: string[],
  options: { type: 'region' },
) => { of: (code: string) => string | undefined };

export function resolveCountryName(code: string): string {
  if (TIER1_COUNTRIES[code]) return TIER1_COUNTRIES[code];

  try {
    const displayNamesCtor = (Intl as unknown as { DisplayNames?: IntlDisplayNamesCtor }).DisplayNames;
    if (!displayNamesCtor) return code;
    const displayNames = new displayNamesCtor(['en'], { type: 'region' });
    const resolved = displayNames.of(code);
    if (resolved && resolved.toUpperCase() !== code) return resolved;
  } catch {
    // Intl.DisplayNames unavailable in older runtimes.
  }

  return code;
}
