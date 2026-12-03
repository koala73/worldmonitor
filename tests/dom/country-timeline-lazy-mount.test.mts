/**
 * CountryTimeline (and the d3 modules it draws with) loads on the first
 * timeline mount instead of with the dashboard. A chunk that resolves late
 * must not mount over a newer brief or into a torn-down manager.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppContext } from '@/app/app-context';

import { initTestI18n } from './helpers/i18n.mts';

const timeline = vi.hoisted(() => ({ constructed: [] as HTMLElement[], rendered: 0 }));
vi.mock('@/components/CountryTimeline', () => ({
  CountryTimeline: class {
    constructor(mount: HTMLElement) { timeline.constructed.push(mount); }
    render() { timeline.rendered += 1; }
    destroy() {}
  },
}));

import { CountryIntelManager } from '@/app/country-intel';

type MountTimeline = (code: string, country: string) => Promise<void>;

function managerWithMount(mount: HTMLElement): { manager: CountryIntelManager; ctx: AppContext; mountTimeline: MountTimeline } {
  const ctx = {
    latestClusters: [],
    intelligenceCache: {},
    countryBriefPage: { getTimelineMount: () => mount },
    countryTimeline: null,
  } as unknown as AppContext;
  const manager = new CountryIntelManager(ctx);
  const mountTimeline = (Reflect.get(manager, 'mountCountryTimeline') as MountTimeline).bind(manager);
  return { manager, ctx, mountTimeline };
}

beforeAll(async () => {
  await initTestI18n();
});

beforeEach(() => {
  timeline.constructed.length = 0;
  timeline.rendered = 0;
});

describe('lazy country timeline mount', () => {
  it('mounts only the latest of two overlapping mounts', async () => {
    const mount = document.createElement('div');
    const { ctx, mountTimeline } = managerWithMount(mount);
    const first = mountTimeline('ZZ', 'Testland');
    const second = mountTimeline('ZZ', 'Testland');
    await Promise.all([first, second]);
    expect(timeline.constructed).toHaveLength(1);
    expect(timeline.rendered).toBe(1);
    expect(ctx.countryTimeline).not.toBeNull();
  });

  it('does not mount after the manager is destroyed mid-load', async () => {
    const mount = document.createElement('div');
    const { manager, ctx, mountTimeline } = managerWithMount(mount);
    const pending = mountTimeline('ZZ', 'Testland');
    manager.destroy();
    await pending;
    expect(timeline.constructed).toHaveLength(0);
    expect(ctx.countryTimeline).toBeNull();
  });

  it('resolves without loading the chunk when the brief has no timeline mount', async () => {
    const ctx = { latestClusters: [], intelligenceCache: {}, countryBriefPage: null, countryTimeline: null } as unknown as AppContext;
    const manager = new CountryIntelManager(ctx);
    await (Reflect.get(manager, 'mountCountryTimeline') as MountTimeline).call(manager, 'ZZ', 'Testland');
    expect(timeline.constructed).toHaveLength(0);
  });
});
