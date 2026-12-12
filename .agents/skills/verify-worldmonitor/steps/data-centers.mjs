import assert from 'node:assert/strict';
import { seedProfile, waitForBoot, waitForMap } from './_profile.mjs';

// Data Centers layer: one layer, every mark a circle sized by IT power. AI campuses (purple, Epoch AI and
// CNAS) draw on every renderer; the ~11,600 OpenStreetMap and 451 Research sites (blue) draw only on the
// WebGL map, from a ~660 KB extract read at idle once the layer is on.
// Run headed (WM_VERIFY_HEADED=1) for the WebGL map; headless lands on the SVG map, which this step also checks.
// WM_VERIFY_MOBILE=1 uses a 390x844 viewport.
// With WM_VERIFY_VARIANT=tech the layer is on by default, and the step checks the extract stays off the boot path.
// Real data, no synthetic responses. Marks are found by centring the map on a known row, so a click at the
// map centre lands on it.

const REPRINT = 'Reprinted with permission of S&P Global';
const SITES = {
  osmWithPower: { lon: -77.47519, lat: 39.01041 },
  // An 8.8 MW 451 Research site in Miami with no other mark within 1.5 km.
  only451: { lon: -80.32521, lat: 25.77374 },
};
// edc-meta-hyperion, the largest campus (2,786 MW).
const HYPERION = { lon: -91.6268, lat: 32.4676 };

export default async function ({ page, base, shot, log }) {
  const tech = process.env.WM_VERIFY_VARIANT === 'tech';
  const mobile = process.env.WM_VERIFY_MOBILE === '1';
  await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 1000 });
  const t0 = Date.now();
  let extractRequests = 0;
  let extractRequestedAt = null;
  page.on('request', (req) => {
    if (!req.url().includes('/data/data-centers.json')) return;
    extractRequests += 1;
    extractRequestedAt ??= Date.now() - t0;
  });
  // The basemap hosts allow only production origins; re-serve them with CORS so the map is not blank.
  await page.route(/r2\.dev\/.*\.pmtiles|maps\.worldmonitor\.app\//, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'access-control-allow-origin': '*' } });
  });
  await seedProfile(page, { variant: tech ? 'tech' : 'full' });

  if (tech) {
    // Stamp the map's mount in the browser's own clock, so it compares with the request's resource
    // timing; Node only sees the mount when waitForMap next polls, which can be after the request.
    await page.addInitScript(() => {
      // The dashboard makes far more than the default 250 resource-timing entries.
      performance.setResourceTimingBufferSize(20_000);
      const stamp = () => {
        const el = document.getElementById('mapContainer');
        if (el && /\b(deckgl|globe|svg)-mode\b/.test(el.className) && !el.hasAttribute('aria-busy')) {
          window.__wmMapMountedAt ??= performance.now();
        }
      };
      new MutationObserver(stamp).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'aria-busy'] });
    });
    // No layers param: the tech variant's own defaults turn Data Centers on.
    await page.goto(`${base}/dashboard`, { waitUntil: 'domcontentloaded' });
    await waitForBoot(page);
    const bootedAt = Date.now() - t0;
    const renderer = await waitForMap(page);
    const mapAt = Date.now() - t0;
    await page.waitForResponse((r) => r.url().includes('/data/data-centers.json') && r.ok(), { timeout: 30_000 }).catch(() => {});
    log('tech boot', { renderer, bootedAt, mapAt, extractRequestedAt, extractRequests });
    const browserTimes = await page.evaluate(() => ({
      mountedAt: window.__wmMapMountedAt ?? null,
      requestedAt: performance.getEntriesByType('resource').find((e) => e.name.includes('/data/data-centers.json'))?.startTime ?? null,
    }));
    log('browser clock', browserTimes);
    if (renderer === 'deckgl') {
      assert.ok(extractRequestedAt != null && browserTimes.requestedAt != null, 'the tech default map loads the extract');
      assert.ok(browserTimes.mountedAt != null, 'the map mount was stamped');
      assert.ok(browserTimes.requestedAt >= browserTimes.mountedAt, 'the extract is requested only after the map has mounted');
    } else {
      assert.equal(extractRequests, 0, 'the SVG map never reads the extract');
    }
    await page.waitForTimeout(1500);
    await shot('tech-default');
    return;
  }

  // Centred on Hyperion: the SVG map keeps the campuses nearest the view centre when a low-memory device caps
  // its markers, so the largest-circle check below must not depend on Hyperion surviving that cap far away.
  await page.goto(`${base}/dashboard?layers=hotspots&lat=${HYPERION.lat}&lon=${HYPERION.lon}&zoom=1.6`, { waitUntil: 'domcontentloaded' });
  await waitForBoot(page);
  const renderer = await waitForMap(page);
  log('renderer', renderer);
  assert.equal(extractRequests, 0, 'the extract must not load while the layer is off');
  const toggle = page.locator('.layer-toggle[data-layer="datacenters"]');
  assert.equal(await toggle.count(), 1, 'one Data Centers toggle');
  assert.match(await toggle.innerText(), /data centers/i);
  assert.equal(await page.locator('.layer-toggle[data-layer="allDataCenters"]').count(), 0, 'no second data center layer');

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
    assert.equal(extractRequests, 0, 'the SVG map never reads the extract');
    await shot(mobile ? 'svg-mobile' : 'svg-world');
    return;
  }
  await shot('layer-off');

  const worldLoaded = page.waitForResponse((r) => r.url().includes('/data/data-centers.json') && r.ok(), { timeout: 30_000 });
  await toggle.click();
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('worldmonitor-layers') || '{}').datacenters === true);
  await worldLoaded;
  await page.waitForTimeout(1500);
  assert.equal(extractRequests, 1, 'enabling the layer reads the extract exactly once');
  await shot('world-zoom');

  // waitForMap only proves the renderer is up; the extract can take longer (the loader allows 30 s),
  // so wait for its response before shooting or clicking, then give deck.gl a frame or two.
  const open = async (spec, zoom) => {
    const loaded = page.waitForResponse((r) => r.url().includes('/data/data-centers.json') && r.ok(), { timeout: 30_000 });
    await page.goto(`${base}/dashboard?layers=datacenters&lat=${spec.lat}&lon=${spec.lon}&zoom=${zoom}`, { waitUntil: 'domcontentloaded' });
    await waitForBoot(page);
    await waitForMap(page);
    await loaded;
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

  await open({ lat: 25, lon: 10 }, 1.6);
  await shot('world-only-data-centers');
  await open({ lat: 38, lon: -96 }, 4);
  await shot('us-zoom4');
  await open({ lat: 50, lon: 10 }, 3.5);
  await shot('europe-zoom3_5');
  await open({ lat: 39.0, lon: -77.47 }, 9);
  await shot('ashburn-zoom9');
  await open({ lat: 50.11, lon: 8.68 }, 9);
  await shot('frankfurt-zoom9');

  // The gigawatt campus is a purple circle at state zoom, and a click on it opens its Frontier popup.
  await open(HYPERION, 6);
  const hyperionText = await clickCentre('hyperion');
  log('Hyperion popup', hyperionText);
  assert.match(hyperionText, /Hyperion/);
  assert.match(hyperionText, /Epoch AI/);
  await shot('popup-hyperion');

  await open(SITES.osmWithPower, 16);
  const osmText = await clickCentre();
  log('OSM site popup', osmText);
  // A dense campus: the picker may choose a neighbouring dot, so assert the popup shape, not one name.
  assert.match(osmText, /OPERATOR/);
  assert.match(osmText, /© OpenStreetMap contributors/);
  assert.equal(osmText.includes(REPRINT), /MW \(451 Research\)/.test(osmText), 'the S&P reprint notice shows exactly when 451 power does');
  assert.ok(await page.locator('.map-popup a[href^="https://www.openstreetmap.org/"]').count() >= 2, 'OSM object link and licence link');
  await shot('popup-osm-with-power');

  await open(SITES.only451, 16);
  const onlyText = await clickCentre();
  log('451-only site popup', onlyText);
  assert.match(onlyText, /8\.8 MW \(451 Research\)/);
  assert.match(onlyText, /United States of America/);
  assert.ok(onlyText.includes(REPRINT), 'a 451-only site carries the S&P reprint notice');
  assert.ok(!onlyText.includes('© OpenStreetMap contributors'), 'a 451-only site is not OpenStreetMap data');
  await shot('popup-451-only');
  log('Assertions passed', { extractRequests });
}
