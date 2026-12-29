import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { initTestI18n } from './helpers/i18n.mts';
import { InvestigationWarRoomPanel } from '@/components/InvestigationWarRoomPanel';
import { PanelLayoutManager } from '@/app/panel-layout';
import { enforceFreePanelLimit, isFreePanelCapCounted } from '@/config/panels';
import { buildMapUrl, parseMapUrlState } from '@/utils/urlState';
import { loadPanelCollapsed } from '@/utils/panel-storage';
import { getActiveScope, restoreActiveScope } from '@/services/tab-focus';
import {
  getActiveInvestigationSnapshot,
  type GetInvestigationResponse,
  type GetInvestigationUserStateResponse,
  type InvestigationRecord,
  type InvestigationsRpcClient,
  type VoteInvestigationResponse,
} from '@/services/investigations';
import type { MapLayers, PanelConfig } from '@/types';

const NOW = Date.UTC(2026, 10, 30, 15, 0, 0);

function sampleRecord(overrides: Partial<InvestigationRecord> = {}): InvestigationRecord {
  return {
    investigationId: 'inv-suez-ais-2026',
    domain: 'maritime',
    title: 'Suez northbound tanker queue divergence',
    countryIso2: 'EG',
    region: 'middle-east',
    thesisSummary: 'Dark AIS transits rose 42% over 48 hours while berth dwell fell 18%.',
    nullHypothesisSummary: 'Scheduled pilotage maintenance could explain 12% of missing transponders.',
    status: 'active',
    gateVerdicts: {
      gate1Status: 'verified',
      gate2Status: 'passed',
      gate3NoveltyDistance: 0.44,
      gate4TripwireReady: true,
      rejectionReason: '',
    },
    evidenceItems: [
      {
        evidenceId: 'ev-1',
        kind: 'sensor',
        publisherFamily: 'label:port-authority-eg',
        value: '42',
        unit: 'percent',
        factText: 'Dark AIS transits rose 42 percent over 48 hours.',
        sourceUrl: 'https://feeds.example.org/port/advisory-1',
        observedAt: NOW - 300_000,
        verdict: 'verified',
      },
      {
        evidenceId: 'ev-xss',
        kind: 'news',
        publisherFamily: 'wire:reuters',
        value: '18',
        unit: 'percent',
        factText: 'Port queue dwell dropped 18 percent.',
        sourceUrl: 'javascript:alert(1)',
        observedAt: NOW - 240_000,
        verdict: 'verified',
      },
    ],
    sensorId: 'suez-berth-queue-json',
    forecastProbability: 0.68,
    baseRateBaseline: 0.2,
    tripwireDeadline: NOW + 18 * 60 * 60 * 1000,
    tripwireCondition: 'Daily AIS dark transits stay above 30 for 72h.',
    retractionReason: '',
    createdAt: NOW - 3_600_000,
    updatedAt: NOW - 120_000,
    ...overrides,
  };
}

function sampleDetail(overrides: Partial<GetInvestigationResponse> = {}): GetInvestigationResponse {
  return {
    investigation: sampleRecord(),
    tripwire: {
      investigationId: 'inv-suez-ais-2026',
      deadlineAt: NOW + 18 * 60 * 60 * 1000,
      condition: 'Daily AIS dark transits stay above 30 for 72h.',
      status: 'armed',
      coalesceKey: 'tripwire:inv-suez-ais-2026:1',
      deferralCount: 0,
      lastCheckedAt: NOW - 60_000,
      updatedAt: NOW - 60_000,
    },
    sensor: {
      sensorId: 'suez-berth-queue-json',
      sourceDomain: 'feeds.example.org',
      format: 'json',
      status: 'active',
      pollIntervalMin: 30,
      consecutiveFailures: 0,
      quarantineReason: '',
      lastRunAt: NOW - 60_000,
      lastSuccessAt: NOW - 60_000,
      lastErrorCode: '',
      updatedAt: NOW - 60_000,
    },
    voteTallies: {
      humanSignal: 7,
      humanSlop: 1,
      agentSignal: 2,
      agentSlop: 0,
    },
    dataAvailable: true,
    unavailable: false,
    ...overrides,
  };
}

function createMockClient(overrides: Partial<InvestigationsRpcClient> = {}): InvestigationsRpcClient {
  const defaultList = [
    sampleRecord(),
    sampleRecord({
      investigationId: 'inv-panama-draft-2026',
      title: 'Panama Canal Gatun draft restriction anomaly',
      countryIso2: 'PA',
    }),
  ];
  const defaultUserState: GetInvestigationUserStateResponse = {
    pinnedInvestigationIds: ['inv-panama-draft-2026'],
    subscribedInvestigationIds: [],
    maxSubscriptions: 25,
    votes: [],
  };
  return {
    listInvestigations: vi.fn(async () => ({
      investigations: defaultList,
      fetchedAt: NOW,
      dataAvailable: true,
      unavailable: false,
    })),
    getInvestigation: vi.fn(async ({ investigationId }) => {
      if (investigationId === 'inv-panama-draft-2026') {
        return sampleDetail({
          investigation: defaultList[1],
        });
      }
      return sampleDetail();
    }),
    listZeroDaySensors: vi.fn(async () => ({
      sensors: [],
      fetchedAt: NOW,
      dataAvailable: true,
      unavailable: false,
    })),
    getSensorHealth: vi.fn(async () => ({
      dataAvailable: false,
      unavailable: false,
    })),
    getInvestigationUserState: vi.fn(async () => defaultUserState),
    subscribeInvestigationTripwire: vi.fn(async ({ investigationId, subscribed }) => ({
      investigationId,
      subscribed,
      activeSubscriptionCount: subscribed ? 1 : 0,
      maxSubscriptions: 25,
      idempotent: false,
    })),
    voteInvestigation: vi.fn(async ({ investigationId, verdict }) => ({
      investigationId,
      verdict,
      voterKind: 'human',
      tallies: {
        humanSignal: verdict === 'signal' ? 8 : 7,
        humanSlop: verdict === 'slop' ? 2 : 1,
        agentSignal: 2,
        agentSlop: 0,
      },
      idempotent: false,
    })),
    pinInvestigation: vi.fn(async ({ investigationId, pinned }) => ({
      investigationId,
      pinned,
      pinnedInvestigationIds: pinned
        ? [investigationId, 'inv-panama-draft-2026']
        : ['inv-panama-draft-2026'],
      idempotent: false,
    })),
    ...overrides,
  };
}

const panels: InvestigationWarRoomPanel[] = [];

beforeAll(async () => {
  await initTestI18n();
});

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn();
  restoreActiveScope(null);
});

afterEach(() => {
  for (const p of panels.splice(0)) p.destroy();
  document.body.replaceChildren();
  restoreActiveScope(null);
});

describe('InvestigationWarRoomPanel DOM behavior', () => {
  it('renders two-sided hypotheses, sanitized citations (stripping javascript: links), tripwire, Brier track, and sensor card', async () => {
    const client = createMockClient();
    const panel = new InvestigationWarRoomPanel({
      client,
      getEntitlement: () => ({ signedIn: true, entitled: true }),
    });
    panels.push(panel);
    document.body.append(panel.getElement());

    await panel.openInvestigation('inv-suez-ais-2026', { transient: true });

    const el = panel.getElement();
    expect(el.querySelector('[data-testid="iwr-title"]')?.textContent).toContain('Suez northbound tanker');
    expect(el.querySelector('[data-testid="iwr-thesis-card"]')?.textContent).toContain('Dark AIS transits rose 42%');
    expect(el.querySelector('[data-testid="iwr-null-card"]')?.textContent).toContain('pilotage maintenance');
    expect(el.querySelector('[data-testid="iwr-tripwire-card"]')?.textContent).toContain('stay above 30 for 72h');
    expect(el.querySelector('[data-testid="iwr-brier-card"]')?.textContent).toContain('68%');
    expect(el.querySelector('[data-testid="iwr-brier-card"]')?.textContent).toContain('20%');
    expect(el.querySelector('[data-testid="iwr-sensor-card"]')?.textContent).toContain('feeds.example.org');
    expect(el.querySelector('[data-testid="iwr-exit-war-room"]')).not.toBeNull();

    const links = Array.from(el.querySelectorAll<HTMLAnchorElement>('.iwr-evidence-link'));
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute('href')).toBe('https://feeds.example.org/port/advisory-1');
    expect(links[0]?.getAttribute('rel')).toContain('noopener');
    expect(links[0]?.getAttribute('rel')).toContain('noreferrer');
    expect(el.innerHTML).not.toContain('javascript:alert(1)');
  });

  it('renders read-only preview for Free and signed-out visitors and prompts sign-in/upgrade without mutating server state', async () => {
    const client = createMockClient();
    const onRequestSignIn = vi.fn();
    const onRequestUpgrade = vi.fn();

    const signedOutPanel = new InvestigationWarRoomPanel({
      client,
      getEntitlement: () => ({ signedIn: false, entitled: false }),
      onRequestSignIn,
      onRequestUpgrade,
    });
    panels.push(signedOutPanel);
    document.body.append(signedOutPanel.getElement());
    await signedOutPanel.openInvestigation('inv-suez-ais-2026');

    expect(signedOutPanel.getElement().querySelector('[data-testid="iwr-readonly-banner"]')).not.toBeNull();
    signedOutPanel.getElement().querySelector<HTMLButtonElement>('[data-testid="iwr-action-pin"]')?.click();
    expect(onRequestSignIn).toHaveBeenCalledTimes(1);
    expect(client.pinInvestigation).not.toHaveBeenCalled();

    const freePanel = new InvestigationWarRoomPanel({
      client,
      getEntitlement: () => ({ signedIn: true, entitled: false }),
      onRequestSignIn,
      onRequestUpgrade,
    });
    panels.push(freePanel);
    document.body.append(freePanel.getElement());
    await freePanel.openInvestigation('inv-suez-ais-2026');

    freePanel.getElement().querySelector<HTMLButtonElement>('[data-testid="iwr-action-follow"]')?.click();
    freePanel.getElement().querySelector<HTMLButtonElement>('[data-testid="iwr-action-vote-signal"]')?.click();
    expect(onRequestUpgrade).toHaveBeenCalledTimes(2);
    expect(client.subscribeInvestigationTripwire).not.toHaveBeenCalled();
    expect(client.voteInvestigation).not.toHaveBeenCalled();
  });

  it('handles entitled Pin, Follow, Vote toggles, switcher default, and 25-tripwire cap inline notice', async () => {
    const maxedSubs = Array.from({ length: 25 }, (_, i) => `inv-sub-${i}`);
    const client = createMockClient({
      getInvestigationUserState: vi.fn(async () => ({
        pinnedInvestigationIds: ['inv-panama-draft-2026'],
        subscribedInvestigationIds: maxedSubs,
        maxSubscriptions: 25,
        votes: [],
      })),
    });

    const panel = new InvestigationWarRoomPanel({
      client,
      getEntitlement: () => ({ signedIn: true, entitled: true }),
    });
    panels.push(panel);
    document.body.append(panel.getElement());

    // Opening without explicit id defaults to most-recently pinned investigation.
    await panel.fetchData();
    expect(panel.getActiveInvestigationId()).toBe('inv-panama-draft-2026');

    // Follow at 25/25 cap displays inline warning without hitting RPC.
    panel.getElement().querySelector<HTMLButtonElement>('[data-testid="iwr-action-follow"]')?.click();
    await Promise.resolve();
    expect(panel.getElement().querySelector('[data-testid="iwr-inline-notice"]')?.textContent).toContain('25/25');
    expect(client.subscribeInvestigationTripwire).not.toHaveBeenCalled();

    // Vote signal updates tally and keeps agent tallies visible separately.
    panel.getElement().querySelector<HTMLButtonElement>('[data-testid="iwr-action-vote-signal"]')?.click();
    await vi.waitFor(() => {
      expect(client.voteInvestigation).toHaveBeenCalledWith(
        expect.objectContaining({ investigationId: 'inv-panama-draft-2026', verdict: 'signal' }),
      );
      expect(panel.getElement().querySelector('[data-testid="iwr-action-vote-signal"]')?.getAttribute('aria-pressed')).toBe('true');
    });
    expect(panel.getElement().querySelector('[data-testid="iwr-agent-tallies"]')?.textContent).toContain('Agents: 2S/0X');
  });

  it('shows retracted notice, quarantined sensor unavailable badge, nonexistent notice, and preserves loaded data on refresh error (_hasData guard)', async () => {
    let failNext = false;
    const client = createMockClient({
      getInvestigation: vi.fn(async ({ investigationId }) => {
        if (failNext) throw new Error('network_timeout');
        if (investigationId === 'inv-retracted') {
          return sampleDetail({
            investigation: sampleRecord({
              investigationId: 'inv-retracted',
              status: 'retracted',
              retractionReason: 'source_schema_corrupted',
            }),
            sensor: {
              sensorId: 'bad-sensor',
              sourceDomain: 'bad.example.org',
              format: 'csv',
              status: 'quarantined',
              pollIntervalMin: 60,
              consecutiveFailures: 3,
              quarantineReason: 'ssrf_denied',
              lastRunAt: NOW,
              lastSuccessAt: 0,
              lastErrorCode: 'ssrf_denied',
              updatedAt: NOW,
            },
          });
        }
        return {
          dataAvailable: false,
          unavailable: false,
        };
      }),
    });

    const panel = new InvestigationWarRoomPanel({
      client,
      getEntitlement: () => ({ signedIn: true, entitled: true }),
    });
    panels.push(panel);
    document.body.append(panel.getElement());

    await panel.openInvestigation('inv-retracted');
    expect(panel.getElement().querySelector('[data-testid="iwr-retracted-banner"]')?.textContent).toContain('source_schema_corrupted');
    expect(panel.getElement().querySelector('[data-testid="iwr-sensor-unavailable-badge"]')?.textContent).toContain('ssrf_denied');

    // Refresh error must NOT wipe the already-loaded investigation.
    failNext = true;
    await panel.fetchData();
    expect(panel.getElement().querySelector('[data-testid="iwr-title"]')).not.toBeNull();
    expect(panel.getElement().querySelector('[data-testid="iwr-inline-notice"]')?.textContent).toContain('network_timeout');

    failNext = false;
    await panel.openInvestigation('inv-does-not-exist');
    expect(panel.getElement().querySelector('[data-testid="iwr-not-found"]')?.textContent).toContain('inv-does-not-exist');
  });
});

describe('War Room free-tier cap exemption, URL state, and transient overlay snapshot', () => {
  it('exempts investigation-war-room from free-tier panel counting and clamping', () => {
    expect(isFreePanelCapCounted('investigation-war-room', {})).toBe(false);

    const settings: Record<string, PanelConfig> = {
      'investigation-war-room': { name: 'Investigation War Room', enabled: true, priority: 99 },
    };
    for (let i = 0; i < 45; i++) {
      settings[`panel-${String(i).padStart(2, '0')}`] = { name: `Panel ${i}`, enabled: true, priority: 1 };
    }
    const clamped = enforceFreePanelLimit(settings, false, 'full');
    expect(clamped['investigation-war-room']?.enabled).toBe(true);
  });

  it('parses ?investigation=<id> and preserves it in buildMapUrl only while active', () => {
    const emptyLayers = {} as MapLayers;
    const parsed = parseMapUrlState('?investigation=inv-suez-01&view=mena', emptyLayers);
    expect(parsed.investigation).toBe('inv-suez-01');
    expect(parseMapUrlState('?investigation=../bad', emptyLayers).investigation).toBeUndefined();

    const withInv = buildMapUrl('https://finance.worldmonitor.app/dashboard', {
      view: 'mena',
      zoom: 4,
      timeRange: '24h',
      layers: emptyLayers,
      investigation: 'inv-suez-01',
    });
    expect(new URL(withInv).searchParams.get('investigation')).toBe('inv-suez-01');

    const withoutInv = buildMapUrl('https://finance.worldmonitor.app/dashboard', {
      view: 'mena',
      zoom: 4,
      timeRange: '24h',
      layers: emptyLayers,
    });
    expect(new URL(withoutInv).searchParams.get('investigation')).toBeNull();
  });

  it('snapshots and restores camera, layers, TabScope, and panel visibility on transient overlay exit with zero localStorage writes', () => {
    const setLayers = vi.fn();
    const setCenter = vi.fn();
    const setView = vi.fn();
    const syncUrlState = vi.fn();
    const revealed: string[] = [];
    const onReveal = (ev: Event) => {
      revealed.push((ev as CustomEvent<{ panelId?: string }>).detail?.panelId ?? '');
    };
    window.addEventListener('wm:reveal-panel', onReveal);

    restoreActiveScope({ countries: ['FR'], includeNeighbours: false });

    const client = createMockClient();
    const warRoom = new InvestigationWarRoomPanel({
      client,
      getEntitlement: () => ({ signedIn: false, entitled: false }),
    });
    panels.push(warRoom);
    warRoom.setCollapsed(true);

    // Begin asserting zero localStorage writes only after pre-existing state is seeded.
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    const placeholder = document.createElement('div');
    placeholder.className = 'panel-placeholder hidden';
    placeholder.dataset.panel = 'investigation-war-room';
    document.body.append(placeholder);

    try {
      const layout = Object.create(PanelLayoutManager.prototype) as PanelLayoutManager;
      const initialLayers = { conflicts: true, ais: false } as unknown as MapLayers;
      const panelSettings: Record<string, PanelConfig> = {
        'investigation-war-room': { name: 'Investigation War Room', enabled: false, priority: 2 },
      };

      const deferredMounts = new Map<string, { placeholder: HTMLElement; mounted: boolean; loading: boolean; mount: () => void }>();
      let mountTriggered = 0;
      deferredMounts.set('investigation-war-room', {
        placeholder,
        mounted: false,
        loading: false,
        mount: () => { mountTriggered += 1; },
      });

      Reflect.set(layout, 'ctx', {
        isDestroyed: false,
        panels: {},
        panelSettings,
        mapLayers: { ...initialLayers },
        activeInvestigationOverlayId: null,
        map: {
          getState: () => ({ view: 'eu', zoom: 5, timeRange: '24h', layers: initialLayers }),
          getCenter: () => ({ lat: 48.85, lon: 2.35 }),
          setLayers,
          setCenter,
          setView,
        },
      });
      Reflect.set(layout, 'pendingStorageFacilityId', null);
      Reflect.set(layout, 'pendingInvestigationDelivery', null);
      Reflect.set(layout, 'investigationOverlaySnapshot', null);
      Reflect.set(layout, 'deferredPanelMounts', deferredMounts);
      Reflect.set(layout, 'missionPreviews', new Map());
      Reflect.set(layout, 'mountDeferredPanel', (key: string) => {
        const entry = deferredMounts.get(key);
        if (!entry || entry.mounted || entry.loading) return false;
        entry.loading = true;
        entry.mount();
        // Return false to exercise applyPanelSettings' placeholder visibility reconciliation branch.
        return false;
      });
      Reflect.set(layout, 'observePanelForHydration', () => {});
      Reflect.set(layout, 'scheduleHydrationForPanelElement', () => {});
      Reflect.set(layout, 'callbacks', { primeVisiblePanelData: () => {}, syncUrlState });

      // Open transient overlay before panel is mounted — real applyPanelSettings() unhides placeholder without mutating panelSettings.
      layout.openInvestigationWarRoom('inv-suez-ais-2026', { transient: true });
      expect((Reflect.get(layout, 'ctx') as { activeInvestigationOverlayId: string | null }).activeInvestigationOverlayId).toBe('inv-suez-ais-2026');
      expect(panelSettings['investigation-war-room']?.enabled).toBe(false);
      expect(placeholder.classList.contains('hidden')).toBe(false);
      expect(mountTriggered).toBe(1);

      // Mount deferred panel (visible -> scrollIntoView called).
      document.body.append(warRoom.getElement());
      vi.spyOn(warRoom, 'isVisibleToUser').mockReturnValue(true);
      (Reflect.get(layout, 'ctx') as { panels: Record<string, unknown> }).panels['investigation-war-room'] = warRoom;
      (layout as unknown as { afterPanelMounted(key: string, panel: InvestigationWarRoomPanel): void })
        .afterPanelMounted('investigation-war-room', warRoom);

      expect(revealed).toEqual(['investigation-war-room']);
      expect(warRoom.isCollapsed()).toBe(false);
      expect(warRoom.getElement().scrollIntoView).toHaveBeenCalled();

      // Simulate transient scope narrowing and map layer mutation while viewing.
      restoreActiveScope({ countries: ['EG'], includeNeighbours: false });
      (Reflect.get(layout, 'ctx') as { mapLayers: MapLayers }).mapLayers = { conflicts: false, ais: true } as unknown as MapLayers;

      // Exit overlay restores snapshot and hides placeholder + panel via real applyPanelSettings without mutating panelSettings or localStorage.
      layout.exitInvestigationOverlay();
      expect((Reflect.get(layout, 'ctx') as { activeInvestigationOverlayId: string | null }).activeInvestigationOverlayId).toBeNull();
      expect(panelSettings['investigation-war-room']?.enabled).toBe(false);
      expect(placeholder.classList.contains('hidden')).toBe(true);
      expect(warRoom.getElement().classList.contains('hidden')).toBe(true);
      expect(getActiveScope()?.countries).toEqual(['FR']);
      expect(setLayers).toHaveBeenCalledWith(initialLayers);
      expect(setCenter).toHaveBeenCalledWith(48.85, 2.35, 5);
      expect(setItemSpy).not.toHaveBeenCalled();

      // Promote transient overlay to pinned restores TabScope and clears snapshot cleanly.
      layout.openInvestigationWarRoom('inv-suez-ais-2026', { transient: true });
      restoreActiveScope({ countries: ['EG'], includeNeighbours: false });
      layout.promoteInvestigationOverlayToPinned();
      expect((Reflect.get(layout, 'ctx') as { activeInvestigationOverlayId: string | null }).activeInvestigationOverlayId).toBeNull();
      expect(Reflect.get(layout, 'investigationOverlaySnapshot')).toBeNull();
      expect(getActiveScope()?.countries).toEqual(['FR']);
    } finally {
      window.removeEventListener('wm:reveal-panel', onReveal);
      placeholder.remove();
      setItemSpy.mockRestore();
    }
  });

  it('guards against late fetch resurrection after exit, mid-vote switch overwrites, list-fetch errors, and syncs WebMCP events', async () => {
    let resolveDetailA!: (res: GetInvestigationResponse) => void;
    let markDetailAStarted!: () => void;
    const detailAStarted = new Promise<void>((resolve) => { markDetailAStarted = resolve; });
    const detailAPromise = new Promise<GetInvestigationResponse>((resolve) => { resolveDetailA = resolve; });
    let resolveVoteA!: (res: VoteInvestigationResponse) => void;
    const voteAPromise = new Promise<VoteInvestigationResponse>((resolve) => { resolveVoteA = resolve; });

    const detailB = sampleDetail({
      investigation: { ...sampleDetail().investigation!, investigationId: 'inv-second-2026', title: 'Second Dossier' },
      voteTallies: { humanSignal: 9, humanSlop: 0, agentSignal: 0, agentSlop: 0 },
    });

    const client = createMockClient({
      getInvestigation: vi.fn(async ({ investigationId }) => {
        if (investigationId === 'inv-suez-ais-2026') {
          markDetailAStarted();
          return detailAPromise;
        }
        return detailB;
      }),
      voteInvestigation: vi.fn(async () => voteAPromise),
    });

    const panel = new InvestigationWarRoomPanel({
      client,
      getEntitlement: () => ({ signedIn: true, entitled: true }),
    });
    panels.push(panel);
    document.body.append(panel.getElement());

    // 1. In-flight detail fetch cancelled by cancelPendingOverlayFetch never resurrects ActiveInvestigationSnapshot
    // and leaves hasStartedFetch() false so enabling the panel later still triggers a normal load.
    const pendingOpen = panel.openInvestigation('inv-suez-ais-2026', { transient: true });
    await detailAStarted;
    expect(panel.hasStartedFetch()).toBe(true);
    panel.cancelPendingOverlayFetch();
    expect(panel.hasStartedFetch()).toBe(false);
    resolveDetailA(sampleDetail());
    await pendingOpen;
    expect(getActiveInvestigationSnapshot()).toBeNull();
    expect(panel.hasStartedFetch()).toBe(false);

    // 2. Switching investigations mid-vote does not overwrite the newly loaded dossier's tallies.
    await panel.openInvestigation('inv-suez-ais-2026', { transient: false });
    const voteBtn = panel.getElement().querySelector<HTMLButtonElement>('[data-testid="iwr-action-vote-signal"]');
    voteBtn?.click();
    await panel.openInvestigation('inv-second-2026', { transient: false });
    resolveVoteA({
      investigationId: 'inv-suez-ais-2026',
      verdict: 'signal',
      voterKind: 'human',
      tallies: { humanSignal: 99, humanSlop: 0, agentSignal: 0, agentSlop: 0 },
      idempotent: false,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(panel.getElement().textContent).toContain('Signal (9)');
    expect(panel.getElement().textContent).not.toContain('Signal (99)');

    // 3. External WebMCP pin/tripwire/vote events sync the open War Room & ActiveInvestigationSnapshot.
    window.dispatchEvent(new CustomEvent('wm:investigation-pinned', {
      detail: { investigationId: 'inv-second-2026', pinned: true, pinnedInvestigationIds: ['inv-second-2026'] },
    }));
    window.dispatchEvent(new CustomEvent('wm:investigation-tripwire-updated', {
      detail: { investigationId: 'inv-second-2026', subscribed: true, maxSubscriptions: 25 },
    }));
    window.dispatchEvent(new CustomEvent('wm:investigation-voted', {
      detail: {
        investigationId: 'inv-second-2026',
        verdict: 'slop',
        voterKind: 'agent',
        tallies: { humanSignal: 9, humanSlop: 0, agentSignal: 0, agentSlop: 1 },
      },
    }));
    expect(getActiveInvestigationSnapshot()?.pinned).toBe(true);
    expect(getActiveInvestigationSnapshot()?.following).toBe(true);
    expect(panel.getElement().textContent).toContain('Agents: 0S/1X');

    // 4. Swallowed list-fetch error when no activeInvestigationId renders error/retry state instead of empty state.
    const failingClient = createMockClient({
      listInvestigations: vi.fn(async () => { throw new Error('network down'); }),
    });
    const failingPanel = new InvestigationWarRoomPanel({
      client: failingClient,
      getEntitlement: () => ({ signedIn: false, entitled: false }),
    });
    panels.push(failingPanel);
    document.body.append(failingPanel.getElement());
    await failingPanel.fetchData();
    expect(failingPanel.getElement().textContent).toContain('Unable to load investigation data');
    expect(failingPanel.getElement().querySelector('[data-testid="iwr-empty-state"]')).toBeNull();
  });

  it('discards stale private reads and mutations after sign-out or account switch, and preserves selected investigation on failed switch', async () => {
    let entitlement = { signedIn: true, entitled: true, userId: 'user_a' as string | null };
    let resolveUserState!: (value: GetInvestigationUserStateResponse) => void;
    let resolvePin!: (value: { investigationId: string; pinned: boolean; pinnedInvestigationIds: string[]; idempotent: boolean }) => void;
    let failSecond = false;

    const client = createMockClient({
      getInvestigationUserState: vi.fn(() => new Promise<GetInvestigationUserStateResponse>((resolve) => {
        resolveUserState = resolve;
      })),
      pinInvestigation: vi.fn(() => new Promise<{ investigationId: string; pinned: boolean; pinnedInvestigationIds: string[]; idempotent: boolean }>((resolve) => {
        resolvePin = resolve;
      })),
      getInvestigation: vi.fn(async ({ investigationId }) => {
        if (investigationId === 'inv-second-2026' && failSecond) {
          throw new Error('upstream_502');
        }
        return sampleDetail({
          investigation: sampleRecord({ investigationId, title: `Title ${investigationId}` }),
        });
      }),
    });

    const panel = new InvestigationWarRoomPanel({
      client,
      getEntitlement: () => entitlement,
    });
    panels.push(panel);
    document.body.append(panel.getElement());

    // Start fetch as user_a, sign out before user-state resolves: stale private state must be ignored.
    const pendingFetch = panel.openInvestigation('inv-suez-ais-2026', { transient: false });
    entitlement = { signedIn: false, entitled: false, userId: null };
    resolveUserState({
      pinnedInvestigationIds: ['inv-suez-ais-2026'],
      subscribedInvestigationIds: ['inv-suez-ais-2026'],
      maxSubscriptions: 25,
      votes: [{ investigationId: 'inv-suez-ais-2026', verdict: 'signal', voterKind: 'human', updatedAt: NOW }],
    });
    await pendingFetch;
    expect(getActiveInvestigationSnapshot()?.pinned).toBe(false);
    expect(getActiveInvestigationSnapshot()?.following).toBe(false);

    // Failed switch from loaded A -> B must restore activeInvestigationId to A so picker & actions match.
    failSecond = true;
    await panel.openInvestigation('inv-second-2026', { transient: false });
    expect(panel.getActiveInvestigationId()).toBe('inv-suez-ais-2026');
    expect(panel.getElement().querySelector('[data-testid="iwr-inline-notice"]')?.textContent).toContain('upstream_502');

    // Start pin as user_b, then switch to user_c before pin resolves: stale pin must not mutate or emit event.
    entitlement = { signedIn: true, entitled: true, userId: 'user_b' };
    const pinnedEvents: unknown[] = [];
    const onPinned = (ev: Event) => pinnedEvents.push((ev as CustomEvent).detail);
    window.addEventListener('wm:investigation-pinned', onPinned);
    try {
      const pinBtn = panel.getElement().querySelector<HTMLButtonElement>('[data-testid="iwr-action-pin"]');
      pinBtn?.click();
      entitlement = { signedIn: true, entitled: true, userId: 'user_c' };
      resolvePin({
        investigationId: 'inv-suez-ais-2026',
        pinned: true,
        pinnedInvestigationIds: ['inv-suez-ais-2026'],
        idempotent: false,
      });
      await vi.waitFor(() => {
        expect(panel.getElement().querySelector<HTMLButtonElement>('[data-testid="iwr-action-pin"]')?.disabled).toBe(false);
      });
      expect(pinnedEvents).toHaveLength(0);
      expect(getActiveInvestigationSnapshot()?.pinned).toBe(false);
    } finally {
      window.removeEventListener('wm:investigation-pinned', onPinned);
    }
  });

  it('guards unavailable refresh, switch-in-progress actions, vote tallies during detail refresh, closed snapshot ownership, and persistent expand after transient reveal', async () => {
    let detailCallCount = 0;
    let resolveSwitchDetail!: (value: GetInvestigationResponse) => void;
    let resolveRefreshDetail!: (value: GetInvestigationResponse) => void;
    let markRefreshStarted!: () => void;
    const refreshStarted = new Promise<void>((resolve) => {
      markRefreshStarted = resolve;
    });
    let markSwitchStarted!: () => void;
    const switchStarted = new Promise<void>((resolve) => {
      markSwitchStarted = resolve;
    });

    const client = createMockClient({
      getInvestigation: vi.fn(({ investigationId }) => {
        detailCallCount += 1;
        if (investigationId === 'inv-second-2026') {
          return new Promise<GetInvestigationResponse>((resolve) => {
            resolveSwitchDetail = resolve;
            markSwitchStarted();
          });
        }
        if (detailCallCount === 2) {
          return Promise.resolve({ dataAvailable: false, unavailable: true });
        }
        if (detailCallCount === 3) {
          return new Promise<GetInvestigationResponse>((resolve) => {
            resolveRefreshDetail = resolve;
            markRefreshStarted();
          });
        }
        return Promise.resolve(sampleDetail({
          investigation: sampleRecord({ investigationId }),
          voteTallies: { humanSignal: 5, humanSlop: 1, agentSignal: 0, agentSlop: 0 },
        }));
      }),
    });

    const panel = new InvestigationWarRoomPanel({
      client,
      getEntitlement: () => ({ signedIn: true, entitled: true, userId: 'user_a' }),
    });
    panels.push(panel);
    document.body.append(panel.getElement());

    // Initial load succeeds with 5 signal votes.
    await panel.openInvestigation('inv-suez-ais-2026', { transient: true });
    expect(panel.getElement().querySelector('[data-testid="iwr-title"]')?.textContent).toBeTruthy();

    // Unavailable refresh envelope must preserve loaded dossier and show inline notice.
    await panel.fetchData();
    expect(panel.getElement().querySelector('[data-testid="iwr-title"]')?.textContent).toBeTruthy();
    expect(panel.getElement().querySelector('[data-testid="iwr-inline-notice"]')?.textContent).toContain('temporarily unavailable');

    // Vote event completing while a detail refresh is in flight must not be overwritten by pre-vote tallies.
    const refreshPromise = panel.fetchData();
    await refreshStarted;
    window.dispatchEvent(new CustomEvent('wm:investigation-voted', {
      detail: {
        investigationId: 'inv-suez-ais-2026',
        verdict: 'signal',
        voterKind: 'human',
        tallies: { humanSignal: 6, humanSlop: 1, agentSignal: 0, agentSlop: 0 },
      },
    }));
    resolveRefreshDetail(sampleDetail({
      investigation: sampleRecord({ investigationId: 'inv-suez-ais-2026' }),
      voteTallies: { humanSignal: 5, humanSlop: 1, agentSignal: 0, agentSlop: 0 },
    }));
    await refreshPromise;
    expect(panel.getElement().textContent).toContain('Signal (6)');

    // Switching to another investigation disables dossier action buttons while keeping Exit enabled.
    const switchPromise = panel.openInvestigation('inv-second-2026', { transient: true });
    expect(panel.getElement().querySelector<HTMLButtonElement>('[data-testid="iwr-action-vote-signal"]')?.disabled).toBe(true);
    expect(panel.getElement().querySelector<HTMLButtonElement>('[data-testid="iwr-exit-war-room"]')?.disabled).toBe(false);
    await switchStarted;
    resolveSwitchDetail(sampleDetail({
      investigation: sampleRecord({ investigationId: 'inv-second-2026', title: 'Second Dossier' }),
    }));
    await switchPromise;
    expect(panel.getElement().querySelector<HTMLButtonElement>('[data-testid="iwr-action-vote-signal"]')?.disabled).toBe(false);

    // After cancelPendingOverlayFetch() (disabled War Room closed), external events must not republish snapshot.
    panel.cancelPendingOverlayFetch();
    expect(getActiveInvestigationSnapshot()).toBeNull();
    window.dispatchEvent(new CustomEvent('wm:investigation-pinned', {
      detail: { investigationId: 'inv-second-2026', pinned: true, pinnedInvestigationIds: ['inv-second-2026'] },
    }));
    expect(getActiveInvestigationSnapshot()).toBeNull();

    // Persistent setCollapsed(false) after transient { persist: false } expand updates saved storage.
    panel.setCollapsed(true);
    expect(panel.isCollapsed()).toBe(true);
    expect(loadPanelCollapsed()['investigation-war-room']).toBe(true);
    expect(panel.setCollapsed(false, { persist: false })).toEqual({ ok: true, persisted: false });
    expect(panel.isCollapsed()).toBe(false);
    expect(loadPanelCollapsed()['investigation-war-room']).toBe(true);
    const persistedAfterTransient = panel.setCollapsed(false);
    expect(persistedAfterTransient).toEqual({ ok: true, persisted: true });
    expect(loadPanelCollapsed()['investigation-war-room']).toBeFalsy();
    const freshPanel = new InvestigationWarRoomPanel({
      client,
      getEntitlement: () => ({ signedIn: false, entitled: false }),
    });
    panels.push(freshPanel);
    expect(freshPanel.isCollapsed()).toBe(false);
  });
});
