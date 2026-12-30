import { expect, test, type Page } from '@playwright/test';
import { buildEconomicCalendarResponse } from '../server/worldmonitor/economic/v1/get-economic-calendar';
import { evidenceScreenshot } from './evidence-screenshot';

test.use({ timezoneId: 'Australia/Sydney' });

async function openCalendar(page: Page) {
  await page.goto('/tests/runtime-harness.html');
  await page.evaluate(async () => {
    await import('/src/styles/main.css');
    const { initI18n } = await import('/src/services/i18n.ts');
    await initI18n();
    const { EconomicCalendarPanel } = await import('/src/components/EconomicCalendarPanel.ts');
    const calendar = new EconomicCalendarPanel();
    document.getElementById('runtime-harness')?.remove();
    document.body.append(calendar.getElement());
    (window as unknown as { __calendar: typeof calendar }).__calendar = calendar;
    await calendar.fetchData();
  });
  return page.locator('.panel[data-panel="economic-calendar"]');
}

// Refetch in the panel that is already open, as the dashboard's refresh does,
// and wait for the rendered table: the loading state has no rows either.
async function refreshCalendar(page: Page) {
  await page.evaluate(() => (window as unknown as { __calendar: { fetchData(): Promise<boolean> } }).__calendar.fetchData());
  await expect(page.locator('.panel[data-panel="economic-calendar"] button[data-region="all"]')).toBeVisible();
}

test('keeps the GDP release on its local day and shows a delayed actual after midnight', async ({ page }, testInfo) => {
  const date = '2026-12-23';
  const releaseAt = Date.parse(`${date}T13:30:00Z`);
  const row = { event: 'GDP', country: 'US', date, releaseAt, actual: '', estimate: '', previous: '', unit: '%', impact: 'high' };
  await page.route('**/api/**', (route) => route.fulfill({ json: {} }));
  await page.route('**/api/economic/v1/get-economic-calendar?*', (route) => {
    const url = new URL(route.request().url());
    const events = [row, { ...row, event: 'Date-only event', country: 'EA', releaseAt: 0, date: '2026-12-24', actual: '' }];
    return route.fulfill({ json: buildEconomicCalendarResponse({
      events, fromDate: '2026-12-23', toDate: '2027-01-24', total: events.length, unavailable: false, asOf: '',
    }, { fromDate: url.searchParams.get('fromDate') ?? '', toDate: url.searchParams.get('toDate') ?? '' }) });
  });

  await page.clock.setFixedTime(new Date(releaseAt - 60_000));
  let panel = await openCalendar(page);
  await expect(panel.getByRole('row').filter({ hasText: 'GDP' }).locator('.ec-value')).toHaveText('today');
  await expect(panel.locator('.ec-date-row')).toHaveText('Thu, Dec 24');
  await evidenceScreenshot(panel, { path: testInfo.outputPath('gdp-scheduled-sydney.png') });

  row.actual = '4.6';
  await page.clock.setFixedTime(new Date('2026-12-24T13:00:00Z'));
  panel = await openCalendar(page);
  await expect(panel.getByRole('row').filter({ hasText: 'GDP' }).locator('.ec-value')).toHaveText('4.6 %');
  await expect(panel.locator('.ec-date-row')).toHaveText('Thu, Dec 24');
  await expect(panel.getByText('Date-only event')).toHaveCount(0);
  await evidenceScreenshot(panel, { path: testInfo.outputPath('gdp-confirmed-sydney.png') });

  await page.clock.setFixedTime(new Date('2026-12-24T13:50:00Z'));
  await refreshCalendar(page);
  await expect(panel.getByRole('row').filter({ hasText: 'GDP' }).locator('.ec-value')).toHaveText('4.6 %');

  row.actual = '';
  await refreshCalendar(page);
  await expect(panel.getByRole('row').filter({ hasText: 'GDP' })).toHaveCount(0);
});

test('re-dates timed releases to the local day and drops one that falls past the local window', async ({ page }, testInfo) => {
  const at = (iso: string) => Date.parse(iso);
  const timed = (event: string, date: string, releaseAt: number, actual = '') => (
    { event, country: 'US', date, releaseAt, actual, estimate: '', previous: '', unit: '%', impact: 'high' }
  );
  const events = [
    // 8:30 a.m. ET on Dec 23 is 00:30 on Dec 24 in Sydney.
    timed('CPI', '2026-12-23', at('2026-12-23T13:30:00Z')),
    // Its local day is Jan 23, the last day of the 30-day window.
    timed('Retail Sales', '2027-01-22', at('2027-01-22T13:30:00Z')),
    // Its local day is Jan 24, one day past the window the extra query day fetched.
    timed('Nonfarm Payrolls', '2027-01-23', at('2027-01-23T13:30:00Z')),
  ];
  await page.route('**/api/**', (route) => route.fulfill({ json: {} }));
  await page.route('**/api/economic/v1/get-economic-calendar?*', (route) => {
    const url = new URL(route.request().url());
    return route.fulfill({ json: buildEconomicCalendarResponse({
      events, fromDate: '2026-12-22', toDate: '2027-01-24', total: events.length, unavailable: false, asOf: '',
    }, { fromDate: url.searchParams.get('fromDate') ?? '', toDate: url.searchParams.get('toDate') ?? '' }) });
  });

  // 00:00 on Dec 24 in Sydney.
  await page.clock.setFixedTime(new Date('2026-12-23T13:00:00Z'));
  const panel = await openCalendar(page);
  await expect(panel.locator('.ec-date-row')).toHaveText(['Thu, Dec 24', 'Sat, Jan 23']);
  await expect(panel.getByRole('row').filter({ hasText: 'CPI' }).locator('.ec-value')).toHaveText('today');
  await expect(panel.getByRole('row').filter({ hasText: 'Retail Sales' })).toHaveCount(1);
  await expect(panel.getByRole('row').filter({ hasText: 'Nonfarm Payrolls' })).toHaveCount(0);
  await evidenceScreenshot(panel, { path: testInfo.outputPath('local-day-window-sydney.png') });
});

test('keeps a pending GDP release from the previous local day for 24 hours', async ({ page }) => {
  const releaseAt = Date.parse('2026-12-23T13:30:00Z');
  const events = [{ event: 'GDP', country: 'US', date: '2026-12-23', releaseAt, actual: '', estimate: '', previous: '', unit: '%', impact: 'high' }];
  await page.route('**/api/**', (route) => route.fulfill({ json: {} }));
  await page.route('**/api/economic/v1/get-economic-calendar?*', (route) => {
    const url = new URL(route.request().url());
    return route.fulfill({ json: buildEconomicCalendarResponse({
      events, fromDate: '2026-12-22', toDate: '2027-01-24', total: events.length, unavailable: false, asOf: '',
    }, { fromDate: url.searchParams.get('fromDate') ?? '', toDate: url.searchParams.get('toDate') ?? '' }) });
  });

  // 00:00 on Dec 25 in Sydney, 23.5 hours after the release.
  await page.clock.setFixedTime(new Date('2026-12-24T13:00:00Z'));
  const panel = await openCalendar(page);
  await expect(panel.locator('.ec-date-row')).toHaveText('Thu, Dec 24');
  await expect(panel.getByRole('row').filter({ hasText: 'GDP' }).locator('.ec-value')).toHaveText('1d ago');
});
