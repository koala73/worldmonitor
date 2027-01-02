import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { transpileModule } from 'typescript';
import { bundleFeedsModule } from './_lib/bundle-feeds-module.mts';
import { disabledFeedListSource } from './_lib/disabled-feed-list-source.mts';
import * as migrations from '../src/utils/cloud-prefs-migrations';
import { __testing__ as settingsPersistence } from '../src/utils/settings-persistence';

// Runs the real constructor block from src/App.ts, so a migration added to the
// returning-user chain but not to the fresh-profile shortcut fails here.
const LIST = 'worldmonitor-disabled-feeds';
const BASE = 'worldmonitor-sources-reduction-v3';

type Deps = Record<string, unknown> & {
  computeDefaultDisabledSources(lang?: string): string[];
  getLocaleBoostedSources(lang: string): Set<string>;
  COUNTRY_COVERAGE_OPT_IN_SOURCES: readonly string[];
  PUBLISHER_DIRECT_OPT_IN_SOURCES: readonly string[];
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
    `${disabledFeedListSource(app)}\nlet sessionDisabledSources; let sourcePreferencesMissing = false; const pendingSourceMigrationMarkers = [];\n{\n${
      app.slice(start, end).replace('this.currentSourceCapLanguage()', 'bootLang')}\n}\nsessionDisabledSources;`,
    {},
  ).outputText;
});
after(() => rmSync(tempDir, { recursive: true, force: true }));

function boot(store: Map<string, string>, lang: string, rejects: (key: string) => boolean = () => false): string[] | undefined {
  const set = (key: string, value: string): void => {
    if (rejects(key)) throw new Error(`rejected ${key}`);
    store.set(key, value);
  };
  const attempt = (write: () => void): boolean => {
    try { write(); return true; } catch { return false; }
  };
  return runInNewContext(block, {
    ...deps,
    ...migrations,
    bootLang: lang,
    FREE_MAX_SOURCES: 80,
    STORAGE_KEYS: { disabledFeeds: LIST },
    console: { log() {}, warn() {} },
    localStorage: { getItem: (key: string) => store.get(key) ?? null, setItem: set },
    loadFromStorage: (key: string, fallback: unknown) => {
      try { return store.has(key) ? JSON.parse(store.get(key)!) : fallback; } catch { return fallback; }
    },
    saveToStorage: (key: string, value: unknown) => attempt(() => set(key, JSON.stringify(value))),
    safeStorageGet: (key: string) => store.get(key) ?? null,
    safeStorageSet: (key: string, value: string) => { attempt(() => set(key, value)); },
    safeStorageSetChecked: (key: string, value: string) => attempt(() => set(key, value)),
    safeStorageRemove: (key: string) => { store.delete(key); },
    safeStorageRemoveChecked: (key: string) => { store.delete(key); return true; },
  }) as string[] | undefined;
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

  // A fresh German profile disables every opt-in source and enables the German
  // ones. The user then enables one opt-in source and disables one German one.
  function editedList(): { saved: string[]; enabled: string; disabled: string } {
    const enabled = deps.COUNTRY_COVERAGE_OPT_IN_SOURCES[0]!;
    const defaults = deps.computeDefaultDisabledSources('de');
    const disabled = deps.computeDefaultDisabledSources('en')
      .find(name => deps.getLocaleBoostedSources('de').has(name))!;
    assert.ok(defaults.includes(enabled) && disabled && !defaults.includes(disabled));
    return { saved: [...defaults.filter(name => name !== enabled), disabled].sort(), enabled, disabled };
  }

  for (const [name, rejects, laterRejects] of [
    ['only the base marker is rejected once', (key: string) => key === BASE, () => false],
    ['every marker is rejected once', (key: string) => key !== LIST, () => false],
    ['every marker is always rejected', (key: string) => key !== LIST, (key: string) => key !== LIST],
  ] as const) {
    it(`keeps later source choices when ${name}`, () => {
      const store = new Map<string, string>();
      boot(store, 'de', rejects);
      // The list save lands. No marker is written here on purpose: the saved
      // list alone has to prove that it was seeded from the current catalog.
      const { saved } = editedList();
      store.set(LIST, JSON.stringify(saved));

      for (let reload = 0; reload < 2; reload += 1) {
        const session = boot(store, 'de', laterRejects);
        assert.deepEqual(sortedList(store), saved, `stored list after reload ${reload + 1}`);
        assert.deepEqual([...(session ?? saved)].sort(), saved, `session list after reload ${reload + 1}`);
      }
    });
  }

  it('still migrates a pre-v3 list, which cannot name a country-coverage source', () => {
    const store = new Map([[LIST, JSON.stringify(['BBC World'])]]);
    boot(store, 'de');
    assert.deepEqual(sortedList(store), [...deps.computeDefaultDisabledSources('de')].sort());
  });

  it('never re-enables a boosted source because the locale marker was rejected', () => {
    const marker = 'worldmonitor-locale-boost-de';
    const store = new Map<string, string>();
    boot(store, 'en');
    const before = sortedList(store);

    boot(store, 'de', key => key === marker);
    assert.deepEqual(sortedList(store), before, 'an unmarked boost must not be applied');

    boot(store, 'de');
    const { disabled } = editedList();
    assert.equal(sortedList(store).includes(disabled), false, 'the boost is retried once its marker lands');
    store.set(LIST, JSON.stringify([...sortedList(store), disabled]));
    boot(store, 'de');
    assert.ok(sortedList(store).includes(disabled));
  });

  it('keeps a switched-off source off after its settings backup is restored in another browser', () => {
    const languages = [...deps.NEWS_LANGUAGES].filter(lang => deps.getLocaleBoostedSources(lang).size > 0);
    assert.ok(languages.length > 1);
    for (const lang of languages) {
      const original = new Map<string, string>();
      boot(original, lang);
      const off = [...deps.getLocaleBoostedSources(lang)].find(name => !sortedList(original).includes(name));
      assert.ok(off, `${lang}: no boosted source is on`);
      original.set(LIST, JSON.stringify([...sortedList(original), off]));

      const restored = new Map<string, string>();
      boot(restored, 'en');
      for (const [key, value] of original) {
        if (settingsPersistence.isSettingsKey(key)) restored.set(key, value);
      }
      boot(restored, lang);
      assert.deepEqual(sortedList(restored), sortedList(original), lang);
    }
  });

  it('retries the locale boost when the boosted list could not be saved', () => {
    const store = new Map<string, string>();
    boot(store, 'en');
    boot(store, 'de', key => key === LIST);
    boot(store, 'de');
    assert.equal(sortedList(store).includes(editedList().disabled), false);
  });

  it('keeps every source enabled when only the base marker was rejected', () => {
    const store = new Map<string, string>();
    boot(store, 'de', key => key === BASE);
    store.set(LIST, '[]');
    boot(store, 'de');
    assert.deepEqual(sortedList(store), []);
  });

  it('boosts a language chosen after an English list lost its base marker', () => {
    const store = new Map<string, string>();
    boot(store, 'en', key => key !== LIST);
    store.set(LIST, JSON.stringify(deps.computeDefaultDisabledSources('en')));

    boot(store, 'de');
    const { disabled } = editedList();
    assert.equal(sortedList(store).includes(disabled), false, 'German sources are enabled');
    store.set(LIST, JSON.stringify([...sortedList(store), disabled]));
    boot(store, 'de');
    assert.ok(sortedList(store).includes(disabled), 'the boost is not replayed over a later choice');
  });

  it('still boosts a recovered English list in which one boosted source was already enabled', () => {
    const boosted = deps.getLocaleBoostedSources('de');
    const { disabled } = editedList();
    const english = deps.computeDefaultDisabledSources('en').filter(name => name !== disabled);
    assert.ok(english.filter(name => boosted.has(name)).length > 1);
    const store = new Map([[LIST, JSON.stringify(english)]]);
    boot(store, 'de');
    assert.deepEqual(sortedList(store).filter(name => boosted.has(name)), []);
  });

  for (const stored of ['{"a":true}', '5', 'true', 'null', '[1]', 'not json']) {
    it(`replaces an unusable stored list (${stored}) with defaults`, () => {
      const finished = new Map<string, string>();
      boot(finished, 'de');
      finished.delete(LIST);
      const defaults = [...deps.computeDefaultDisabledSources('de')].sort();
      // A surviving marker says nothing about a value that is not a list. The damage can
      // come before the migrations, part way through them, or after all of them.
      for (const migrated of [[], [['worldmonitor-country-coverage-optin-v1', 'done']], [[BASE, 'done']], [...finished]] as Array<Array<[string, string]>>) {
        const store = new Map<string, string>([[LIST, stored], ...migrated]);
        boot(store, 'de');
        assert.deepEqual(sortedList(store), defaults, `${migrated.length} markers`);

        const blocked = new Map<string, string>([[LIST, stored], ...migrated]);
        const session = boot(blocked, 'de', key => key === LIST);
        assert.equal(blocked.get(LIST), stored);
        assert.deepEqual([...session!].sort(), defaults, `${migrated.length} markers, list cannot be saved`);
      }
    });
  }

  it('keeps the usable names of a partly damaged list', () => {
    const store = new Map<string, string>();
    boot(store, 'de');
    store.set(LIST, '["BBC World",1]');
    boot(store, 'de');
    assert.equal(store.get(LIST), '["BBC World"]');
  });

  it('adds a later opt-in pack to a recovered list that predates it', () => {
    const pack = new Set(deps.PUBLISHER_DIRECT_OPT_IN_SOURCES);
    const { saved } = editedList();
    const store = new Map([[LIST, JSON.stringify(saved.filter(name => !pack.has(name)))]]);
    boot(store, 'de');
    assert.deepEqual(sortedList(store), saved);
  });

  it('keeps the boost out of the session when the boosted list could not be saved', () => {
    const store = new Map<string, string>();
    boot(store, 'en');
    store.delete('worldmonitor-brazil-optin-v1');
    const session = boot(store, 'de', key => key !== 'worldmonitor-locale-boost-de');
    assert.ok(session, 'the rejected opt-in marker keeps the sources in the session');
    assert.ok(session.includes(editedList().disabled), 'an unsaved boost must not become a pending edit');
    assert.equal(store.has('worldmonitor-locale-boost-de'), false);
  });

  it('retries the locale boost when the browser stops between its two writes', () => {
    const store = new Map<string, string>();
    boot(store, 'en');
    const halted = new Map(store);
    let writes = 0;
    // Only the first write of the boost reaches storage.
    boot(store, 'de', key => {
      if (key === LIST || key === 'worldmonitor-locale-boost-de') {
        writes += 1;
        if (writes === 1) halted.set(key, key === LIST ? JSON.stringify(deps.computeDefaultDisabledSources('de')) : 'done');
      }
      return false;
    });
    assert.ok(writes >= 2, 'the boost writes a list and a marker');
    boot(halted, 'de');
    const { disabled } = editedList();
    assert.equal(sortedList(halted).includes(disabled), false);
    assert.equal(halted.get('worldmonitor-locale-boost-de'), 'done', 'the retry completes the boost');
    halted.set(LIST, JSON.stringify([...sortedList(halted), disabled]));
    boot(halted, 'de');
    assert.ok(sortedList(halted).includes(disabled), 'the completed boost is not replayed');
  });

  it('seeds defaults when the browser stops after the markers but before the list', () => {
    const complete = new Map<string, string>();
    boot(complete, 'de');
    const store = new Map([...complete].filter(([key]) => key !== LIST && !/country-coverage|brazil|publisher-direct/.test(key)));
    boot(store, 'de');
    assert.deepEqual(sortedList(store), sortedList(complete));
  });

  it('seeds again on the next boot when the list itself could not be saved', () => {
    const store = new Map<string, string>();
    boot(store, 'de', key => key === LIST);
    assert.equal(store.has(LIST), false);
    assert.equal(store.has(BASE), false, 'no marker may claim a seed that never landed');
    boot(store, 'de');
    assert.deepEqual(sortedList(store), [...deps.computeDefaultDisabledSources('de')].sort());
  });
});
