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
    await calendar.fetchData();
  });
  return page.locator('.panel[data-panel="economic-calendar"]');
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
  panel = await openCalendar(page);
  await expect(panel.getByRole('row').filter({ hasText: 'GDP' }).locator('.ec-value')).toHaveText('4.6 %');

  row.actual = '';
  panel = await openCalendar(page);
  await expect(panel.getByRole('row').filter({ hasText: 'GDP' })).toHaveCount(0);
});
