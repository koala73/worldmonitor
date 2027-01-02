import { seedProfile, waitForBoot } from './_profile.mjs';

/**
 * Feature: flight lookups in the command palette (features/global-search.md).
 * Cmd+J opens the Flights tab; a route lists fares in the palette; a flight
 * number shows the upgrade prompt to a free visitor and sends no request, and
 * the status card once the page reports Pro; the phone sheet reaches the tab.
 * Every aviation answer is a page.route fixture, and Pro is a wrapped
 * hasPremiumAccess, so this proves the palette, not the API or the entitlement.
 */

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';
const json = (route, body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

export default async function ({ page, base, shot, log }) {
  const calls = [];
  const headlineRequests = [];
  page.on('request', (req) => { if (req.url().includes('/api/news/v1/search-headlines')) headlineRequests.push(new URL(req.url()).search); });
  // Clearly fake fixtures: carrier "TEST", flight "TEST 0001".
  await page.route('**/api/aviation/v1/search-google-flights**', (route) => {
    calls.push('search-google-flights');
    const leg = (n, dep, arr, mins) => ({ airlineCode: 'TEST', flightNumber: `000${n}`, departureAirport: 'LHR', arrivalAirport: 'DXB', departureDatetime: `2027-01-03T${dep}:00`, arrivalDatetime: `2027-01-03T${arr}:00`, durationMinutes: mins });
    return json(route, { flights: [
      { legs: [leg(1, '09:10', '20:05', 415)], price: 412, durationMinutes: 415, stops: 0 },
      { legs: [leg(2, '13:40', '00:35', 415)], price: 455, durationMinutes: 415, stops: 0 },
      { legs: [leg(3, '06:25', '21:50', 625)], price: 338, durationMinutes: 625, stops: 1 },
      { legs: [leg(4, '21:15', '08:20', 425)], price: 498, durationMinutes: 425, stops: 0 },
    ], degraded: false, error: '' });
  });
  await page.route('**/api/aviation/v1/get-flight-status**', (route) => {
    calls.push('get-flight-status');
    const now = Date.UTC(2027, 0, 2, 14, 35);
    return json(route, { source: 'aviationstack', flights: [{
      flightNumber: 'EY63', date: '2027-01-02',
      operatingCarrier: { iataCode: 'EY', name: 'Test fixture carrier' },
      origin: { iata: 'AUH', name: 'Fixture origin', timezone: 'UTC' },
      destination: { iata: 'LHR', name: 'Fixture destination', timezone: 'UTC' },
      codeshareFlightNumbers: [], scheduledDeparture: now, scheduledArrival: now + 7.5 * 3600e3,
      estimatedDeparture: now + 25 * 60e3, estimatedArrival: now + 7.75 * 3600e3,
      status: 'FLIGHT_INSTANCE_STATUS_AIRBORNE', delayMinutes: 25, cancelled: false, diverted: false,
      gate: 'T12', terminal: 'A', aircraftType: 'Fixture aircraft type', source: 'fixture',
    }] });
  });
  // Pro state: wrap the Vite-served gating module so hasPremiumAccess reads a page flag.
  await page.route('**/src/services/panel-gating.ts*', async (route) => {
    const res = await route.fetch();
    let body = await res.text();
    if (!/export function hasPremiumAccess\(/.test(body)) throw new Error('hasPremiumAccess not found in served module');
    body = body.replace('export function hasPremiumAccess(', 'export function hasPremiumAccess(...a) { return globalThis.__wmFakePro === true ? true : __realHasPremiumAccess(...a); }\nfunction __realHasPremiumAccess(');
    await route.fulfill({ response: res, body });
  });

  const boot = async () => {
    await page.goto(`${base}/dashboard`, { waitUntil: 'domcontentloaded' });
    await waitForBoot(page);
    await page.locator('#panelsGrid .panel').first().waitFor({ state: 'visible', timeout: 60_000 });
  };
  const snap = async (name) => { await page.waitForTimeout(350); await shot(name); };
  const input = page.locator('.search-overlay .search-input');
  const firstRow = page.locator('.search-overlay .search-results .search-result-item[data-index="0"]');
  const type = async (q) => { await input.fill(''); await input.pressSequentially(q, { delay: 20 }); };

  await seedProfile(page);
  await boot();

  // 1. Cmd+J with focus in a text input opens the palette on Flights.
  await page.keyboard.press(`${MOD}+j`);
  await input.waitFor({ state: 'visible', timeout: 15_000 });
  const scope = await page.locator('.search-scope[data-search-scope][aria-selected="true"], .search-scope[data-search-scope].active').first().getAttribute('data-search-scope');
  log('scope after Cmd+J:', scope);
  if (scope !== 'flights') throw new Error(`Cmd+J opened scope ${scope}`);
  await snap('flights-tab-empty-examples');
  await type('London to Dubai');
  await page.locator('.search-result-flight-lookup').first().waitFor({ state: 'visible', timeout: 15_000 });
  const top = (await firstRow.textContent())?.replace(/\s+/g, ' ').trim();
  log('top row:', top);
  if (!top?.includes('Search flights') || !top.includes('LHR → DXB')) throw new Error(`unexpected top row: ${top}`);
  await page.waitForTimeout(1200); // past the headline-history debounce
  log('headline-history requests for a Flights-tab query:', headlineRequests.length);
  if (headlineRequests.length) throw new Error(`Flights tab asked for headlines: ${headlineRequests.join(', ')}`);
  await snap('flights-tab-route-query');

  // 2. Fares in the palette.
  await page.keyboard.press('Enter');
  await page.locator('.search-flight-answer .flight-answer-fare').first().waitFor({ state: 'visible', timeout: 15_000 });
  log('fare rows:', await page.locator('.search-flight-answer .flight-answer-fare').count());
  if (await page.locator('.search-overlay .search-footer').isVisible()) throw new Error('list key hints shown over an answer');
  log('back button:', (await page.locator('[data-flight-answer-back]').textContent())?.trim());
  await snap('fares-in-palette');
  await page.keyboard.press('Escape');
  await page.locator('.search-result-flight-lookup').first().waitFor({ state: 'visible', timeout: 5_000 });
  if (!(await input.isVisible())) throw new Error('Esc from the answer closed the palette');
  log('Esc returned to the list; palette still open');

  // 4. Non-Pro: flight number shows the upgrade prompt and sends nothing.
  await type('EY63');
  await page.locator('.search-result-flight-lookup').first().waitFor({ state: 'visible', timeout: 15_000 });
  await page.keyboard.press('Enter');
  await page.locator('.search-flight-answer [data-flight-answer-gate]').waitFor({ state: 'visible', timeout: 15_000 });
  await page.waitForTimeout(500);
  if (calls.includes('get-flight-status')) throw new Error('free user fired get-flight-status');
  log('free user: upgrade prompt shown, get-flight-status calls =', calls.filter((c) => c === 'get-flight-status').length);
  await snap('non-pro-upgrade');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.locator('.search-overlay').waitFor({ state: 'hidden', timeout: 15_000 });
  log('second Esc closed the palette');

  // 5. All tab: flight number first.
  await page.keyboard.press(`${MOD}+k`);
  await input.waitFor({ state: 'visible', timeout: 15_000 });
  await type('EY63');
  await page.locator('.search-result-flight-lookup').first().waitFor({ state: 'visible', timeout: 15_000 });
  const allTop = (await firstRow.textContent())?.replace(/\s+/g, ' ').trim();
  log('All tab top row:', allTop);
  if (!allTop?.includes('Flight status') || !allTop.includes('EY63')) throw new Error(`unexpected All top row: ${allTop}`);
  await snap('all-tab-flight-number');

  // 3. Pro (stubbed): status card.
  await page.evaluate(() => { globalThis.__wmFakePro = true; });
  await page.keyboard.press('Enter');
  await page.locator('.search-flight-answer .flight-answer-section').waitFor({ state: 'visible', timeout: 15_000 });
  log('status card:', (await page.locator('.search-flight-answer-body').textContent())?.replace(/\s+/g, ' ').trim());
  await snap('flight-status-card-stubbed-pro');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  // 6. Mobile viewport.
  await page.evaluate(() => { globalThis.__wmFakePro = false; });
  await page.setViewportSize({ width: 390, height: 844 });
  await boot();
  // A phone has no Cmd+J: tap Search in the bottom bar, then the Flights tab.
  await page.locator('.mobile-bottom-nav, nav').getByText('Search', { exact: true }).last().click();
  await input.waitFor({ state: 'visible', timeout: 15_000 });
  const flightsTab = page.locator('.search-scope[data-search-scope="flights"]');
  await flightsTab.scrollIntoViewIfNeeded();
  await flightsTab.click();
  const box = await flightsTab.boundingBox();
  log('flights tab box after tap:', JSON.stringify(box));
  if (!box || box.x < 0 || box.x + box.width > 390) throw new Error('Flights tab is not fully in view');
  await snap('mobile-flights-tab-empty');
  await type('London to Dubai');
  await page.locator('.search-result-flight-lookup').first().waitFor({ state: 'visible', timeout: 15_000 });
  await snap('mobile-flights-tab');
  await page.locator('.search-result-flight-lookup').first().click();
  await page.locator('.search-flight-answer .flight-answer-fare').first().waitFor({ state: 'visible', timeout: 15_000 });
  await snap('mobile-fares');
  log('aviation calls:', JSON.stringify(calls));
}
