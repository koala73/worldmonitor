// Returning profiles can already hold a corrupted disabled-feeds value from an
// earlier import. App construction must still succeed (#12725).

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services')>()),
  openStorageForBoot: vi.fn(async () => true),
}));

import { App } from '@/App';
import { STORAGE_KEYS } from '@/config';
import { computeDefaultDisabledSources } from '@/config/feeds';

function seedReturningDisabledFeeds(value: string): void {
  // A returning profile has already taken the one-time source migrations.
  // The constructor still reads the stored list to build disabledSources.
  for (const key of [
    'worldmonitor-sources-reduction-v3',
    'worldmonitor-frontline-europe-enable-v1',
    'worldmonitor-strategic-defaults-enable-v1',
    'worldmonitor-regional-feed-rollout-reconcile-v1',
    'worldmonitor-canada-arctic-optin-v1',
    'worldmonitor-canada-depth-optin-v1',
    'worldmonitor-crisis-desk-optin-v1',
    'worldmonitor-curated-regional-optin-v1',
    'worldmonitor-german-rss-sources-v1',
    'worldmonitor-country-coverage-optin-v1',
    'worldmonitor-brazil-optin-v1',
    'worldmonitor-publisher-direct-optin-v1',
  ]) {
    localStorage.setItem(key, 'done');
  }
  localStorage.setItem(STORAGE_KEYS.disabledFeeds, value);
}

function makeApp(): App {
  const container = document.createElement('div');
  container.id = 'app';
  document.body.appendChild(container);
  return new App('app');
}

describe('disabled feeds startup guard (#12725)', () => {
  afterEach(() => {
    document.body.replaceChildren();
    localStorage.clear();
  });

  it.each(['{}', '5', 'true', '[1]'])(
    'starts with the default sources and repairs storage when the stored value is %s',
    value => {
      seedReturningDisabledFeeds(value);
      const app = makeApp();
      const disabled = (app as unknown as { state: { disabledSources: Set<string> } }).state.disabledSources;
      const defaults = computeDefaultDisabledSources('en').sort();
      expect([...disabled].sort()).toEqual(defaults);
      expect((JSON.parse(localStorage.getItem(STORAGE_KEYS.disabledFeeds)!) as string[]).sort()).toEqual(defaults);
      app.destroy();
    },
  );

  it('keeps a valid stored source list', () => {
    seedReturningDisabledFeeds(JSON.stringify(['Reuters']));
    const app = makeApp();
    const disabled = (app as unknown as { state: { disabledSources: Set<string> } }).state.disabledSources;
    expect([...disabled]).toEqual(['Reuters']);
    app.destroy();
  });
});
