import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/i18n', () => ({
  t: (key: string) => key,
}));

vi.mock('@/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils')>();
  return {
    ...actual,
    isMobileDevice: () => false,
  };
});

import { BreakingNewsBanner } from '@/components/BreakingNewsBanner';
import {
  checkBatchForBreakingAlerts,
  destroyBreakingNewsAlerts,
  type BreakingAlert,
} from '@/services/breaking-news-alerts';
import {
  PHYSICAL_VERIFY_ENDPOINT,
  buildVerifyClaimHref,
  clearBreakingPhysicalVerdictCache,
  describePhysicalBadge,
  isPhysicalEnrichmentEligible,
  type PhysicalBadgeVerdict,
} from '@/services/physical-verdict-badge';
import type { NewsItem } from '@/types';

function emitAlert(overrides: Partial<BreakingAlert> = {}): BreakingAlert {
  const alert: BreakingAlert = {
    id: `alert-${Math.random().toString(36).slice(2, 8)}`,
    headline: 'Storage depot fire reported near Bandar Abbas',
    source: 'Reuters',
    threatLevel: 'critical',
    timestamp: new Date(Date.UTC(2026, 10, 10, 12, 0, 0)),
    origin: 'rss_alert',
    corroboration: { state: 'corroborated', publishers: 2 },
    ...overrides,
  };
  document.dispatchEvent(new CustomEvent<BreakingAlert>('wm:breaking-news', { detail: alert }));
  return alert;
}

describe('breaking-news physical corroboration badges (#11766)', () => {
  let banner: BreakingNewsBanner | null = null;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    clearBreakingPhysicalVerdictCache();
    destroyBreakingNewsAlerts();
    localStorage.clear();
    document.body.replaceChildren();
    vi.stubGlobal(
      'Audio',
      class {
        public volume = 0;
        public currentTime = 0;
        public play = vi.fn().mockResolvedValue(undefined);
      },
    );
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    banner?.destroy();
    banner = null;
    clearBreakingPhysicalVerdictCache();
    destroyBreakingNewsAlerts();
    localStorage.clear();
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  });

  it('maps every physical state to expected badge metadata and hides unavailable', () => {
    const claim = 'Tanker struck in Strait of Hormuz';
    const cases: Array<[PhysicalBadgeVerdict, string | null, string | null]> = [
      [{ state: 'sensor-corroborated', corroboratedModalities: ['maritime', 'thermal'], degraded: false }, 'Sensor-Corroborated', 'corroborated'],
      [{ state: 'observed-quiet', corroboratedModalities: [], degraded: false }, 'Observed Quiet', 'quiet'],
      [{ state: 'contested-or-recycled', corroboratedModalities: ['thermal'], degraded: false }, 'Recycled / Contested', 'contested'],
      [{ state: 'media-only-unconfirmed', corroboratedModalities: [], degraded: false }, 'Media-Only (Unconfirmed)', 'media-only'],
      [{ state: 'sensors-blind', corroboratedModalities: [], degraded: false }, 'Sensors Blind', 'blind'],
      [{ state: 'unavailable', corroboratedModalities: [], degraded: true }, null, null],
    ];

    for (const [verdict, expectedLabel, expectedTone] of cases) {
      const display = describePhysicalBadge(verdict, claim, {
        lat: 26.56,
        lon: 56.25,
        claimedAtMs: Date.UTC(2026, 10, 10, 12, 0, 0),
      });
      if (expectedLabel === null) {
        expect(display).toBeNull();
      } else {
        expect(display?.label).toBe(expectedLabel);
        expect(display?.tone).toBe(expectedTone);
        expect(display?.href).toContain('/verify?claim=Tanker+struck+in+Strait+of+Hormuz');
        expect(display?.href).toContain('lat=26.56');
        expect(display?.href).toContain('lon=56.25');
      }
    }

    const unsafeHref = buildVerifyClaimHref('Claim with bad coords', {
      lat: 999,
      lon: 10,
      claimedAtMs: Date.UTC(1995, 0, 1),
    });
    expect(unsafeHref).toBe('/verify?claim=Claim+with+bad+coords');

    const tauriWindow = window as unknown as { __TAURI__?: unknown };
    tauriWindow.__TAURI__ = {};
    try {
      const desktopHref = buildVerifyClaimHref('Claim with bad coords');
      expect(desktopHref).toBe('https://worldmonitor.app/verify?claim=Claim+with+bad+coords');
    } finally {
      delete tauriWindow.__TAURI__;
    }
  });

  it('renders pre-attached physical verdicts without issuing network requests and stops row panel scroll on click', () => {
    banner = new BreakingNewsBanner();
    const revealPanel = vi.fn();
    window.addEventListener('wm:reveal-panel', revealPanel);

    emitAlert({
      id: 'pre-corroborated',
      headline: 'Port terminal blaze confirmed by VIIRS',
      physicalVerdict: {
        state: 'sensor-corroborated',
        corroboratedModalities: ['thermal'],
        degraded: false,
      },
      lat: 27.18,
      lon: 56.27,
    });
    emitAlert({
      id: 'pre-unavailable',
      headline: 'Feed outage test alert',
      threatLevel: 'high',
      physicalVerdict: {
        state: 'unavailable',
        corroboratedModalities: [],
        degraded: true,
      },
    });

    expect(fetchMock).not.toHaveBeenCalled();

    const corroboratedBadge = document.querySelector<HTMLAnchorElement>(
      '[data-alert-id="pre-corroborated"] .physical-corroboration-badge',
    );
    expect(corroboratedBadge).not.toBeNull();
    expect(corroboratedBadge?.textContent).toBe('Sensor-Corroborated');
    expect(corroboratedBadge?.className).toContain('physical-corroboration-badge--corroborated');
    expect(corroboratedBadge?.getAttribute('href')).toContain('/verify?claim=Port+terminal+blaze+confirmed+by+VIIRS');
    expect(corroboratedBadge?.getAttribute('target')).toBe('_blank');
    expect(corroboratedBadge?.getAttribute('rel')).toContain('noopener');
    expect(corroboratedBadge?.title).toContain('Thermal');

    corroboratedBadge!.addEventListener('click', (e) => e.preventDefault());
    corroboratedBadge!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(revealPanel).not.toHaveBeenCalled();

    document
      .querySelector<HTMLElement>('[data-alert-id="pre-corroborated"]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(revealPanel).toHaveBeenCalledTimes(1);

    expect(
      document.querySelector('[data-alert-id="pre-unavailable"] .physical-corroboration-badge'),
    ).toBeNull();

    window.removeEventListener('wm:reveal-panel', revealPanel);
  });

  it('asynchronously enriches geolocated and critical physicalLookup alerts, caches clean verdicts, and skips OREF/non-eligible alerts', async () => {
    fetchMock.mockImplementation(async () =>
      new Response(
        JSON.stringify({
          physicalState: 'sensor-corroborated',
          observations: [{ modality: 'maritime', state: 'corroborated' }],
          mediaOrigins: [],
          verdictTrace: { finalState: 'sensor-corroborated' },
          degraded: false,
          caveat: 'observability caveat',
          generatedAtMs: Date.now(),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    banner = new BreakingNewsBanner();

    // Eligible via explicit coordinates
    emitAlert({
      id: 'geo-1',
      headline: 'Commercial tanker struck south of Suez',
      lat: 29.9,
      lon: 32.55,
      threatLevel: 'high',
    });

    await vi.waitFor(() => {
      const badge = document.querySelector('[data-alert-id="geo-1"] .physical-corroboration-badge');
      expect(badge?.textContent).toBe('Sensor-Corroborated');
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(PHYSICAL_VERIFY_ENDPOINT);
    expect(JSON.parse(String(init.body))).toMatchObject({
      claim: 'Commercial tanker struck south of Suez',
      lat: 29.9,
      lon: 32.55,
      mediaUrls: [],
    });

    // Duplicate alert with same parameters uses in-memory cache (no extra fetch)
    emitAlert({
      id: 'geo-1-repeat',
      headline: 'Commercial tanker struck south of Suez',
      lat: 29.9,
      lon: 32.55,
      threatLevel: 'high',
    });
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-alert-id="geo-1-repeat"] .physical-corroboration-badge')?.textContent,
      ).toBe('Sensor-Corroborated');
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Critical alert with physicalLookup omits fake lat/lon when alert lacks explicit coords
    emitAlert({
      id: 'lookup-only',
      headline: 'Major grid outage strikes Kyiv region',
      physicalLookup: true,
    });
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-alert-id="lookup-only"] .physical-corroboration-badge')?.textContent,
      ).toBe('Sensor-Corroborated');
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const lookupBody = JSON.parse(String((fetchMock.mock.calls[1]![1] as RequestInit).body));
    expect(lookupBody.lat).toBeUndefined();
    expect(lookupBody.lon).toBeUndefined();

    // Non-eligible high RSS alert and OREF siren make zero fetch calls
    emitAlert({
      id: 'plain-high',
      headline: 'Diplomatic statement released after summit',
      threatLevel: 'high',
    });
    emitAlert({
      id: 'oref-1',
      headline: 'Rocket alert — Ashdod',
      origin: 'oref_siren',
      lat: 31.8,
      lon: 34.65,
    });
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('aborts in-flight enrichment on dismiss and does not cache degraded responses', async () => {
    const signals: AbortSignal[] = [];
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return new Promise(() => {});
    });

    banner = new BreakingNewsBanner();
    emitAlert({
      id: 'dismissed-early',
      headline: 'Refinery fire near Khorramshahr',
      physicalLookup: true,
    });

    await vi.waitFor(() => expect(signals).toHaveLength(1));
    expect(signals[0]!.aborted).toBe(false);

    document.querySelector<HTMLButtonElement>('[data-alert-id="dismissed-early"] .breaking-alert-dismiss')!.click();
    expect(signals[0]!.aborted).toBe(true);

    // Degraded responses render nothing (for unavailable) or are never cached
    fetchMock.mockImplementationOnce(async () =>
      new Response(
        JSON.stringify({
          physicalState: 'media-only-unconfirmed',
          observations: [],
          mediaOrigins: [],
          verdictTrace: { finalState: 'media-only-unconfirmed' },
          degraded: true,
          caveat: 'degraded',
          generatedAtMs: Date.now(),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    fetchMock.mockImplementationOnce(async () =>
      new Response(
        JSON.stringify({
          physicalState: 'observed-quiet',
          observations: [{ modality: 'thermal', state: 'quiet' }],
          mediaOrigins: [],
          verdictTrace: { finalState: 'observed-quiet' },
          degraded: false,
          caveat: 'clean',
          generatedAtMs: Date.now(),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    emitAlert({
      id: 'degraded-then-clean-1',
      headline: 'Storage fire near Tobruk',
      physicalLookup: true,
    });
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-alert-id="degraded-then-clean-1"] .physical-corroboration-badge')?.textContent,
      ).toBe('Media-Only (Unconfirmed)');
    });

    emitAlert({
      id: 'degraded-then-clean-2',
      headline: 'Storage fire near Tobruk',
      physicalLookup: true,
    });
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-alert-id="degraded-then-clean-2"] .physical-corroboration-badge')?.textContent,
      ).toBe('Observed Quiet');
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('checkBatchForBreakingAlerts marks critical/located items for physicalLookup without copying heuristic coords', () => {
    const dispatched: BreakingAlert[] = [];
    const listener = (event: Event) => dispatched.push((event as CustomEvent<BreakingAlert>).detail);
    document.addEventListener('wm:breaking-news', listener);
    try {
      const heuristicItem: NewsItem = {
        source: 'Reuters World',
        title: 'Airspace emergency closes Beirut airport runway',
        link: 'https://example.com/beirut-notam',
        pubDate: new Date(),
        isAlert: true,
        lat: 33.89,
        lon: 35.5,
        locationName: 'Beirut',
        threat: { level: 'critical', category: 'conflict', confidence: 0.92, source: 'llm' },
        corroborationCount: 3,
      };
      checkBatchForBreakingAlerts([heuristicItem]);
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]?.physicalLookup).toBe(true);
      expect(dispatched[0]?.locationName).toBe('Beirut');
      expect(dispatched[0]?.lat).toBeUndefined();
      expect(dispatched[0]?.lon).toBeUndefined();
    } finally {
      document.removeEventListener('wm:breaking-news', listener);
    }
  });

  it('rejects general non-physical alerts and quantizes claimedAtMs into 5-minute buckets for cache sharing', async () => {
    expect(
      isPhysicalEnrichmentEligible({
        headline: 'Transit workers labor strike enters fifth day',
        lat: 48.85,
        lon: 2.35,
      }),
    ).toBe(false);
    expect(
      isPhysicalEnrichmentEligible({
        headline: 'Cyberattack hits municipal billing portal',
        physicalLookup: true,
      }),
    ).toBe(false);
    expect(
      isPhysicalEnrichmentEligible({
        headline: 'Refinery fire reported near Bandar Abbas',
        lat: 27.18,
        lon: 56.27,
      }),
    ).toBe(true);

    banner = new BreakingNewsBanner();
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          physicalState: 'observed-quiet',
          observations: [{ modality: 'thermal', state: 'quiet' }],
          mediaOrigins: [],
          verdictTrace: { finalState: 'observed-quiet' },
          degraded: false,
          caveat: 'clean',
          generatedAtMs: Date.now(),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const bucketBase = Date.UTC(2026, 10, 10, 12, 0, 0);
    emitAlert({
      id: 'bucket-1',
      headline: 'Refinery fire near Abadan',
      lat: 30.35,
      lon: 48.28,
      timestamp: new Date(bucketBase + 15_000),
    });
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-alert-id="bucket-1"] .physical-corroboration-badge')?.textContent,
      ).toBe('Observed Quiet');
    });

    emitAlert({
      id: 'bucket-2',
      headline: 'Refinery fire near Abadan',
      lat: 30.35,
      lon: 48.28,
      timestamp: new Date(bucketBase + 120_000),
    });
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-alert-id="bucket-2"] .physical-corroboration-badge')?.textContent,
      ).toBe('Observed Quiet');
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const reqInit = fetchMock.mock.calls[0]?.[1] as { body?: string } | undefined;
    const reqBody = JSON.parse(String(reqInit?.body ?? '{}')) as { claimedAtMs?: number };
    expect(reqBody.claimedAtMs).toBe(bucketBase);
  });
});
