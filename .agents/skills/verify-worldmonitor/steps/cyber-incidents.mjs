import assert from 'node:assert/strict';
import { recordedCyberIncidentsSnapshot } from '../../../../tests/helpers/cyber-incidents-fixture.mjs';
import { seedProfile, waitForBoot, waitForMap } from './_profile.mjs';

// Cyber Incidents layer (#12333): the opt-in key is read only once the layer
// is on, markers land on the victim's country, and a marker opens a popup with
// the victim, the kind, the dates and linked source headlines.
// RECORDED DATA: the snapshot is what the seeder builds from the 2026-12-11
// live digest and the model replies recorded that day, with times moved to the
// drive's clock. It does not prove a live seeder run.
// WM_VERIFY_HEADED=1 draws the deck.gl map; WM_VERIFY_CYBER_MAP=globe drives
// the 3D globe; WM_VERIFY_MOBILE=1 uses a 390px viewport, where the default
// SVG map does not offer the layer. WM_VERIFY_CENTER=lon,lat with WM_VERIFY_ZOOM
// frames another region and stops after the marker screenshot.
const ZOOM = 3.6;

/** Pixel offset of a point from the map centre in MapLibre's 512px Web Mercator. */
function offsetFromCentre(centre, point, zoom) {
  const world = 512 * 2 ** zoom;
  const x = (lon) => ((lon + 180) / 360) * world;
  const y = (lat) => {
    const sin = Math.sin((lat * Math.PI) / 180);
    return (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * world;
  };
  return [x(point.lon) - x(centre.lon), y(point.lat) - y(centre.lat)];
}

export default async function ({ page, base, shot, log }) {
  const mobile = process.env.WM_VERIFY_MOBILE === '1';
  const mapMode = process.env.WM_VERIFY_CYBER_MAP === 'globe' ? 'globe' : 'flat';
  await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 });

  const snapshot = await recordedCyberIncidentsSnapshot(Date.now() - 3_600_000);
  const byId = (id) => snapshot.incidents.find((incident) => incident.id === id);
  const woolworths = byId('AU:woolworths');
  const australia = byId('AU:_country');
  assert.ok(woolworths && australia, 'the recorded snapshot carries the Australian incidents');

  let requests = 0;
  await page.route('**/api/bootstrap?*', async (route) => {
    if (new URL(route.request().url()).searchParams.get('keys') !== 'cyberIncidents') return route.fallback();
    requests += 1;
    return route.fulfill({ json: { data: { cyberIncidents: snapshot }, missing: [] } });
  });
  // The basemap hosts allow only production origins, so a local drive renders
  // the overlay on a blank map. Re-serve them with a CORS header for evidence.
  await page.route(/r2\.dev\/.*\.pmtiles|maps\.worldmonitor\.app\//, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'access-control-allow-origin': '*' } });
  });

  await seedProfile(page, { localStorage: { 'worldmonitor-map-mode': JSON.stringify(mapMode) } });
  const framed = process.env.WM_VERIFY_CENTER?.split(',').map(Number);
  const view = framed ? { lon: framed[0], lat: framed[1], zoom: Number(process.env.WM_VERIFY_ZOOM ?? 2.5) } : { lon: woolworths.lon, lat: woolworths.lat, zoom: ZOOM };
  await page.goto(`${base}/dashboard?layers=hotspots&lat=${view.lat}&lon=${view.lon}&zoom=${view.zoom}`, { waitUntil: 'domcontentloaded' });
  await waitForBoot(page);
  if (mobile) await page.locator('[data-mobile-tab="map"]').click();
  const renderer = await waitForMap(page);
  if (mapMode === 'globe' && renderer !== 'globe') throw new Error(`requested the globe map, got ${renderer}`);
  const surface = `${renderer}-${mobile ? 'mobile' : 'desktop'}`;
  log('RECORDED snapshot from the 2026-12-11 capture', { incidents: snapshot.incidents.length, renderer, mobile });
  assert.equal(requests, 0, 'the opt-in key must not be read while the layer is off');

  const toggle = page.locator('.layer-toggle[data-layer="cyberIncidents"]');
  if (renderer === 'svg') {
    assert.equal(await toggle.count(), 0, 'the SVG map has no renderer for the layer and must not offer it');
    await shot(`not-offered-${surface}`);
    log('Assertions passed: layer not offered on the SVG map', { mobile });
    return { renderer, offered: false };
  }

  // A narrow map folds the Layers control; open it the way a user does.
  const disclosure = page.locator('.layer-toggles .map-control-disclosure[aria-expanded="false"], .deckgl-layer-toggles .map-control-disclosure[aria-expanded="false"]');
  if (await disclosure.count()) await disclosure.first().click();
  await toggle.scrollIntoViewIfNeeded();
  await shot(`before-enable-${surface}`);
  await toggle.click();
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('worldmonitor-layers') || '{}').cyberIncidents === true);
  for (let i = 0; i < 100 && requests === 0; i++) await page.waitForTimeout(100);
  assert.ok(requests >= 1, 'enabling the layer reads the key');
  await page.waitForFunction(() => (new URL(window.location.href).searchParams.get('layers') ?? '').split(',').includes('cyberIncidents'), null, { timeout: 15_000 });
  await page.waitForTimeout(2500);

  if (framed) {
    await shot(`markers-framed-${surface}`);
    log('Framed view captured', view);
    return { renderer, offered: true, requests };
  }

  const popup = page.locator('.map-popup');
  const openAt = async (incident, label) => {
    if (renderer === 'globe') {
      // The globe spins on idle, so the marker never holds still for an actionability check.
      await page.locator(`#mapContainer [aria-label^="${label}"]`).first().click({ force: true });
    } else {
      const box = await page.locator('#deckgl-overlay, #mapContainer canvas').first().boundingBox();
      const [dx, dy] = offsetFromCentre(woolworths, incident, ZOOM);
      const [cx, cy] = [box.x + box.width / 2 + dx, box.y + box.height / 2 + dy];
      await page.mouse.move(cx, cy);
      for (const [ox, oy] of [[0, 0], [0, -3], [0, 3], [-3, 0], [3, 0]]) {
        await page.mouse.click(cx + ox, cy + oy);
        if (await popup.isVisible().catch(() => false)) break;
        await page.waitForTimeout(400);
      }
    }
    await popup.waitFor({ timeout: 15_000 });
  };

  if (renderer === 'deckgl') {
    const legend = page.locator('#cyberIncidentsLegend');
    await legend.waitFor({ state: 'visible', timeout: 10_000 });
    const legendText = await legend.innerText();
    for (const label of ['Data breach', 'Ransomware', 'DDoS attack', 'Intrusion', 'Cyberattack']) {
      assert.ok(legendText.includes(label), `legend must show "${label}"`);
    }
    const box = await page.locator('#deckgl-overlay, #mapContainer canvas').first().boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const tooltip = page.locator('.deckgl-tooltip').filter({ hasText: 'Woolworths' });
    await tooltip.first().waitFor({ timeout: 10_000 });
    log('tooltip', await tooltip.first().innerText());
    await shot(`markers-${surface}`);
  } else {
    await page.locator('#mapContainer [aria-label^="Woolworths"]').first().waitFor({ state: 'attached', timeout: 30_000 });
    log('globe markers', await page.locator('#mapContainer .cyber-incident-globe-marker').count());
    await shot(`markers-${surface}`);
  }

  await openAt(woolworths, 'Woolworths');
  await page.mouse.move(5, 5);
  assert.equal(await popup.locator('.popup-title').innerText(), 'Woolworths');
  assert.match(await popup.locator('.popup-badge').innerText(), /data breach/i);
  assert.match(await popup.locator('.popup-stats').innerText(), /Australia/);
  const link = popup.locator('.popup-news-item a.news-title').first();
  assert.equal(await link.getAttribute('href'), woolworths.sources[0].link);
  assert.equal(await link.getAttribute('target'), '_blank');
  assert.match(await link.getAttribute('rel'), /noopener/);
  assert.equal(await link.innerText(), woolworths.sources[0].title);
  await shot(`popup-woolworths-${surface}`);
  await popup.locator('.popup-close').click();
  await popup.waitFor({ state: 'hidden', timeout: 10_000 });

  await openAt(australia, 'Reported cyberattacks in Australia');
  await page.mouse.move(5, 5);
  assert.equal(await popup.locator('.popup-title').innerText(), 'Reported cyberattacks in Australia');
  assert.equal(await popup.locator('.popup-news-item').count(), australia.sources.length);
  assert.match(await popup.locator('.popup-body').innerText(), /name no single organization/);
  await shot(`popup-australia-${surface}`);
  await popup.locator('.popup-close').click();

  await toggle.click();
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('worldmonitor-layers')).cyberIncidents === false);
  await page.waitForTimeout(800);
  if (renderer === 'deckgl') assert.equal(await page.locator('#cyberIncidentsLegend').isVisible(), false, 'the legend hides with the layer');
  else assert.equal(await page.locator('#mapContainer .cyber-incident-globe-marker').count(), 0, 'the markers leave with the layer');
  await shot(`disabled-${surface}`);
  log('Assertions passed', { requests, renderer, mobile });
  return { renderer, offered: true, requests };
}
