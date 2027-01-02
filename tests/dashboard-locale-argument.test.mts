import assert from 'node:assert/strict';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { collectTsFiles } from '../scripts/lib/source-scan.mjs';
import { callsWithoutLocale, fixesLocale, formatCalls } from './helpers/locale-argument-scan.mts';

// Without a locale these calls format in the browser's language, so a Turkish
// dashboard on an English browser mixes "100,000" with "2.500" (#12615). Pass
// getLocale() for dashboard text, or 'en-US' where the text is English only.

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// Calls that fix a language on purpose, by file. Dashboard text uses getLocale().
const FIXED_LOCALE_CALLS: Record<string, number> = {
  // English-only output.
  'src/app/country-intel.ts': 1, // model context
  'src/components/CountryBriefOutput.ts': 4, // country export
  'src/components/CountryDeepDivePanel.ts': 3, // untranslated sentences
  'src/components/SpeciesComebackPanel.ts': 1, // chart default
  'src/components/claim-card.ts': 1, // /verify
  'src/plugin-country-main.ts': 1,
  'src/plugin-main.ts': 1,
  'src/plugin-market-main.ts': 2,
  'src/services/notifications-settings.ts': 1, // untranslated trial sentence
  'src/services/pro-business-upgrade-copy.ts': 2, // matches the /pro prices
  'src/verify-main.ts': 1,
  'src/wrapped/dom.ts': 2, // /wrapped-2026 (English-only standalone story)
  'src/wrapped/share-card-renderer.ts': 1, // /wrapped-2026 PNG cards (English-only)
  // Parts that code reads or lays out itself.
  'src/components/MapPopup.ts': 1,
  'src/components/OrbitalImageViewer.ts': 1,
  'src/components/WorldClockPanel.ts': 1,
  'src/components/nq-catalysts-content.ts': 1,
  'src/services/daily-market-brief.ts': 3,
  'src/services/orbital/local-time.ts': 1,
  'src/shared/us-equity-session.ts': 2,
  'src/utils/place-time-zone.ts': 1,
};

function dashboardSources(): { file: string; source: string }[] {
  const files = collectTsFiles(path.join(ROOT, 'src'), { readdirSync, lstatSync, join: path.join })
    .map((file: string) => path.relative(ROOT, file).split(path.sep).join('/'))
    .filter((file: string) => !file.startsWith('src/generated/'));
  assert.ok(files.length > 700, `scanned only ${files.length} files`);
  return files.map((file: string) => ({ file, source: readFileSync(path.join(ROOT, file), 'utf8') }));
}

describe('number and date formatting names its locale (#12615)', () => {
  it('recognizes a missing locale in each form', () => {
    for (const source of [
      'n.toLocaleString();',
      'n?.toLocaleString();',
      'd.toLocaleDateString(undefined, { month: "short" });',
      'd.toLocaleTimeString([], { hour: "2-digit" });',
      'n.toLocaleString({ maximumFractionDigits: 2 });',
      'new Intl.NumberFormat();',
      'Intl.DateTimeFormat(undefined, {}).format(d);',
      'new Intl.RelativeTimeFormat(undefined);',
      'new globalThis.Intl.NumberFormat();',
      'window.Intl.DateTimeFormat(undefined).format(d);',
    ]) assert.deepEqual(callsWithoutLocale(source), [1], source);

    for (const source of [
      'n.toLocaleString(getLocale());',
      'd.toLocaleDateString("en-US", {});',
      'new Intl.NumberFormat(locale);',
      'Intl.DateTimeFormat().resolvedOptions().timeZone;',
      'n.toString();',
    ]) assert.deepEqual(callsWithoutLocale(source), [], source);
  });

  it('finds no call without a locale in src/', () => {
    const found = dashboardSources().flatMap(({ file, source }) =>
      callsWithoutLocale(source).map((line) => `${file}:${line}`));
    assert.deepEqual(found, [], 'pass getLocale() from @/services/i18n (or @/utils/ui-locale where i18n cannot load), or \'en-US\' for English-only text');
  });

  it('fixes a language only where that was reviewed', () => {
    const found = Object.fromEntries(dashboardSources()
      .map(({ file, source }) => [file, formatCalls(source, fixesLocale).length] as const)
      .filter(([, count]) => count > 0));
    assert.deepEqual(found, FIXED_LOCALE_CALLS, 'pass getLocale() for dashboard text; list English-only or parsed text in FIXED_LOCALE_CALLS');
  });
});
