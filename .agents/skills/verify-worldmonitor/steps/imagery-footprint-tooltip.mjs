/**
 * #11882: hovering a satellite imagery footprint on the flat map shows the
 * scene's capture time formatted in UTC, not the raw STAC ISO string.
 */
import { seedProfile, waitForBoot, waitForMap } from './_profile.mjs';

const LAT = 25.28;
const LON = 51.52;
const DATETIME = '2026-12-05T08:41:13.252476Z';
const ring = [[LON - 1, LAT - 1], [LON + 1, LAT - 1], [LON + 1, LAT + 1], [LON - 1, LAT + 1], [LON - 1, LAT - 1]];
const SCENE = {
  id: 'S2B_TEST', satellite: 'Sentinel-2B', datetime: DATETIME, resolutionM: 10, mode: 'MSI',
  geometryGeojson: JSON.stringify({ type: 'Polygon', coordinates: [ring] }), previewUrl: '', assetUrl: '',
};

export default async function ({ page, base, shot, log }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route('**/api/imagery/v1/search-imagery*', (route) => route.fulfill({ json: { scenes: [SCENE] } }));
  await page.addInitScript(() => {
    const UNMASKED_RENDERER = 0x9246;
    const original = WebGL2RenderingContext.prototype.getParameter;
    WebGL2RenderingContext.prototype.getParameter = function (parameter) {
      return parameter === UNMASKED_RENDERER ? 'verify renderer' : original.call(this, parameter);
    };
  });
  await seedProfile(page, { localStorage: { 'worldmonitor-map-mode': '"flat"' } });
  await page.goto(`${base}/dashboard?lat=${LAT}&lon=${LON}&zoom=6&layers=satellites&timeRange=all`, { waitUntil: 'domcontentloaded' });
  await waitForBoot(page, { data: true });
  const renderer = await waitForMap(page);
  log('renderer', renderer);
  if (renderer !== 'deckgl') throw new Error(`expected deckgl renderer, got ${renderer}`);
  const box = await page.locator('#deckgl-overlay, #mapContainer canvas').first().boundingBox();
  const searched = page.waitForRequest('**/api/imagery/v1/search-imagery*', { timeout: 30_000 });
  // The footprint search runs on moveend; a small drag ends a move.
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 5, box.y + box.height / 2 + 5, { steps: 3 });
  await page.mouse.up();
  await searched;
  await page.waitForTimeout(1500);
  const tooltip = page.locator('.deckgl-tooltip', { hasText: 'Sentinel-2B' });
  for (const [dx, dy] of [[0, 0], [20, 20], [-20, -20], [40, 0], [0, 40]]) {
    await page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2 + dy);
    await page.waitForTimeout(400);
    if (await tooltip.isVisible().catch(() => false)) break;
  }
  await tooltip.waitFor({ state: 'visible', timeout: 10_000 });
  const text = (await tooltip.innerText()).replace(/\s+/g, ' ').trim();
  log('tooltip', text);
  await shot('imagery-footprint-tooltip');
  if (text.includes(DATETIME) || /T\d\d:\d\d:\d\d/.test(text)) throw new Error(`tooltip shows raw ISO timestamp: ${text}`);
  if (!/Dec 5, 2026, 08:41 AM UTC/.test(text)) throw new Error(`tooltip lacks formatted UTC time: ${text}`);
}
