import { seedProfile, waitForBoot, waitForMap } from './_profile.mjs';

// Weather alerts that share one map point (#11863): open the marker, check that
// every alert at that point is listed and opens, and that Back returns to the
// list. The fixture replays the 7 WMO SWIC Serbia warnings that shared one
// centroid in production on 2026-12-05 (onset and expiry moved to the drive's
// clock), plus one lone Norwegian alert. TEST DATA served through a route.
// WM_VERIFY_HEADED=1 draws the deck.gl map; WM_VERIFY_MOBILE=1 drives the SVG map;
// WM_VERIFY_WEATHER_MAP=globe drives the 3D globe (#11871).
const SERBIA = [21.005859, 44.016521];
const REGIONS = ['Backa', 'Srem', 'Banat', 'Pomoravlje', 'Belgrade', 'Sumadija', 'Western Serbia'];

function fixture(now) {
  const window = { onset: new Date(now - 3_600_000).toISOString(), expires: new Date(now + 12 * 3_600_000).toISOString() };
  const serbia = REGIONS.map((region) => ({
    id: `swic-rs-${region.toLowerCase().replace(/\s+/g, '-')}`,
    event: 'Snow and Ice red',
    severity: 'Extreme',
    headline: `Snow and Ice ${region} red`,
    description: `Snow and Ice ${region} red`,
    areaDesc: region,
    ...window,
    coordinates: [],
    centroid: SERBIA,
    countryCode: 'RS',
    source: 'swic',
  }));
  const norway = {
    id: 'swic-no-oslo', event: 'Wind orange', severity: 'Severe', headline: 'Wind Oslo orange',
    description: 'Strong gusts along the coast.', areaDesc: 'Oslo', ...window,
    coordinates: [], centroid: [10.75, 59.91], countryCode: 'NO', source: 'swic',
  };
  return { alerts: [...serbia, norway] };
}

export default async function ({ page, base, shot, log }) {
  const mobile = process.env.WM_VERIFY_MOBILE === '1';
  await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 });
  const payload = fixture(Date.now());
  await page.route(/r2\.dev\/.*\.pmtiles|maps\.worldmonitor\.app\//, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'access-control-allow-origin': '*' } });
  });
  await page.route('**/api/bootstrap?*', async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('keys') === 'weatherAlerts') {
      return route.fulfill({ json: { data: { weatherAlerts: payload } } });
    }
    if (url.searchParams.get('tier') !== 'fast') return route.fallback();
    // weatherAlerts rides the fast tier, and a configured backend's live alerts
    // there would win over the single-key URL. Swap in the fixture, keep the rest.
    const response = await route.fetch().catch(() => null);
    const body = response?.ok() ? await response.json().catch(() => null) : null;
    if (!body?.data) return response ? route.fulfill({ response }) : route.fallback();
    body.data.weatherAlerts = payload;
    if (Array.isArray(body.missing)) body.missing = body.missing.filter((key) => key !== 'weatherAlerts');
    return route.fulfill({ response, json: body });
  });

  const mapMode = process.env.WM_VERIFY_WEATHER_MAP === 'globe' ? 'globe' : 'flat';
  await seedProfile(page, { localStorage: { 'worldmonitor-map-mode': JSON.stringify(mapMode) } });
  await page.goto(`${base}/dashboard?layers=weather&lat=${SERBIA[1]}&lon=${SERBIA[0]}&zoom=5`, { waitUntil: 'domcontentloaded' });
  await waitForBoot(page, { data: true });
  if (mobile) await page.locator('[data-mobile-tab="map"]').click();
  const renderer = await waitForMap(page);
  if (mapMode === 'globe' && renderer !== 'globe') throw new Error(`requested the globe map, got ${renderer}`);
  log('renderer', renderer, 'fixture alerts', payload.alerts.length);
  await page.waitForTimeout(2500);

  const popup = page.locator('.map-popup');
  if (renderer === 'globe') {
    const markers = page.locator('#mapContainer [title^="Snow and Ice"]');
    await markers.first().waitFor({ state: 'attached', timeout: 30_000 });
    const serbiaMarkers = await markers.count();
    log('globe markers at the Serbia point', serbiaMarkers);
    if (serbiaMarkers !== 1) throw new Error(`expected one globe marker at the Serbia point, found ${serbiaMarkers}`);
    // The globe spins on idle, so the marker never holds still for an actionability check.
    await markers.first().click({ force: true });
  } else if (renderer === 'svg') {
    const markers = page.locator('.weather-marker');
    await markers.first().waitFor({ state: 'attached', timeout: 30_000 });
    log('svg weather markers', await markers.count());
    // A real pointer click, so a covered marker fails the drive as it would fail a user.
    await markers.first().click();
  } else {
    const box = await page.locator('#deckgl-overlay, #mapContainer canvas').first().boundingBox();
    for (const [dx, dy] of [[0, 0], [0, -4], [0, 4], [-4, 0], [4, 0]]) {
      await page.mouse.click(box.x + box.width / 2 + dx, box.y + box.height / 2 + dy);
      if (await popup.isVisible().catch(() => false)) break;
      await page.waitForTimeout(400);
    }
  }
  await popup.waitFor({ timeout: 15_000 });
  await page.mouse.move(5, 5);
  const surface = renderer === 'globe' ? 'globe' : mobile ? 'mobile' : 'desktop';
  await shot(`weather-point-${surface}`);

  const items = popup.locator('[data-weather-index]');
  const count = await items.count();
  log('alerts listed at the point', count, await popup.locator('.popup-title').first().innerText());
  if (count !== REGIONS.length) throw new Error(`expected ${REGIONS.length} alerts at the Serbia point, listed ${count}`);
  for (let index = 0; index < count; index += 1) {
    await items.nth(index).click();
    const headline = await popup.locator('.popup-headline').innerText();
    if (headline !== `Snow and Ice ${REGIONS[index]} red`) throw new Error(`item ${index} opened "${headline}"`);
    if (await popup.locator('.popup-body > .popup-description').count()) throw new Error(`item ${index} repeats its headline as the description`);
    if (index === 0) await shot(`weather-member-${surface}`);
    await popup.locator('.popup-back').click();
  }
  log('every listed alert opened and Back restored the list');
  return { renderer, listed: count };
}
