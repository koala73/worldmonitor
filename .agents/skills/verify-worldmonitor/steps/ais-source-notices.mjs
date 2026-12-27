import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { seedProfile, waitForBoot, waitForMap } from './_profile.mjs';

// AIS source credits, the not-for-navigation notice and the "No AIS coverage"
// label (#11665).
// CONTROLLED DATA: the vessel snapshot is a stub whose status.sources is
// WM_VERIFY_AIS_SOURCES (default "pelyr"). The chokepoint status is the JSON
// file named by WM_VERIFY_CHOKEPOINT_FIXTURE, produced by running the real
// handler with a stubbed relay and Redis. Neither proves a live feed.
// WM_VERIFY_MOBILE=1 uses a 390px viewport; WM_VERIFY_HEADED=1 draws deck.gl.
const SOURCES = (process.env.WM_VERIFY_AIS_SOURCES ?? 'pelyr').split(',').filter(Boolean);
// Mirrors AIS_COVERAGE_GAPS in shared/ais-source-notices.ts: the gap shows only
// while every active source lacks coverage; credits show whenever Pelyr is active.
const GAP_PROVIDERS = new Set(['pelyr']);
// Providers with credits in AIS_CREDITS; aisstream has none.
const CREDITED = SOURCES.some((source) => source === 'pelyr' || source === 'openwaters');
const PELYR = SOURCES.includes('pelyr');
const GAP = SOURCES.length > 0 && SOURCES.every((source) => GAP_PROVIDERS.has(source));
const FIXTURE = process.env.WM_VERIFY_CHOKEPOINT_FIXTURE;

function vesselSnapshot() {
  const zone = (id, lat, lon, ships) => ({
    id, name: id, location: { latitude: lat, longitude: lon }, intensity: 0.6, deltaPct: 0, shipsPerDay: ships, note: '',
  });
  return {
    snapshot: {
      snapshotAt: Date.now(),
      sequence: 1,
      densityZones: [zone('malacca-1', 2.5, 101.5, 120), zone('dover-1', 51.0, 1.5, 90), zone('gibraltar-1', 36.0, -5.4, 70)],
      disruptions: [],
      status: { connected: true, vessels: 1200, messages: 50000, sources: SOURCES },
      candidateReports: [],
      tankerReports: [],
    },
    fetchedAt: Date.now(),
    dataAvailable: true,
  };
}

export default async function ({ page, base, shot, log }) {
  assert.ok(FIXTURE, 'set WM_VERIFY_CHOKEPOINT_FIXTURE to a chokepoint status JSON file');
  const chokepoints = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  const mobile = process.env.WM_VERIFY_MOBILE === '1';
  await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 });

  await page.route('**/api/maritime/v1/get-vessel-snapshot*', (route) => route.fulfill({ json: vesselSnapshot() }));
  await page.route('**/api/supply-chain/v1/get-chokepoint-status*', (route) => route.fulfill({ json: chokepoints }));
  // The basemap hosts allow only production origins; re-serve them with CORS.
  await page.route(/r2\.dev\/.*\.pmtiles|maps\.worldmonitor\.app\//, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'access-control-allow-origin': '*' } });
  });

  await seedProfile(page);
  await page.goto(`${base}/dashboard?layers=ais,military&lat=20&lon=50&zoom=2.4`, { waitUntil: 'domcontentloaded' });
  await waitForBoot(page);
  if (mobile) await page.locator('[data-mobile-tab="map"]').click().catch(() => {});
  const renderer = await waitForMap(page);
  log('CONTROLLED snapshot', { sources: SOURCES, renderer, mobile, aisSources: chokepoints.aisSources });

  const notice = page.locator('#mapContainer .ais-map-notice');
  await notice.waitFor({ state: 'visible', timeout: 60_000 });
  await page.waitForFunction(
    (want) => {
      const el = document.querySelector('#mapContainer .ais-map-notice');
      return !!el && (want ? !!el.querySelector('.ais-map-notice-credits') : !el.querySelector('.ais-map-notice-credits'));
    },
    CREDITED,
    { timeout: 60_000 },
  );
  const noticeText = await notice.innerText();
  log('map notice:', noticeText);
  assert.match(noticeText, /Ship positions may be incomplete or delayed\. Not for navigation, safety or compliance\./);
  if (GAP) assert.match(noticeText, /No AIS coverage: (Suez Canal, Strait of Hormuz|Strait of Hormuz, Suez Canal), Bab el-Mandeb/);
  else assert.doesNotMatch(noticeText, /No AIS coverage/);
  if (CREDITED) {
    assert.match(noticeText, /Ship data:/);
    await shot(`map-notice-${SOURCES.join('+')}-${mobile ? 'mobile' : 'desktop'}-collapsed`);
    await notice.locator('.ais-map-notice-credits summary').first().click();
  } else {
    assert.doesNotMatch(noticeText, /Ship data:/);
  }
  if (PELYR) {
    const full = await notice.innerText();
    assert.match(full, /AIS data from Pelyr \(pelyr\.com\), Pelyr Data Licence 2\.0\./);
    assert.match(full, /Source: Fintraffic \/ digitraffic\.fi, license CC 4\.0 BY\./);
  } else {
    assert.doesNotMatch(noticeText, /Pelyr/);
  }
  if (SOURCES.includes('openwaters')) assert.match(noticeText, /Open Waters AIS/);
  await shot(`map-notice-${SOURCES.join('+')}-${mobile ? 'mobile' : 'desktop'}`);

  // A renderer switch empties the map container; the notice must come back.
  // The globe needs WebGL, which a headless browser may not have.
  if (renderer === 'deckgl' || process.env.WM_VERIFY_HEADED === '1') {
    const flatClass = await page.evaluate(() => (document.querySelector('#mapContainer')?.classList.contains('svg-mode') ? 'svg-mode' : 'deckgl-mode'));
    await page.locator('.map-dim-btn[data-mode="globe"]').click();
    await page.waitForFunction(() => document.querySelector('#mapContainer')?.classList.contains('globe-mode'), null, { timeout: 60_000 });
    await notice.waitFor({ state: 'visible', timeout: 30_000 });
    // The notice must not cover the globe's time controls.
    const slider = page.locator('#mapContainer .globe-time-slider');
    if (await slider.isVisible()) {
      const a = await notice.boundingBox();
      const b = await slider.boundingBox();
      const overlaps = a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
      log('globe boxes', { notice: a, slider: b, overlaps });
      assert.equal(overlaps, false, 'the AIS notice overlaps the globe time slider');
    }
    await shot(`map-notice-${SOURCES.join('+')}-${mobile ? 'mobile' : 'desktop'}-globe`);
    await page.locator('.map-dim-btn[data-mode="flat"]').click();
    await page.waitForFunction((cls) => document.querySelector('#mapContainer')?.classList.contains(cls), flatClass, { timeout: 60_000 });
    await notice.waitFor({ state: 'visible', timeout: 30_000 });
    assert.match(await notice.innerText(), /Not for navigation/);
  }

  // The supply-chain panel's chokepoint cards.
  const panel = page.locator('#panelsGrid .panel[data-panel="supply-chain"]');
  if (mobile) await page.locator('[data-mobile-tab="today"]').first().click().catch(() => {});
  await panel.waitFor({ state: 'attached', timeout: 60_000 });
  await panel.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => {
    const el = document.querySelector('#panelsGrid .panel[data-panel="supply-chain"]');
    return !!el && /Strait of Hormuz/.test(el.textContent || '');
  }, null, { timeout: 60_000 });
  const panelText = await panel.innerText();
  if (GAP) assert.match(panelText, /No AIS coverage/);
  else assert.doesNotMatch(panelText, /No AIS coverage/);
  if (CREDITED) assert.match(panelText, /Ship data:/);
  else assert.doesNotMatch(panelText, /Ship data:/);
  if (PELYR) assert.match(panelText, /Pelyr/);
  if (SOURCES.includes('openwaters')) assert.match(panelText, /Open Waters AIS/);
  await shot(`supply-chain-${SOURCES.join('+')}-${mobile ? 'mobile' : 'desktop'}`);
  return { renderer, sources: SOURCES };
}
