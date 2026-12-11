import assert from 'node:assert/strict';
import { seedProfile, waitForBoot, waitForMap } from './_profile.mjs';

// AI Data Centers layer: every AI campus (Epoch AI GPU Clusters and Frontier Data Centers, CNAS) is a purple
// circle sized by facility power, at every zoom, on the WebGL map, the SVG map and the globe.
// Run headed (WM_VERIFY_HEADED=1) for the WebGL map; headless lands on the SVG map, which this step also checks.
// WM_VERIFY_MOBILE=1 uses a 390x844 viewport.
// Real data, no synthetic responses. Campuses are found by centring the map on a known row, so a click at the
// map centre lands on it.

// edc-meta-hyperion, the largest campus (2,786 MW).
const HYPERION = { lon: -91.6268, lat: 32.4676 };

export default async function ({ page, base, shot, log }) {
  const mobile = process.env.WM_VERIFY_MOBILE === '1';
  await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 1000 });
  // The basemap hosts allow only production origins; re-serve them with CORS so the map is not blank.
  await page.route(/r2\.dev\/.*\.pmtiles|maps\.worldmonitor\.app\//, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'access-control-allow-origin': '*' } });
  });
  await seedProfile(page, { variant: 'full' });

  // Centred on Hyperion: the SVG map keeps the campuses nearest the view centre when a low-memory device caps
  // its markers, so the largest-circle check below must not depend on Hyperion surviving that cap far away.
  await page.goto(`${base}/dashboard?layers=hotspots&lat=${HYPERION.lat}&lon=${HYPERION.lon}&zoom=1.6`, { waitUntil: 'domcontentloaded' });
  await waitForBoot(page);
  const renderer = await waitForMap(page);
  log('renderer', renderer);
  const toggle = page.locator('.layer-toggle[data-layer="datacenters"]');
  assert.equal(await toggle.count(), 1, 'one AI Data Centers toggle');

  if (renderer !== 'deckgl') {
    // Phones start with the layer list collapsed.
    if (mobile && !(await toggle.isVisible())) await page.locator('#layerToggles').getByText(/^Layers/).first().click();
    await toggle.click();
    await page.waitForSelector('.datacenter-marker');
    const sizes = await page.$$eval('.datacenter-marker', (els) => els.map((el) => ({
      size: parseFloat(el.style.getPropertyValue('--dc-size')), text: el.textContent, label: el.getAttribute('aria-label'),
    })));
    log('SVG circles', { count: sizes.length, largest: sizes.reduce((a, b) => (b.size > a.size ? b : a)) });
    assert.ok(sizes.every((s) => s.size > 0 && s.text === ''), 'every AI campus is a sized circle, not an emoji');
    assert.match(sizes.reduce((a, b) => (b.size > a.size ? b : a)).label, /Hyperion/, 'the largest circle is the 2.8 GW Hyperion campus');
    if (mobile) await page.locator('#layerToggles').getByText(/^Layers/).first().click();
    await page.waitForTimeout(1000);
    await shot(mobile ? 'svg-mobile' : 'svg-world');
    return;
  }
  await shot('layer-off');

  await toggle.click();
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('worldmonitor-layers') || '{}').datacenters === true);
  await page.waitForTimeout(1500);
  await shot('world-zoom');

  const open = async (spec, zoom) => {
    await page.goto(`${base}/dashboard?layers=datacenters&lat=${spec.lat}&lon=${spec.lon}&zoom=${zoom}`, { waitUntil: 'domcontentloaded' });
    await waitForBoot(page);
    await waitForMap(page);
    await page.waitForTimeout(1800);
  };
  const clickCentre = async (name) => {
    const box = await page.locator('#mapContainer').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(800);
    if (name) await shot(`${name}-hover`);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    const popup = page.locator('.map-popup');
    await popup.waitFor({ timeout: 10_000 });
    return popup.innerText();
  };

  await open({ lat: 38, lon: -96 }, 4);
  await shot('us-zoom4');
  await open({ lat: 50, lon: 10 }, 3.5);
  await shot('europe-zoom3_5');

  // The gigawatt campus is a purple circle at state zoom, and a click on it opens its Frontier popup.
  await open(HYPERION, 6);
  const hyperionText = await clickCentre('hyperion');
  log('Hyperion popup', hyperionText);
  assert.match(hyperionText, /Hyperion/);
  assert.match(hyperionText, /Epoch AI/);
  await shot('popup-hyperion');
  log('Assertions passed');
}
