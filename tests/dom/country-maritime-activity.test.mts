import { beforeAll, describe, expect, it } from 'vitest';
import { CountryDeepDivePanel } from '@/components/CountryDeepDivePanel';
import type { CountryPortActivityData } from '@/components/CountryBriefPanel';
import { initTestI18n } from './helpers/i18n.mts';

beforeAll(async () => {
  await initTestI18n();
});

function createMaritimeFixture() {
  const panel = Object.create(CountryDeepDivePanel.prototype) as CountryDeepDivePanel;
  const body = document.createElement('div');
  Reflect.set(panel, 'maritimeBody', body);
  return { panel, body };
}

function samplePortActivity(overrides: Partial<CountryPortActivityData> = {}): CountryPortActivityData {
  return {
    available: true,
    ports: [
      {
        portId: 'port1188',
        portName: 'Shanghai',
        lat: 31.23,
        lon: 121.47,
        tankerCalls30d: 423,
        trendDeltaPct: -13.2,
        importTankerTonnes: 4_250_000,
        exportTankerTonnes: 812_000,
        importTankerDwt: 4_250_000,
        exportTankerDwt: 812_000,
        anomalySignal: true,
      },
    ],
    fetchedAt: '2026-12-05T01:29:00.000Z',
    dataAsOf: '2026-11-27',
    stale: false,
    ...overrides,
  };
}

describe('CountryDeepDivePanel Maritime Activity (#11895)', () => {
  it('labels cargo columns as cargo weight (tonnes), omits the dead anomaly badge, and shows the data window end date', () => {
    const { panel, body } = createMaritimeFixture();
    panel.updateMaritimeActivity(samplePortActivity());

    const headers = [...body.querySelectorAll('thead th')].map((th) => th.textContent);
    expect(headers).toEqual([
      'Port',
      'Tanker Calls (30d)',
      'Trend',
      'Import cargo (tonnes)',
      'Export cargo (tonnes)',
    ]);

    const portCell = body.querySelector('.cdp-maritime-port');
    expect(portCell?.textContent).toBe('Shanghai');
    expect(body.querySelector('.cdp-maritime-anomaly')).toBeNull();
    expect(body.textContent).not.toContain('\u26A0');

    const cells = [...body.querySelectorAll('tbody tr td')].map((td) => td.textContent);
    expect(cells).toEqual(['Shanghai', '423', '-13.2%', '4.3M', '812K']);

    const footer = body.querySelector('.cdp-section-source')?.textContent;
    expect(footer).toBe('Source: IMF PortWatch · 30 days to 27 Nov 2026 · fetched 5 Dec 2026');
  });

  it('never labels fetchedAt as "as of" when dataAsOf is absent', () => {
    const { panel, body } = createMaritimeFixture();
    panel.updateMaritimeActivity(samplePortActivity({ dataAsOf: '' }));

    const footer = body.querySelector('.cdp-section-source')?.textContent;
    expect(footer).toBe('Source: IMF PortWatch · fetched 5 Dec 2026');
    expect(footer).not.toContain('as of');
  });

  it('falls back to legacy importTankerDwt/exportTankerDwt when tonnes fields are absent', () => {
    const { panel, body } = createMaritimeFixture();
    const base = samplePortActivity();
    const { importTankerTonnes: _i, exportTankerTonnes: _e, ...legacyPort } = base.ports[0]!;
    panel.updateMaritimeActivity({ ...base, ports: [legacyPort] });

    const cells = [...body.querySelectorAll('tbody tr td')].map((td) => td.textContent);
    expect(cells).toEqual(['Shanghai', '423', '-13.2%', '4.3M', '812K']);
  });
});
