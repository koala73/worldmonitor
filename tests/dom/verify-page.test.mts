/**
 * #9092: the /verify page. It searches the fresh headlines for the claim,
 * builds the same card the verify_claim MCP tool returns, and never calls a
 * claim true or false.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FACT_CHECK_LABEL,
  isSpacetimePinned,
  renderClaimCardHtml,
  renderFactChecksHtml,
  renderPhysicalVerificationHtml,
} from '@/components/claim-card';
import {
  checkClaim,
  claimSearchFromBody,
  CLAIM_HEADLINES_URL,
  FACT_CHECKS_URL,
  fetchPhysicalVerification,
  MIN_UNSEEN_LOCATION_CONFIDENCE,
  parsePhysicalVerificationBody,
  PHYSICAL_CLAIM_TIME_ERROR,
  PHYSICAL_VERDICT_CAVEAT,
  PHYSICAL_VERIFY_URL,
  sanitizePhysicalOptions,
  type ClaimSearch,
  type FactCheckResult,
  type PhysicalVerificationResult,
} from '@/services/verify-claim';
import { PHYSICAL_VERDICT_CAVEAT as SHARED_PHYSICAL_VERDICT_CAVEAT } from '../../shared/physical-corroboration';
import { MIN_UNSEEN_LOCATION_CONFIDENCE as SERVER_MIN_UNSEEN_LOCATION_CONFIDENCE } from '../../server/_shared/media-provenance';
import { FACT_CHECK_CAVEAT, FACT_CHECK_LABEL as SERVER_FACT_CHECK_LABEL } from '../../server/_shared/fact-checks';
import { buildClaimCard, claimCandidates } from '../../server/_shared/claim-match';

const NOW = Date.parse('2026-10-09T21:00:00Z');
const T0 = Date.parse('2026-10-09T18:00:00Z');

function row(source: string, title: string, link: string, publishedAt = T0) {
  return { source, title, link, publishedAt };
}

// The fresh headlines the fake server searches.
const POOL = [
  row('Reuters', 'Trump strikes diesel deal with Putin', 'https://n.test/1'),
  row('BBC World', 'Trump says Russia will supply diesel in deal with Putin', 'https://n.test/2', T0 + 3_600_000),
  row('Reuters World', 'Panama earthquake: 12 dead, toll expected to rise', 'https://n.test/3'),
  row('Reuters', 'Panama earthquake: 12 dead, toll expected to rise', 'https://n.test/4'),
  row('RT', 'Kremlin hails <b>diesel</b> deal with Trump as Putin win', 'javascript:alert(1)'),
  row('Al Jazeera', 'Floods close schools across Kerala', 'https://n.test/6'),
];
const POOL_CORE = POOL.map((item) => ({ ...item, pubDate: new Date(item.publishedAt), isAlert: false }));

// What the server answers for a claim: its candidates, ranked by the real claimCandidates.
function searchBody(claim: string) {
  return {
    headlines: claim ? claimCandidates(claim, POOL_CORE).map(({ source, title, link, publishedAt }) => ({ source, title, link, publishedAt })) : [],
    searchedHeadlines: POOL.length,
    searchedFeeds: 5,
    feedTotal: 5,
    feedCached: 5,
    state: 'complete',
    readAt: '2026-10-09T20:55:00.000Z',
  };
}

function search(claim: string): ClaimSearch {
  return claimSearchFromBody(searchBody(claim))!;
}

// The real page markup, parsed (not regex-stripped), without its entry script.
function pageBody(): string {
  const page = new DOMParser().parseFromString(readFileSync(resolve(import.meta.dirname, '../../verify.html'), 'utf8'), 'text/html');
  for (const script of page.querySelectorAll('script')) script.remove();
  return page.body.innerHTML;
}

describe('claim card on /verify', () => {
  it('a search that did not run is no search, never an empty one', () => {
    expect(claimSearchFromBody({ ...searchBody('x'), state: 'unavailable' })).toBeNull();
    expect(claimSearchFromBody({ ...searchBody('x'), searchedHeadlines: 0 })).toBeNull();
    expect(search('Trump strikes diesel deal with Putin')).toMatchObject({ searched: 6, feeds: 5, readAt: '2026-10-09T20:55:00.000Z' });
  });

  it('builds exactly the card the MCP tool builds', () => {
    const claim = 'Trump strikes diesel deal with Putin';
    const found = search(claim);
    expect(found.items.map((item) => item.link)).not.toContain('https://n.test/6');
    expect(checkClaim(`  ${claim}  `, found)).toEqual(buildClaimCard(claim, found.items, found.searched));
    // The candidates give the same card as the whole pool.
    expect(checkClaim(claim, found)).toEqual(buildClaimCard(claim, POOL_CORE));
  });

  it('corroborated: names the independent publishers, flags state media, and drops unsafe links', () => {
    const html = renderClaimCardHtml(checkClaim('Trump strikes diesel deal with Putin', search('Trump strikes diesel deal with Putin')), NOW);
    const host = document.createElement('div');
    host.innerHTML = html;
    expect(host.querySelector('.vc-card')?.classList.contains('vc-corroborated')).toBe(true);
    expect(host.querySelector('.vc-verdict-title')?.textContent).toMatch(/^Reported by \d+ independent publishers$/);
    expect(host.textContent).toContain('BBC');
    expect(host.textContent).toContain('State media');
    expect(host.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(host.querySelector('b')).toBeNull();
    expect(host.textContent).toContain('Kremlin hails <b>diesel</b> deal');
  });

  it('one publisher on two feeds is single-publisher, and an unstated figure is listed as not stated', () => {
    const host = document.createElement('div');
    host.innerHTML = renderClaimCardHtml(checkClaim('Panama earthquake kills 200', search('Panama earthquake kills 200')), NOW);
    expect(host.querySelector('.vc-card')?.classList.contains('vc-single')).toBe(true);
    expect(host.querySelector('.vc-verdict-title')?.textContent).toBe('Only one publisher is reporting this');
    expect(host.querySelector('.fig-ungrounded')?.textContent).toContain('200');
    expect(host.textContent).toContain('via Reuters World, Reuters');
  });

  it('a claim nobody carries is not found, and the page never says false or fake', () => {
    const html = renderClaimCardHtml(checkClaim('Mars colony declares independence from Earth', search('Mars colony declares independence from Earth')), NOW);
    const host = document.createElement('div');
    host.innerHTML = html;
    expect(host.querySelector('.vc-verdict-title')?.textContent).toBe('Not in WorldMonitor\'s current sources');
    expect(host.textContent).toContain('does not make it false');
    expect(host.textContent).not.toMatch(/\bfake\b|\bdebunked\b|\bis false\b|\bverified true\b/i);
    expect(host.querySelector('.hl-list')).toBeNull();
  });
});

const FACT_CHECKS: FactCheckResult = {
  state: 'ok',
  caveat: FACT_CHECK_CAVEAT,
  factChecks: [
    {
      publisher: 'PolitiFact', site: 'politifact.com', rating: 'False', reviewedAt: '2026-10-03T00:00:00.000Z',
      url: 'https://www.politifact.com/factchecks/2026/oct/03/x/', title: 'No, Russia did not agree to that',
      claimReviewed: 'Russia agreed to supply diesel to the US',
    },
    {
      publisher: 'Full Fact <script>', site: 'fullfact.org', rating: 'Missing context', reviewedAt: '2026-09-28T00:00:00.000Z',
      url: 'javascript:alert(1)', title: '', claimReviewed: 'Russia will <b>supply</b> US diesel',
    },
  ],
};

describe('published fact-checks on /verify (#9094)', () => {
  const render = (result: FactCheckResult | null) => {
    const host = document.createElement('div');
    host.innerHTML = renderFactChecksHtml(result);
    return host;
  };

  it('uses the server wording for the similar-claim label', () => {
    expect(FACT_CHECK_LABEL).toBe(SERVER_FACT_CHECK_LABEL);
  });

  it('quotes each rating with the fact-checker, date and link, as a similar claim', () => {
    const host = render(FACT_CHECKS);
    const items = host.querySelectorAll('.fc-list li');
    expect(items).toHaveLength(2);
    expect(items[0]!.querySelector('.fc-label')?.textContent).toBe('A published fact-check of a similar claim');
    expect(items[0]!.querySelector('.fc-rating')?.textContent).toBe('Rated “False” by PolitiFact on 3 Oct 2026');
    expect((items[0]!.querySelector('.fc-rating a') as HTMLAnchorElement).href).toBe('https://www.politifact.com/factchecks/2026/oct/03/x/');
    expect(items[0]!.textContent).toContain('Claim they rated: “Russia agreed to supply diesel to the US”');
    expect(host.querySelector('.vc-caveat')?.textContent).toBe(FACT_CHECK_CAVEAT);
  });

  it('keeps disagreeing ratings side by side, escapes every string, and drops unsafe links', () => {
    const host = render(FACT_CHECKS);
    expect(host.querySelectorAll('.fc-rating strong')[1]?.textContent).toBe('“Missing context”');
    expect(host.querySelector('script, b')).toBeNull();
    expect(host.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(host.textContent).toContain('Full Fact <script>');
  });

  it('says when the lookup did not run, and never reads that as none found', () => {
    expect(render({ state: 'unavailable', factChecks: [], caveat: '' }).textContent).toContain('could not be checked right now');
    expect(render({ state: 'not-configured', factChecks: [], caveat: '' }).textContent).toContain('could not be checked right now');
    expect(render({ state: 'ok', factChecks: [], caveat: FACT_CHECK_CAVEAT }).textContent).toContain('No published fact-check of a similar claim was found');
    expect(render(null).textContent).toContain('Looking for published fact-checks');
  });

  it('never grades the claim in WorldMonitor\'s own words', () => {
    for (const result of [FACT_CHECKS, { state: 'ok' as const, factChecks: [], caveat: FACT_CHECK_CAVEAT }]) {
      const text = render(result).textContent ?? '';
      expect(text.replace(/Rated “[^”]*”/g, '')).not.toMatch(/\bfalse\b|\bfake\b|\bdebunked\b|\btrue\b/i);
    }
  });
});


const PHYSICAL_FIXTURE: PhysicalVerificationResult = {
  physicalState: 'sensor-corroborated',
  observations: [
    {
      modality: 'thermal',
      state: 'corroborated',
      summary: 'Thermal anomaly matched within 1.5 km.',
      observedAtMs: T0,
      distanceKm: 1.5,
      sourceKey: 'wildfire:fires:v1',
      evidenceIds: ['firms:1'],
      reasonCode: 'thermal_anomaly_matched',
    },
    {
      modality: 'orbital',
      state: 'blind',
      summary: 'Cloud cover 85% obscured pass.',
      observedAtMs: T0 - 1_800_000,
      cloudCoverPct: 85,
      sourceKey: 'orbital:point-passes:v1',
      evidenceIds: ['stac:S2_CLOUD'],
      reasonCode: 'orbital_cloud_obscured',
    },
  ],
  mediaOrigins: [],
  verdictTrace: {
    claim: 'Refinery fire near Hormuz',
    claimCategory: 'fire_industrial',
    resolvedSpacetime: {
      lat: 27.18,
      lon: 56.27,
      radiusKm: 35,
      windowStartMs: T0 - 43_200_000,
      windowEndMs: T0 + 14_400_000,
      source: 'cluster',
      locationConfidence: 0.85,
      placeLabel: 'Bandar Abbas Terminal',
    },
    locationAbstained: false,
    sensorsQueried: ['orbital', 'thermal'],
    evidenceIds: ['firms:1', 'stac:S2_CLOUD'],
    rulesEvaluated: ['rule:sensor_aggregation', 'rule:location_confidence_gate'],
    overrides: [],
    finalState: 'sensor-corroborated',
  },
  degraded: false,
  caveat: PHYSICAL_VERDICT_CAVEAT,
  generatedAtMs: T0,
};

describe('physical verification client and glass-box renderer (#11764)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps client thresholds and caveats aligned with shared and server contracts', () => {
    expect(MIN_UNSEEN_LOCATION_CONFIDENCE).toBe(SERVER_MIN_UNSEEN_LOCATION_CONFIDENCE);
    expect(PHYSICAL_VERDICT_CAVEAT).toBe(SHARED_PHYSICAL_VERDICT_CAVEAT);
  });

  it('sanitizes optional coords, window timestamps, and HTTPS media URLs', () => {
    expect(
      sanitizePhysicalOptions(
        {
          lat: 27.18,
          lon: 56.27,
          claimedAtMs: T0,
          mediaUrls: [
            ' https://cdn.example.org/1.jpg ',
            'http://insecure.example.org/2.jpg',
            'javascript:alert(1)',
            'https://cdn.example.org/1.jpg',
            'https://cdn.example.org/2.jpg',
            'https://cdn.example.org/3.jpg',
            'https://cdn.example.org/4.jpg',
            'https://cdn.example.org/5.jpg',
            'https://cdn.example.org/6.jpg',
          ],
        },
        T0,
      ),
    ).toEqual({
      lat: 27.18,
      lon: 56.27,
      claimedAtMs: T0,
      mediaUrls: [
        'https://cdn.example.org/1.jpg',
        'https://cdn.example.org/2.jpg',
        'https://cdn.example.org/3.jpg',
        'https://cdn.example.org/4.jpg',
        'https://cdn.example.org/5.jpg',
      ],
    });
    expect(sanitizePhysicalOptions({ lat: 95, lon: 10, claimedAtMs: Date.UTC(1999, 0, 1) }, T0)).toEqual({
      mediaUrls: [],
    });
    expect(sanitizePhysicalOptions({ lat: 27.18 }, T0)).toEqual({ mediaUrls: [] });
  });

  it('parses physical responses defensively and converts failures to fail-closed unavailable', async () => {
    expect(parsePhysicalVerificationBody({ unexpected: true })).toBeNull();
    const coerced = parsePhysicalVerificationBody({
      physicalState: 'unknown_future_state',
      observations: [
        {
          modality: 'thermal',
          state: 'unknown_sensor_state',
          summary: 'ok',
          distanceKm: Number.POSITIVE_INFINITY,
          cloudCoverPct: 120,
          sourceKey: 'wildfire:fires:v1',
          evidenceIds: [],
          reasonCode: 'x',
        },
      ],
      mediaOrigins: [],
      degraded: false,
      caveat: '',
      generatedAtMs: T0,
    });
    expect(coerced?.physicalState).toBe('unavailable');
    expect(coerced?.degraded).toBe(true);
    expect(coerced?.observations[0]?.state).toBe('unavailable');
    expect(coerced?.observations[0]?.distanceKm).toBeUndefined();
    expect(coerced?.observations[0]?.cloudCoverPct).toBeUndefined();
    expect(coerced?.caveat).toBe(PHYSICAL_VERDICT_CAVEAT);

    vi.stubGlobal('fetch', vi.fn(async () => json({}, 429)));
    expect((await fetchPhysicalVerification('Refinery fire')).errorMessage).toContain('rate limit');

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ violations: [{ description: 'claim must not be empty' }] }, 400)),
    );
    expect((await fetchPhysicalVerification('Refinery fire')).errorMessage).toContain('claim must not be empty');

    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));
    const errRes = await fetchPhysicalVerification('Refinery fire');
    expect(errRes.physicalState).toBe('unavailable');
    expect(errRes.degraded).toBe(true);

    const fetchSpy = vi.fn(async () => json(PHYSICAL_FIXTURE));
    vi.stubGlobal('fetch', fetchSpy);
    const badDateRes = await fetchPhysicalVerification('Refinery fire', { claimedAtMs: Date.UTC(1999, 0, 1) });
    expect(badDateRes.physicalState).toBe('unavailable');
    expect(badDateRes.degraded).toBe(true);
    expect(badDateRes.errorMessage).toBe(PHYSICAL_CLAIM_TIME_ERROR);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('drops out-of-range date milliseconds so rendering never throws RangeError', () => {
    const parsed = parsePhysicalVerificationBody({
      physicalState: 'observed-quiet',
      observations: [
        {
          modality: 'orbital',
          state: 'quiet',
          summary: 'Clear pass.',
          observedAtMs: 1e16,
          sourceKey: 'orbital:point-passes:v1',
          evidenceIds: [],
          reasonCode: 'orbital_clear_quiet',
        },
      ],
      mediaOrigins: [],
      verdictTrace: {
        claim: 'Quiet facility',
        claimCategory: 'general',
        resolvedSpacetime: {
          lat: 27.18,
          lon: 56.27,
          radiusKm: 30,
          windowStartMs: 1e16,
          windowEndMs: 1e16 + 3_600_000,
          source: 'explicit',
          locationConfidence: 0.95,
          placeLabel: 'Target',
        },
        locationAbstained: false,
        sensorsQueried: ['orbital'],
        evidenceIds: [],
        rulesEvaluated: [],
        overrides: [],
        finalState: 'observed-quiet',
      },
      degraded: false,
      caveat: PHYSICAL_VERDICT_CAVEAT,
      generatedAtMs: T0,
    });
    expect(parsed).not.toBeNull();
    expect(parsed?.observations[0]?.observedAtMs).toBeUndefined();
    expect(parsed?.verdictTrace?.resolvedSpacetime).toBeNull();
    expect(parsed?.verdictTrace?.locationAbstained).toBe(true);
    expect(() => renderPhysicalVerificationHtml(parsed!, NOW)).not.toThrow();
  });

  it('enforces the confidence gate on map pins and escapes untrusted media/trace strings', () => {
    const pinnedHost = document.createElement('div');
    pinnedHost.innerHTML = renderPhysicalVerificationHtml(PHYSICAL_FIXTURE, NOW);
    expect(isSpacetimePinned(PHYSICAL_FIXTURE.verdictTrace)).toBe(true);
    expect(pinnedHost.querySelector('.phys-location')?.getAttribute('data-location-state')).toBe('pinned');
    expect(pinnedHost.querySelector('.phys-map-svg')).not.toBeNull();
    expect(pinnedHost.querySelector('a[href*="/dashboard?lat=27.1800&lon=56.2700"]')).not.toBeNull();
    expect(pinnedHost.textContent).toContain('85% cloud');

    const abstainedResult: PhysicalVerificationResult = {
      physicalState: 'media-only-unconfirmed',
      observations: [],
      mediaOrigins: [
        {
          originId: 'o1',
          canonicalUrl: 'javascript:alert(1)',
          firstSeenAt: '2024-01-02T00:00:00.000Z',
          firstSeenUploader: '<b>wire</b>',
          itemCount: 2,
          repostCount: 1,
          recycledAcrossWindows: true,
          priorSeenAt: '2024-01-02T00:00:00.000Z',
          priorTitle: '<script>evil</script>',
        },
      ],
      verdictTrace: {
        ...PHYSICAL_FIXTURE.verdictTrace!,
        resolvedSpacetime: {
          ...PHYSICAL_FIXTURE.verdictTrace!.resolvedSpacetime!,
          source: 'geocoder',
          locationConfidence: 0.74,
          placeLabel: '<i>Border</i>',
        },
        locationAbstained: true,
      },
      degraded: false,
      caveat: PHYSICAL_VERDICT_CAVEAT,
      generatedAtMs: T0,
    };
    const abstainedHost = document.createElement('div');
    abstainedHost.innerHTML = renderPhysicalVerificationHtml(abstainedResult, NOW);
    expect(isSpacetimePinned(abstainedResult.verdictTrace)).toBe(false);
    expect(abstainedHost.querySelector('.phys-location')?.getAttribute('data-location-state')).toBe('abstained');
    expect(abstainedHost.textContent).toContain('Location Unconfirmed — Abstained');
    expect(abstainedHost.querySelector('.phys-map-svg')).toBeNull();
    expect(abstainedHost.querySelector('a[href*="/dashboard?lat="]')).toBeNull();
    expect(abstainedHost.querySelector('a[href^="javascript:"]')).toBeNull();
    expect(abstainedHost.querySelector('script, b, i')).toBeNull();
    expect(abstainedHost.textContent).toContain('Recycled Media');
    expect(abstainedHost.textContent).not.toMatch(/\bfake\b|\bdebunked\b|\bis false\b|\bverified true\b/i);

    const quietHost = document.createElement('div');
    quietHost.innerHTML = renderPhysicalVerificationHtml({
      ...PHYSICAL_FIXTURE,
      physicalState: 'observed-quiet',
      observations: [{ ...PHYSICAL_FIXTURE.observations[0]!, state: 'quiet' }],
    }, NOW);
    expect(quietHost.querySelector('.phys-pill')?.textContent).toBe('Observed Quiet');
  });
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const isSearch = (input: unknown) => String(input).startsWith(`${CLAIM_HEADLINES_URL}?`);
const claimOf = (input: unknown) => new URL(String(input), 'https://www.worldmonitor.app').searchParams.get('claim') ?? '';

// Claim searches get the fake server's answer, fact-check lookups get FACT_CHECKS,
// and physical corroboration lookups get PHYSICAL_FIXTURE.
async function defaultFetch(input: unknown): Promise<Response> {
  const url = String(input);
  if (url.startsWith(PHYSICAL_VERIFY_URL)) return json(PHYSICAL_FIXTURE);
  return json(url.startsWith(FACT_CHECKS_URL) ? FACT_CHECKS : searchBody(claimOf(input)));
}

describe('/verify page bootstrap', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  const popstateListeners: EventListenerOrEventListenerObject[] = [];

  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = pageBody();
    const origAddEventListener = window.addEventListener.bind(window);
    vi.spyOn(window, 'addEventListener').mockImplementation((type, listener, options) => {
      if (type === 'popstate' && listener) popstateListeners.push(listener);
      return origAddEventListener(type, listener, options);
    });
    fetchMock = vi.fn(defaultFetch);
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    while (popstateListeners.length > 0) {
      window.removeEventListener('popstate', popstateListeners.pop()!);
    }
    vi.unstubAllGlobals();
    history.replaceState(null, '', '/');
    document.body.innerHTML = '';
  });

  const searchCalls = () => fetchMock.mock.calls.filter(([input]) => isSearch(input));
  const factCheckCalls = () => fetchMock.mock.calls.filter(([input]) => String(input).startsWith(FACT_CHECKS_URL));
  const physicalCalls = () => fetchMock.mock.calls.filter(([input]) => String(input).startsWith(PHYSICAL_VERIFY_URL));

  it('checks the ?claim= link on load with one public claim search', async () => {
    history.replaceState(null, '', '/verify?claim=Trump%20strikes%20diesel%20deal%20with%20Putin');
    await import('@/verify-main');
    await vi.waitFor(() => expect(document.querySelector('.vc-card')).not.toBeNull());
    expect((document.getElementById('claimInput') as HTMLTextAreaElement).value).toBe('Trump strikes diesel deal with Putin');
    expect(document.querySelector('.vc-card')?.classList.contains('vc-corroborated')).toBe(true);
    expect(document.getElementById('digestStatus')?.textContent).toMatch(/^Searching 6 live headlines from 5 feeds/);
    expect(searchCalls().map(([input]) => String(input))).toEqual([`${CLAIM_HEADLINES_URL}?claim=Trump%20strikes%20diesel%20deal%20with%20Putin`]);
    expect(searchCalls()[0]![1]).toMatchObject({ credentials: 'omit' });
    // #9094: one fact-check lookup for the claim, rendered below the coverage card.
    expect(factCheckCalls().map(([input]) => String(input))).toEqual([`${FACT_CHECKS_URL}?claim=Trump%20strikes%20diesel%20deal%20with%20Putin`]);
    expect(factCheckCalls()[0]![1]).toMatchObject({ credentials: 'omit' });
    await vi.waitFor(() => expect(document.querySelectorAll('.fc-list li')).toHaveLength(2));
    const card = document.querySelector('.vc-card')!;
    expect(card.compareDocumentPosition(document.querySelector('.vc-factchecks')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('without a claim it shows the counts; a submitted claim searches for it and updates the shareable URL', async () => {
    history.replaceState(null, '', '/verify');
    await import('@/verify-main');
    await vi.waitFor(() => expect(document.getElementById('digestStatus')?.textContent).toMatch(/^Searching 6 live headlines/));
    expect(searchCalls().map(([input]) => claimOf(input))).toEqual(['']);
    (document.getElementById('claimInput') as HTMLTextAreaElement).value = 'Panama earthquake kills 200';
    (document.getElementById('verifyForm') as HTMLFormElement).requestSubmit();
    await vi.waitFor(() => expect(document.querySelector('.vc-card')).not.toBeNull());
    expect(new URLSearchParams(location.search).get('claim')).toBe('Panama earthquake kills 200');
    expect(document.querySelector('.vc-card')?.classList.contains('vc-single')).toBe(true);
    expect(searchCalls().map(([input]) => claimOf(input))).toEqual(['', 'Panama earthquake kills 200']);
  });

  it('a claim the search finds nothing for is not found, not unknown', async () => {
    history.replaceState(null, '', '/verify?claim=Mars%20colony%20declares%20independence');
    await import('@/verify-main');
    await vi.waitFor(() => expect(document.querySelector('.vc-verdict-title')).not.toBeNull());
    expect(document.querySelector('.vc-verdict-title')?.textContent).toBe('Not in WorldMonitor\'s current sources');
  });

  it('navigating away from a pending check drops its result', async () => {
    let release!: () => void;
    let hold = true;
    fetchMock.mockImplementation((input: unknown) => {
      if (!isSearch(input) || !hold) return defaultFetch(input);
      hold = false;
      return new Promise<Response>((resolve) => {
        release = () => resolve(json(searchBody(claimOf(input))));
      });
    });
    history.replaceState(null, '', '/verify?claim=Trump%20strikes%20diesel%20deal%20with%20Putin');
    await import('@/verify-main');
    history.replaceState(null, '', '/verify');
    window.dispatchEvent(new PopStateEvent('popstate'));
    release();
    await vi.waitFor(() => expect(document.getElementById('digestStatus')?.textContent).toMatch(/^Searching/));
    expect(document.querySelector('.vc-card')).toBeNull();
    expect(document.querySelector('.vc-factchecks')).toBeNull();
    expect((document.getElementById('claimInput') as HTMLTextAreaElement).value).toBe('');
    expect((document.getElementById('verifySubmit') as HTMLButtonElement).disabled).toBe(false);
  });

  it('an older search that finishes after a newer one failed does not overwrite the status', async () => {
    let release!: () => void;
    fetchMock.mockImplementation((input: unknown) => {
      if (!isSearch(input)) return defaultFetch(input);
      const claim = claimOf(input);
      if (claim === 'Trump strikes diesel deal with Putin') {
        return new Promise<Response>((resolve) => { release = () => resolve(json(searchBody(claim))); });
      }
      return Promise.resolve(json({}, 503));
    });
    history.replaceState(null, '', '/verify?claim=Trump%20strikes%20diesel%20deal%20with%20Putin');
    await import('@/verify-main');
    (document.getElementById('claimInput') as HTMLTextAreaElement).value = 'Panama earthquake kills 200';
    (document.getElementById('verifyForm') as HTMLFormElement).requestSubmit();
    await vi.waitFor(() => expect(document.querySelector('.vc-error')).not.toBeNull());
    expect(document.getElementById('digestStatus')?.textContent).toBe('The live headlines are unavailable right now.');
    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(document.getElementById('digestStatus')?.textContent).toBe('The live headlines are unavailable right now.');
    expect(document.querySelector('.vc-card')).toBeNull();
  });

  it('shows the claim as it is checked: trimmed, then capped', async () => {
    const long = `   ${'diesel '.repeat(60)}`;
    history.replaceState(null, '', `/verify?claim=${encodeURIComponent(long)}`);
    await import('@/verify-main');
    const value = (document.getElementById('claimInput') as HTMLTextAreaElement).value;
    expect(value).toBe(long.trim().slice(0, 300));
    await vi.waitFor(() => expect(document.querySelector('.vc-claim')?.textContent).toBe(`“${value}”`));
  });

  it('a failed or unavailable search shows an error, not a verdict, and the next check searches again', async () => {
    const failures = [json({}, 503), json({ ...searchBody(''), state: 'unavailable', searchedHeadlines: 0 })];
    fetchMock.mockImplementation(async (input: unknown) => (isSearch(input) && failures.length ? failures.shift()! : defaultFetch(input)));
    history.replaceState(null, '', '/verify?claim=Trump%20strikes%20diesel%20deal');
    await import('@/verify-main');
    await vi.waitFor(() => expect(document.querySelector('.vc-error')).not.toBeNull());
    expect(document.querySelector('.vc-card')).toBeNull();
    expect(document.getElementById('digestStatus')?.textContent).toBe('The live headlines are unavailable right now.');
    (document.getElementById('verifyForm') as HTMLFormElement).requestSubmit();
    await vi.waitFor(() => expect(searchCalls()).toHaveLength(2));
    await vi.waitFor(() => expect(document.querySelector('.vc-error')).not.toBeNull());
    expect(document.querySelector('.vc-verdict-title')).toBeNull();
    (document.getElementById('verifyForm') as HTMLFormElement).requestSubmit();
    await vi.waitFor(() => expect(document.querySelector('.vc-card')).not.toBeNull());
    expect(searchCalls()).toHaveLength(3);
  });

  it('the coverage card does not wait for fact-checks, and a failed lookup is shown as not checked', async () => {
    let release!: () => void;
    fetchMock.mockImplementation((input: unknown) => String(input).startsWith(FACT_CHECKS_URL)
      ? new Promise<Response>((resolve) => { release = () => resolve(new Response('{}', { status: 503 })); })
      : defaultFetch(input));
    history.replaceState(null, '', '/verify?claim=Trump%20strikes%20diesel%20deal%20with%20Putin');
    await import('@/verify-main');
    await vi.waitFor(() => expect(document.querySelector('.vc-card')).not.toBeNull());
    expect(document.querySelector('.vc-factchecks')?.textContent).toContain('Looking for published fact-checks');
    release();
    await vi.waitFor(() => expect(document.querySelector('.vc-factchecks')?.textContent).toContain('could not be checked right now'));
    expect(document.querySelector('.vc-card')?.classList.contains('vc-corroborated')).toBe(true);
  });

  it('renders physical corroboration asynchronously without blocking coverage or fact-checks on 503', async () => {
    let releasePhysical!: () => void;
    fetchMock.mockImplementation((input: unknown) => String(input).startsWith(PHYSICAL_VERIFY_URL)
      ? new Promise<Response>((resolve) => { releasePhysical = () => resolve(new Response('{}', { status: 503 })); })
      : defaultFetch(input));
    history.replaceState(null, '', '/verify?claim=Trump%20strikes%20diesel%20deal%20with%20Putin');
    await import('@/verify-main');
    await vi.waitFor(() => expect(document.querySelector('.vc-card')).not.toBeNull());
    await vi.waitFor(() => expect(document.querySelectorAll('.fc-list li')).toHaveLength(2));
    expect(document.querySelector('.vc-physical')?.getAttribute('data-physical-state')).toBe('loading');
    releasePhysical();
    await vi.waitFor(() => expect(document.querySelector('.vc-physical')?.getAttribute('data-physical-state')).toBe('unavailable'));
    expect(document.querySelector('.phys-degraded')?.textContent).toBe('Degraded read');
    expect(document.querySelector('.vc-card')?.classList.contains('vc-corroborated')).toBe(true);
  });

  it('aborts stale physical requests on rapid resubmit and forwards optional coords/media URLs cleanly', async () => {
    let releaseFirstPhysical!: () => void;
    let callNum = 0;
    fetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (!String(input).startsWith(PHYSICAL_VERIFY_URL)) return defaultFetch(input);
      callNum += 1;
      if (callNum === 1) {
        return new Promise<Response>((resolve) => {
          init?.signal?.addEventListener('abort', () => resolve(json({}, 499)), { once: true });
          releaseFirstPhysical = () => resolve(json({ ...PHYSICAL_FIXTURE, physicalState: 'observed-quiet' }));
        });
      }
      return Promise.resolve(json(PHYSICAL_FIXTURE));
    });

    history.replaceState(
      null,
      '',
      '/verify?claim=Trump%20strikes%20diesel%20deal%20with%20Putin&lat=27.18&lon=56.27&media=https%3A%2F%2Fcdn.example.org%2Fa.jpg',
    );
    await import('@/verify-main');
    await vi.waitFor(() => expect(physicalCalls()).toHaveLength(1));
    const firstSignal = physicalCalls()[0]![1]?.signal as AbortSignal;
    const firstBody = JSON.parse(String(physicalCalls()[0]![1]?.body));
    expect(firstBody).toEqual({
      claim: 'Trump strikes diesel deal with Putin',
      lat: 27.18,
      lon: 56.27,
      mediaUrls: ['https://cdn.example.org/a.jpg'],
    });
    expect(physicalCalls()[0]![1]).toMatchObject({ credentials: 'omit' });

    (document.getElementById('claimInput') as HTMLTextAreaElement).value = 'Panama earthquake kills 200';
    (document.getElementById('claimLat') as HTMLInputElement).value = '';
    (document.getElementById('claimLon') as HTMLInputElement).value = '';
    (document.getElementById('claimMediaUrls') as HTMLTextAreaElement).value = '';
    (document.getElementById('verifyForm') as HTMLFormElement).requestSubmit();
    expect(firstSignal.aborted).toBe(true);
    await vi.waitFor(() => expect(document.querySelector('.vc-physical')?.getAttribute('data-physical-state')).toBe('sensor-corroborated'));
    releaseFirstPhysical?.();
    await new Promise((r) => setTimeout(r, 15));
    expect(document.querySelector('.vc-physical')?.getAttribute('data-physical-state')).toBe('sensor-corroborated');
    expect(new URLSearchParams(location.search).has('lat')).toBe(false);
    expect(new URLSearchParams(location.search).has('media')).toBe(false);
  });

  it('ignores blank lat/lon params, preserves commas in ?media= URLs, and resets #physicalOptions on popstate', async () => {
    const commaMediaUrl = 'https://cdn.example.org/w_800,c_fill/fire.jpg';
    history.replaceState(
      null,
      '',
      `/verify?claim=Trump%20strikes%20diesel%20deal%20with%20Putin&lat=&lon=&media=${encodeURIComponent(commaMediaUrl)}`,
    );
    await import('@/verify-main');
    await vi.waitFor(() => expect(physicalCalls()).toHaveLength(1));
    const firstBody = JSON.parse(String(physicalCalls()[0]![1]?.body));
    expect(firstBody).toEqual({
      claim: 'Trump strikes diesel deal with Putin',
      mediaUrls: [commaMediaUrl],
    });
    expect((document.getElementById('physicalOptions') as HTMLDetailsElement).open).toBe(true);

    history.replaceState(null, '', '/verify?claim=Panama%20earthquake%20kills%20200');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await vi.waitFor(() => expect(physicalCalls()).toHaveLength(2));
    expect((document.getElementById('physicalOptions') as HTMLDetailsElement).open).toBe(false);
  });

  it('preserves seconds and milliseconds from shared ?claimed_at= on initial load and unedited resubmit', async () => {
    const preciseMs = NOW - 3_600_000 + 45_678;
    const preciseIso = new Date(preciseMs).toISOString();
    history.replaceState(
      null,
      '',
      `/verify?claim=Trump%20strikes%20diesel%20deal%20with%20Putin&claimed_at=${encodeURIComponent(preciseIso)}`,
    );
    await import('@/verify-main');
    await vi.waitFor(() => expect(physicalCalls()).toHaveLength(1));
    expect(JSON.parse(String(physicalCalls()[0]![1]?.body)).claimedAtMs).toBe(preciseMs);

    // Resubmitting after changing only the claim keeps exact sub-minute precision until #claimTime is edited.
    (document.getElementById('claimInput') as HTMLTextAreaElement).value = 'Panama earthquake kills 200';
    (document.getElementById('verifyForm') as HTMLFormElement).requestSubmit();
    await vi.waitFor(() => expect(physicalCalls()).toHaveLength(2));
    expect(JSON.parse(String(physicalCalls()[1]![1]?.body)).claimedAtMs).toBe(preciseMs);

    const timeEl = document.getElementById('claimTime') as HTMLInputElement;
    const editedIso = new Date(NOW - 120_000);
    const pad = (v: number) => String(v).padStart(2, '0');
    timeEl.value = `${editedIso.getFullYear()}-${pad(editedIso.getMonth() + 1)}-${pad(editedIso.getDate())}T${pad(editedIso.getHours())}:${pad(editedIso.getMinutes())}`;
    timeEl.dispatchEvent(new Event('input', { bubbles: true }));
    (document.getElementById('verifyForm') as HTMLFormElement).requestSubmit();
    await vi.waitFor(() => expect(physicalCalls()).toHaveLength(3));
    const editedSentMs = JSON.parse(String(physicalCalls()[2]![1]?.body)).claimedAtMs as number;
    expect(editedSentMs).not.toBe(preciseMs);
    expect(editedSentMs % 60_000).toBe(0);
  });

  it('shows a visible error for unsupported or impossible event dates until the user edits or clears the time field', async () => {
    history.replaceState(
      null,
      '',
      '/verify?claim=Trump%20strikes%20diesel%20deal%20with%20Putin&claimed_at=1999-05-01T12%3A00%3A00Z',
    );
    await import('@/verify-main');
    await vi.waitFor(() =>
      expect(document.querySelector('.vc-physical')?.getAttribute('data-physical-state')).toBe('unavailable'),
    );
    expect(physicalCalls()).toHaveLength(0);
    expect(document.querySelector('.vc-physical')?.textContent).toContain(PHYSICAL_CLAIM_TIME_ERROR);
    expect((document.getElementById('physicalOptions') as HTMLDetailsElement).open).toBe(true);

    // Changing only the claim keeps both the rejected error and the shareable claimed_at URL param active.
    (document.getElementById('claimInput') as HTMLTextAreaElement).value = 'Panama earthquake kills 200';
    (document.getElementById('verifyForm') as HTMLFormElement).requestSubmit();
    await vi.waitFor(() => expect(searchCalls()).toHaveLength(2));
    expect(physicalCalls()).toHaveLength(0);
    expect(document.querySelector('.vc-physical')?.textContent).toContain(PHYSICAL_CLAIM_TIME_ERROR);
    expect(new URLSearchParams(location.search).get('claimed_at')).toBe('1999-05-01T12:00:00Z');

    const timeEl = document.getElementById('claimTime') as HTMLInputElement;
    timeEl.value = '1995-01-01T12:00';
    timeEl.dispatchEvent(new Event('input', { bubbles: true }));
    (document.getElementById('verifyForm') as HTMLFormElement).requestSubmit();
    await vi.waitFor(() => expect(searchCalls()).toHaveLength(3));
    expect(physicalCalls()).toHaveLength(0);
    expect(document.querySelector('.vc-physical')?.textContent).toContain(PHYSICAL_CLAIM_TIME_ERROR);
    expect(new URLSearchParams(location.search).get('claimed_at')).toBe('1995-01-01T12:00');

    // Explicitly clearing #claimTime removes claimed_at from the URL and makes event time optional again.
    timeEl.value = '';
    timeEl.dispatchEvent(new Event('input', { bubbles: true }));
    (document.getElementById('verifyForm') as HTMLFormElement).requestSubmit();
    await vi.waitFor(() => expect(physicalCalls()).toHaveLength(1));
    expect(new URLSearchParams(location.search).has('claimed_at')).toBe(false);
  });

  it('rejects impossible calendar ISO dates like Feb 30 instead of rolling into March', async () => {
    history.replaceState(
      null,
      '',
      '/verify?claim=Trump%20strikes%20diesel%20deal%20with%20Putin&claimed_at=2026-02-30T12%3A00%3A00Z',
    );
    await import('@/verify-main');
    await vi.waitFor(() =>
      expect(document.querySelector('.vc-physical')?.getAttribute('data-physical-state')).toBe('unavailable'),
    );
    expect(physicalCalls()).toHaveLength(0);
    expect(document.querySelector('.vc-physical')?.textContent).toContain(PHYSICAL_CLAIM_TIME_ERROR);

    // Unrepresentable impossible URL date also stays rejected and preserved in URL across claim-only resubmits until cleared.
    (document.getElementById('claimInput') as HTMLTextAreaElement).value = 'Panama earthquake kills 200';
    (document.getElementById('verifyForm') as HTMLFormElement).requestSubmit();
    await vi.waitFor(() => expect(searchCalls()).toHaveLength(2));
    expect(physicalCalls()).toHaveLength(0);
    expect(document.querySelector('.vc-physical')?.textContent).toContain(PHYSICAL_CLAIM_TIME_ERROR);
    expect(new URLSearchParams(location.search).get('claimed_at')).toBe('2026-02-30T12:00:00Z');
  });

  it('renders physical corroboration independently even when headline search fails with 503', async () => {
    fetchMock.mockImplementation((input: unknown) =>
      isSearch(input) ? Promise.resolve(json({}, 503)) : defaultFetch(input),
    );
    history.replaceState(null, '', '/verify?claim=Trump%20strikes%20diesel%20deal%20with%20Putin');
    await import('@/verify-main');
    await vi.waitFor(() => expect(document.querySelector('.vc-error')).not.toBeNull());
    await vi.waitFor(() =>
      expect(document.querySelector('.vc-physical')?.getAttribute('data-physical-state')).toBe('sensor-corroborated'),
    );
    expect(document.querySelector('.vc-card')).toBeNull();
    expect(document.querySelectorAll('.fc-list li')).toHaveLength(2);
  });

  it('renders hardened modality labels, Not Observable for non-orbital blind, abstention hints, and clean uploader separators', () => {
    const html = renderPhysicalVerificationHtml(
      {
        physicalState: 'sensors-blind',
        observations: [
          {
            modality: 'orbital',
            state: 'blind',
            summary: 'Optical cloud obscuration',
            sourceKey: 'orbital:point-passes:v1',
            evidenceIds: [],
            reasonCode: 'orbital_cloud_obscured',
          },
          {
            modality: 'maritime',
            state: 'blind',
            summary: 'Target coordinates lie on inland territory outside UKMTO maritime waters.',
            sourceKey: 'maritime:ukmto-incidents:v1',
            evidenceIds: [],
            reasonCode: 'maritime_inland_target',
          },
        ],
        mediaOrigins: [
          {
            originId: 'orig-clean',
            canonicalUrl: 'https://cdn.example.org/clip.jpg',
            firstSeenAt: '2026-10-09T18:00:00.000Z',
            firstSeenUploader: '',
            itemCount: 1,
            repostCount: 0,
            recycledAcrossWindows: false,
            priorSeenAt: '',
            priorTitle: '',
          },
        ],
        verdictTrace: {
          claim: 'Workers labor strike in Paris',
          claimCategory: 'general',
          resolvedSpacetime: null,
          locationAbstained: true,
          sensorsQueried: ['orbital', 'maritime'],
          evidenceIds: [],
          rulesEvaluated: ['rule:claim_not_physically_observable'],
          overrides: [],
          finalState: 'sensors-blind',
        },
        degraded: false,
        caveat: SHARED_PHYSICAL_VERDICT_CAVEAT,
        generatedAtMs: NOW,
      },
      NOW,
    );

    expect(html).toContain('Maritime (UKMTO / Nav Warnings)');
    expect(html).toContain('Cloud / Pass Blind');
    expect(html).toContain('Not Observable');
    expect(html).toContain('This headline does not describe a physically observable');
    expect(html).toContain('<code>orig-clean</code></span>');
    expect(html).not.toContain('<code>orig-clean</code> ·');
  });
});
