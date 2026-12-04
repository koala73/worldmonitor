import { expect, test, type Page } from '@playwright/test';
import { evidenceScreenshot } from './evidence-screenshot';

const VERIFY_PATH = '/verify.html';

const EMPTY_FACT_CHECKS = {
  state: 'ok',
  factChecks: [],
  caveat: 'Fact-checks are quoted from external IFCN-verified publishers.',
};

const DEFAULT_CAVEAT =
  'Sensor observability, not a truth ruling: corroborated means a physical feed recorded an anomaly in the claimed window; blind or unavailable means the sensor could not observe it.';

function recentTimes() {
  const nowMs = Date.now();
  return {
    nowMs,
    headline1Ms: nowMs - 18 * 60_000,
    headline2Ms: nowMs - 12 * 60_000,
    readAtIso: new Date(nowMs - 2 * 60_000).toISOString(),
    thermalMs: nowMs - 15 * 60_000,
    orbitalMs: nowMs - 45 * 60_000,
    maritimeMs: nowMs - 20 * 60_000,
    windowStartMs: nowMs - 12 * 3_600_000,
    windowEndMs: nowMs + 6 * 3_600_000,
  };
}

async function stubVerifyApis(
  page: Page,
  nowMs: number,
  readAtIso: string,
  headline1Ms: number,
  headline2Ms: number,
  physicalHandler: (reqBody: Record<string, unknown>) => { status?: number; body: unknown },
): Promise<Record<string, unknown>[]> {
  const capturedPhysicalRequests: Record<string, unknown>[] = [];
  const headlineBody = {
    headlines: [
      {
        source: 'Reuters',
        title: 'Refinery fire reported at Bandar Abbas oil terminal after blast',
        link: 'https://n.test/reuters-1',
        publishedAt: headline1Ms,
      },
      {
        source: 'BBC World',
        title: 'Blaze hits Bandar Abbas fuel depot near Strait of Hormuz',
        link: 'https://n.test/bbc-2',
        publishedAt: headline2Ms,
      },
    ],
    searchedHeadlines: 420,
    searchedFeeds: 28,
    feedTotal: 28,
    feedCached: 28,
    state: 'complete',
    readAt: readAtIso,
  };

  await page.route('**/api/news/v1/search-claim-headlines*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(headlineBody),
    });
  });
  await page.route('**/api/news/v1/search-fact-checks*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(EMPTY_FACT_CHECKS),
    });
  });
  await page.route('**/api/news/v1/verify-claim-physical', async (route) => {
    const reqJson = (route.request().postDataJSON() ?? {}) as Record<string, unknown>;
    capturedPhysicalRequests.push(reqJson);
    const reply = physicalHandler(reqJson);
    await route.fulfill({
      status: reply.status ?? 200,
      contentType: 'application/json',
      body: JSON.stringify({ ...((typeof reply.body === 'object' && reply.body) || {}), generatedAtMs: nowMs }),
    });
  });
  return capturedPhysicalRequests;
}

test.describe('/verify Cross-Modal Physical Verification UI (#11764)', () => {
  test('renders corroborated sensor matrix, pinned map, and expandable VerdictTrace on desktop and mobile', async ({
    page,
  }, testInfo) => {
    const t = recentTimes();
    await stubVerifyApis(page, t.nowMs, t.readAtIso, t.headline1Ms, t.headline2Ms, () => ({
      body: {
        physicalState: 'sensor-corroborated',
        observations: [
          {
            modality: 'thermal',
            state: 'corroborated',
            summary: 'NASA FIRMS detected 2 high-FRP hotspots (max 64 MW) within 1.8 km of Bandar Abbas terminal.',
            observedAtMs: t.thermalMs,
            distanceKm: 1.8,
            sourceKey: 'wildfire:fires:v1',
            evidenceIds: ['firms:viirs-4410', 'thermal:esc-12'],
            reasonCode: 'thermal_anomaly_matched',
          },
          {
            modality: 'orbital',
            state: 'blind',
            summary: 'Sentinel-2 optical overpass had 88% cloud cover over the target footprint.',
            observedAtMs: t.orbitalMs,
            cloudCoverPct: 88,
            sourceKey: 'orbital:point-passes:v1',
            evidenceIds: ['stac:S2B_88CLOUD'],
            reasonCode: 'orbital_cloud_obscured',
          },
          {
            modality: 'maritime',
            state: 'quiet',
            summary: 'UKMTO advisory feed covered Strait of Hormuz within window with zero maritime attack notices.',
            observedAtMs: t.maritimeMs,
            distanceKm: 12.4,
            sourceKey: 'maritime:ukmto-incidents:v1',
            evidenceIds: [],
            reasonCode: 'maritime_no_incident_in_window',
          },
        ],
        mediaOrigins: [],
        verdictTrace: {
          claim: 'Refinery fire reported at Bandar Abbas oil terminal',
          claimCategory: 'fire_industrial',
          resolvedSpacetime: {
            lat: 27.18,
            lon: 56.27,
            radiusKm: 35,
            windowStartMs: t.windowStartMs,
            windowEndMs: t.windowEndMs,
            source: 'cluster',
            locationConfidence: 0.85,
            placeLabel: 'Bandar Abbas Terminal, Iran',
          },
          locationAbstained: false,
          sensorsQueried: ['orbital', 'thermal', 'maritime'],
          evidenceIds: ['firms:viirs-4410', 'stac:S2B_88CLOUD', 'thermal:esc-12'],
          rulesEvaluated: ['rule:sensor_aggregation', 'rule:location_confidence_gate'],
          overrides: [],
          finalState: 'sensor-corroborated',
        },
        degraded: false,
        caveat: DEFAULT_CAVEAT,
      },
    }));

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(
      `${VERIFY_PATH}?claim=${encodeURIComponent('Refinery fire reported at Bandar Abbas oil terminal')}`,
    );

    const card = page.locator('.vc-card');
    await expect(card).toBeVisible();
    const physicalSection = page.locator('.vc-physical');
    await expect(physicalSection).toHaveAttribute('data-physical-state', 'sensor-corroborated');
    await expect(physicalSection.locator('.phys-location')).toHaveAttribute('data-location-state', 'pinned');
    await expect(physicalSection.locator('.phys-map-svg')).toBeVisible();
    await expect(physicalSection.locator('a[href*="/dashboard?lat=27.1800&lon=56.2700"]')).toBeVisible();
    await expect(physicalSection.locator('.phys-obs-row[data-modality="thermal"] .phys-badge')).toHaveText('Corroborated');
    await expect(physicalSection.locator('.phys-obs-row[data-modality="orbital"] .phys-badge')).toHaveText('Cloud / Pass Blind');
    await expect(physicalSection.locator('.phys-obs-row[data-modality="maritime"] .phys-badge')).toHaveText('Observed Quiet');

    const trace = physicalSection.locator('.phys-trace');
    await trace.locator('summary').click();
    await expect(trace.locator('.phys-trace-body')).toBeVisible();
    await expect(trace).toContainText('firms:viirs-4410');

    await evidenceScreenshot(
      page,
      { path: testInfo.outputPath('verify-physical-corroborated-desktop.png'), fullPage: true },
      { testInfo, name: 'verify-physical-corroborated-desktop' },
    );

    await page.setViewportSize({ width: 390, height: 844 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await evidenceScreenshot(
      page,
      { path: testInfo.outputPath('verify-physical-corroborated-mobile.png'), fullPage: true },
      { testInfo, name: 'verify-physical-corroborated-mobile' },
    );
  });

  test('renders observed-quiet state across primary feeds', async ({ page }) => {
    const t = recentTimes();
    await stubVerifyApis(page, t.nowMs, t.readAtIso, t.headline1Ms, t.headline2Ms, () => ({
      body: {
        physicalState: 'observed-quiet',
        observations: [
          {
            modality: 'aviation',
            state: 'quiet',
            summary: 'Monitored airport LHR (0.0 km) reported normal ops with no NOTAM closure.',
            observedAtMs: t.maritimeMs,
            distanceKm: 0,
            sourceKey: 'aviation:notam:closures:v2',
            evidenceIds: ['airport:LHR'],
            reasonCode: 'aviation_normal_ops_observed',
          },
        ],
        mediaOrigins: [],
        verdictTrace: {
          claim: 'NOTAM closes LHR runway today',
          claimCategory: 'airspace_closure',
          resolvedSpacetime: {
            lat: 51.47,
            lon: -0.4543,
            radiusKm: 100,
            windowStartMs: t.windowStartMs,
            windowEndMs: t.windowEndMs,
            source: 'cluster',
            locationConfidence: 0.9,
            placeLabel: 'Heathrow Airport (LHR)',
          },
          locationAbstained: false,
          sensorsQueried: ['aviation'],
          evidenceIds: ['airport:LHR'],
          rulesEvaluated: ['rule:sensor_aggregation'],
          overrides: [],
          finalState: 'observed-quiet',
        },
        degraded: false,
        caveat: DEFAULT_CAVEAT,
      },
    }));

    await page.goto(`${VERIFY_PATH}?claim=${encodeURIComponent('NOTAM closes LHR runway today')}`);
    const physicalSection = page.locator('.vc-physical');
    await expect(physicalSection).toHaveAttribute('data-physical-state', 'observed-quiet');
    await expect(physicalSection.locator('.phys-pill')).toHaveText('Observed Quiet');
    await expect(physicalSection.locator('.phys-obs-row[data-modality="aviation"] .phys-badge')).toHaveText('Observed Quiet');
  });

  test('renders cloud-blind orbital read and recycled media provenance override warning', async ({ page }, testInfo) => {
    const t = recentTimes();
    const captured = await stubVerifyApis(page, t.nowMs, t.readAtIso, t.headline1Ms, t.headline2Ms, () => ({
      body: {
        physicalState: 'contested-or-recycled',
        observations: [
          {
            modality: 'orbital',
            state: 'blind',
            summary: 'Optical acquisition obscured by 94% cloud cover.',
            observedAtMs: t.orbitalMs,
            cloudCoverPct: 94,
            sourceKey: 'orbital:point-passes:v1',
            evidenceIds: ['stac:S2A_94CLOUD'],
            reasonCode: 'orbital_cloud_obscured',
          },
          {
            modality: 'thermal',
            state: 'corroborated',
            summary: 'Thermal anomaly matched within 4.1 km.',
            observedAtMs: t.thermalMs,
            distanceKm: 4.1,
            sourceKey: 'wildfire:fires:v1',
            evidenceIds: ['firms:demo-1'],
            reasonCode: 'thermal_anomaly_matched',
          },
        ],
        mediaOrigins: [
          {
            originId: 'orig-991a',
            canonicalUrl: 'https://cdn.example.org/oil-smoke.jpg',
            firstSeenAt: '2024-03-11T09:15:00.000Z',
            firstSeenUploader: 'archive_wire',
            itemCount: 3,
            repostCount: 2,
            recycledAcrossWindows: true,
            priorSeenAt: '2024-03-11T09:15:00.000Z',
            priorTitle: '2024 refinery storage blaze',
          },
        ],
        verdictTrace: {
          claim: 'Refinery blast footage tonight',
          claimCategory: 'fire_industrial',
          resolvedSpacetime: {
            lat: 27.18,
            lon: 56.27,
            radiusKm: 35,
            windowStartMs: t.windowStartMs,
            windowEndMs: t.windowEndMs,
            source: 'explicit',
            locationConfidence: 1.0,
            placeLabel: '',
          },
          locationAbstained: false,
          sensorsQueried: ['orbital', 'thermal'],
          evidenceIds: ['firms:demo-1', 'stac:S2A_94CLOUD'],
          rulesEvaluated: ['rule:sensor_aggregation', 'rule:recycled_media_override'],
          overrides: [
            {
              ruleId: 'rule:recycled_media_override',
              fromState: 'sensor-corroborated',
              toState: 'contested-or-recycled',
              reason: 'Submitted media matches a sighting from an earlier incident window.',
            },
          ],
          finalState: 'contested-or-recycled',
        },
        degraded: false,
        caveat: DEFAULT_CAVEAT,
      },
    }));

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${VERIFY_PATH}?claim=${encodeURIComponent('Refinery blast footage tonight')}&lat=27.18&lon=56.27&media=${encodeURIComponent('https://cdn.example.org/oil-smoke.jpg')}`);
    const physicalSection = page.locator('.vc-physical');
    await expect(physicalSection).toHaveAttribute('data-physical-state', 'contested-or-recycled');
    expect(captured[0]).toMatchObject({
      claim: 'Refinery blast footage tonight',
      lat: 27.18,
      lon: 56.27,
      mediaUrls: ['https://cdn.example.org/oil-smoke.jpg'],
    });
    await expect(physicalSection.locator('.phys-obs-row[data-modality="orbital"]')).toContainText('94% cloud');
    await expect(physicalSection.locator('.phys-recycled')).toContainText('Recycled Media');
    await expect(physicalSection.locator('.phys-recycled')).toContainText('2024 refinery storage blaze');

    await evidenceScreenshot(
      page,
      { path: testInfo.outputPath('verify-physical-recycled-media.png'), fullPage: true },
      { testInfo, name: 'verify-physical-recycled-media' },
    );
  });

  test('abstains from map pinning when location confidence is below threshold', async ({ page }, testInfo) => {
    const t = recentTimes();
    await stubVerifyApis(page, t.nowMs, t.readAtIso, t.headline1Ms, t.headline2Ms, () => ({
      body: {
        physicalState: 'media-only-unconfirmed',
        observations: [],
        mediaOrigins: [],
        verdictTrace: {
          claim: 'Explosion reported near unnamed border post',
          claimCategory: 'kinetic_strike',
          resolvedSpacetime: {
            lat: 33.4,
            lon: 44.3,
            radiusKm: 35,
            windowStartMs: t.windowStartMs,
            windowEndMs: t.windowEndMs,
            source: 'geocoder',
            locationConfidence: 0.62,
            placeLabel: 'Unnamed post',
          },
          locationAbstained: true,
          sensorsQueried: [],
          evidenceIds: [],
          rulesEvaluated: ['rule:location_confidence_gate'],
          overrides: [
            {
              ruleId: 'rule:location_confidence_gate',
              fromState: 'sensors-blind',
              toState: 'media-only-unconfirmed',
              reason: 'Location confidence 0.62 fell below unseen-uploader floor 0.75.',
            },
          ],
          finalState: 'media-only-unconfirmed',
        },
        degraded: false,
        caveat: DEFAULT_CAVEAT,
      },
    }));

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${VERIFY_PATH}?claim=${encodeURIComponent('Explosion reported near unnamed border post')}`);
    const physicalSection = page.locator('.vc-physical');
    await expect(physicalSection).toHaveAttribute('data-physical-state', 'media-only-unconfirmed');
    await expect(physicalSection.locator('.phys-location')).toHaveAttribute('data-location-state', 'abstained');
    await expect(physicalSection.locator('.phys-location')).toContainText('Location Unconfirmed — Abstained');
    await expect(physicalSection.locator('.phys-map-svg')).toHaveCount(0);
    await expect(physicalSection.locator('a[href*="/dashboard?lat="]')).toHaveCount(0);

    await evidenceScreenshot(
      page,
      { path: testInfo.outputPath('verify-physical-abstained.png'), fullPage: true },
      { testInfo, name: 'verify-physical-abstained' },
    );
  });

  test('keeps headline coverage and fact-checks intact when VerifyClaimPhysical fails', async ({ page }) => {
    const t = recentTimes();
    await stubVerifyApis(page, t.nowMs, t.readAtIso, t.headline1Ms, t.headline2Ms, () => ({
      status: 503,
      body: { error: 'upstream sensor timeout' },
    }));

    await page.goto(`${VERIFY_PATH}?claim=${encodeURIComponent('Refinery fire reported at Bandar Abbas')}`);
    await expect(page.locator('.vc-card')).toHaveClass(/vc-corroborated/);
    await expect(page.locator('.vc-factchecks')).toContainText('No published fact-check');
    const physicalSection = page.locator('.vc-physical');
    await expect(physicalSection).toHaveAttribute('data-physical-state', 'unavailable');
    await expect(physicalSection.locator('.phys-degraded')).toHaveText('Degraded read');
    await expect(physicalSection).toContainText('HTTP 503');
  });
});
