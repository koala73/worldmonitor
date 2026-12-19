import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { transpileModule } from 'typescript';
import { bundleFeedsModule } from './_lib/bundle-feeds-module.mts';
import * as migrations from '../src/utils/cloud-prefs-migrations';

// Runs the real constructor block from src/App.ts, so a migration added to the
// returning-user chain but not to the fresh-profile shortcut fails here.
const LIST = 'worldmonitor-disabled-feeds';
const BASE = 'worldmonitor-sources-reduction-v3';
const COUNTRY_COVERAGE = 'worldmonitor-country-coverage-optin-v1';

type Deps = Record<string, unknown> & {
  computeDefaultDisabledSources(lang?: string): string[];
  NEWS_LANGUAGES: Set<string>;
};

const tempDir = mkdtempSync(join(tmpdir(), 'fresh-source-seed-'));
let deps: Deps;
let block: string;

before(async () => {
  const entryPoint = join(tempDir, 'entry.ts');
  writeFileSync(entryPoint, [
    "export * from '@/config/feeds-meta';",
    "export { FEEDS_META as FEEDS, INTEL_SOURCES_META as INTEL_SOURCES } from '@/config/feeds-meta';",
    "export { computeCapDisabledSources } from '@/services/source-cap';",
    "export { buildPreStrategicDefaultDisabledStates, buildRegionalFeedRolloutMigrationTargets } from '@/services/regional-feed-rollout';",
    "export { NEWS_LANGUAGES } from '@/shared/public-rpc-cache';",
  ].join('\n'));
  deps = await bundleFeedsModule<Deps>({ repoRoot: process.cwd(), tempDir, entryPoint });

  const app = readFileSync('src/App.ts', 'utf8');
  const start = app.indexOf("      const baseKey = 'worldmonitor-sources-reduction-v3';");
  const end = app.indexOf('      if (sessionDisabledSources) {', start);
  assert.ok(start >= 0 && end > start, 'source migration block not found in src/App.ts');
  block = transpileModule(
    `let sessionDisabledSources; let sourcePreferencesMissing = false; const pendingSourceMigrationMarkers = [];\n{\n${
      app.slice(start, end).replace('this.currentSourceCapLanguage()', 'bootLang')}\n}`,
    {},
  ).outputText;
});
after(() => rmSync(tempDir, { recursive: true, force: true }));

function boot(store: Map<string, string>, lang: string, rejects: (key: string) => boolean = () => false): void {
  const set = (key: string, value: string): void => {
    if (rejects(key)) throw new Error(`rejected ${key}`);
    store.set(key, value);
  };
  const attempt = (write: () => void): boolean => {
    try { write(); return true; } catch { return false; }
  };
  runInNewContext(block, {
    ...deps,
    ...migrations,
    bootLang: lang,
    FREE_MAX_SOURCES: 80,
    STORAGE_KEYS: { disabledFeeds: LIST },
    console: { log() {}, warn() {} },
    localStorage: { getItem: (key: string) => store.get(key) ?? null, setItem: set },
    loadFromStorage: (key: string, fallback: unknown) => (store.has(key) ? JSON.parse(store.get(key)!) : fallback),
    saveToStorage: (key: string, value: unknown) => attempt(() => set(key, JSON.stringify(value))),
    safeStorageGet: (key: string) => store.get(key) ?? null,
    safeStorageSet: (key: string, value: string) => { attempt(() => set(key, value)); },
    safeStorageSetChecked: (key: string, value: string) => attempt(() => set(key, value)),
    safeStorageRemoveChecked: (key: string) => { store.delete(key); return true; },
  });
}

const sortedList = (store: Map<string, string>): string[] => (JSON.parse(store.get(LIST)!) as string[]).sort();
const markers = (store: Map<string, string>): string[] => [...store.keys()].filter(key => key !== LIST).sort();

describe('fresh-profile source seed', () => {
  it('matches the full migration replay for every distinct language default, sources and markers alike', () => {
    // A replay takes about half a second, and languages with the same default list
    // replay identically, so one language stands in for each distinct list.
    const byDefaults = new Map<string, string>();
    for (const lang of new Set(['en', 'de', ...deps.NEWS_LANGUAGES])) {
      const key = deps.computeDefaultDisabledSources(lang).join('|');
      if (!byDefaults.has(key)) byDefaults.set(key, lang);
    }
    assert.ok([...byDefaults.values()].includes('de'), 'German has its own sources and its own migration');
    // 'xx' is a language with no sources of its own.
    for (const lang of ['xx', ...byDefaults.values()]) {
      const fresh = new Map<string, string>();
      boot(fresh, lang);

      // A stored list without the v3 marker is the pre-v3 returning profile: it
      // is reset to defaults and then walks every migration.
      const replayed = new Map([[LIST, '[]']]);
      boot(replayed, lang);

      assert.deepEqual(sortedList(fresh), sortedList(replayed), `${lang}: disabled sources`);
      assert.deepEqual(markers(fresh), markers(replayed), `${lang}: migration markers`);
      assert.deepEqual(sortedList(fresh), [...deps.computeDefaultDisabledSources(lang)].sort(), `${lang}: catalog defaults`);
    }
  });

  for (const [name, rejects] of [
    ['only the base marker is rejected', (key: string) => key === BASE],
    ['every marker is rejected', (key: string) => key !== LIST],
  ] as const) {
    it(`keeps a later source choice when ${name} on first boot`, () => {
      const store = new Map<string, string>();
      boot(store, 'de', rejects);
      // The user edits sources in that session; the list save succeeds and
      // persistSourcePreferences acknowledges the pending opt-in migrations.
      store.set(LIST, '["user-choice"]');
      store.set(COUNTRY_COVERAGE, 'done');
      store.set('worldmonitor-brazil-optin-v1', 'done');
      store.set('worldmonitor-publisher-direct-optin-v1', 'done');
      store.set('worldmonitor-locale-boost-de', 'done');

      boot(store, 'de');
      assert.deepEqual(sortedList(store), ['user-choice']);
      assert.equal(store.get(BASE), 'done');
      boot(store, 'de');
      assert.deepEqual(sortedList(store), ['user-choice']);
    });
  }

  it('seeds again on the next boot when the list itself could not be saved', () => {
    const store = new Map<string, string>();
    boot(store, 'de', key => key === LIST);
    assert.equal(store.has(LIST), false);
    assert.equal(store.has(BASE), false, 'no marker may claim a seed that never landed');
    boot(store, 'de');
    assert.deepEqual(sortedList(store), [...deps.computeDefaultDisabledSources('de')].sort());
  });
});
