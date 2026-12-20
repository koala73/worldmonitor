/**
 * Issue #11273: the Internet Disruptions panel must state each event's
 * lifecycle from its end time, show outage dates, and count only DDoS rows it
 * renders.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { initTestI18n } from './helpers/i18n.mts';
import { InternetDisruptionsPanel } from '@/components/InternetDisruptionsPanel';
import type { InternetOutage } from '@/types';
import type { ResolvedScope } from '@/services/tab-focus';
import { resolveScope } from '../../shared/tab-scope-resolve';
import type {
  CountryConnectivity,
  ListInternetDdosAttacksResponse,
  TrafficAnomaly,
} from '@/generated/client/worldmonitor/infrastructure/v1/service_client';

beforeAll(async () => {
  await initTestI18n();
});

let panel: InternetDisruptionsPanel;

beforeEach(() => {
  panel = new InternetDisruptionsPanel();
  document.body.appendChild(panel.getElement());
});

afterEach(() => {
  panel.destroy();
  document.body.innerHTML = '';
});

const el = () => panel.getElement();
const tab = (name: string) => el().querySelector<HTMLButtonElement>(`.id-tab-btn[data-tab="${name}"]`)!;
const rowFor = (title: string) =>
  [...el().querySelectorAll('.id-row')].find((n) => n.querySelector('.id-row-title')?.textContent === title);
const badges = (row: Element | undefined) => [...(row?.querySelectorAll('.id-badge') ?? [])].map((b) => b.textContent);
const meta = (row: Element | undefined) => [...(row?.querySelectorAll('.id-row-meta') ?? [])].map((m) => m.textContent);
const fmt = (ms: number) =>
  new Date(ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function anomaly(uuid: string, locationName: string, status: string, startDate: number, endDate: number): TrafficAnomaly {
  return {
    uuid, type: 'ANOMALY_ASN', status, startDate, endDate,
    asn: '27653', asnName: 'DIGICEL HAITI', locationCode: '', locationName, latitude: 0, longitude: 0,
  };
}

describe('InternetDisruptionsPanel anomalies', () => {
  it('labels an open verified anomaly ongoing and an ended one with its end time, open rows first', () => {
    const start = Date.parse('2026-11-24T20:00:00Z');
    const end = Date.parse('2026-11-25T01:00:00Z');
    panel.setAnomalies([
      anomaly('ended', 'Guyana', 'VERIFIED', start + 3_600_000, end),
      anomaly('open', 'Haiti', 'VERIFIED', start, 0),
    ]);
    tab('anomalies').click();

    const titles = [...el().querySelectorAll('.id-row .id-row-title')].map((n) => n.textContent);
    expect(titles).toEqual(['Haiti', 'Guyana']);
    expect(badges(rowFor('Haiti'))).toEqual(['⚡ ONGOING']);
    expect(meta(rowFor('Haiti'))).toContain(fmt(start));
    expect(badges(rowFor('Guyana'))).toEqual(['ENDED']);
    expect(meta(rowFor('Guyana'))).toContain(`${fmt(start + 3_600_000)} – ${fmt(end)}`);
    expect(el().textContent).not.toContain('HISTORICAL');
  });
});

describe('InternetDisruptionsPanel outages', () => {
  const detected = Date.parse('2026-11-24T20:00:00Z');
  const ended = Date.parse('2026-11-24T23:30:00Z');
  const outage = (id: string, country: string, endDate?: Date): InternetOutage => ({
    id, title: `Internet disruption in ${country}`, link: 'https://radar.example/outage', description: '',
    pubDate: new Date(detected), country, lat: 0, lon: 0, severity: 'total', categories: ['Cloudflare Radar'],
    cause: 'POWER_OUTAGE', endDate,
  });

  it('shows the detected and end dates with a resolved badge on an ended outage', () => {
    panel.setOutages([outage('gy', 'Guyana', new Date(ended)), outage('ht', 'Haiti')]);

    expect(badges(rowFor('Guyana'))).toEqual(['NATIONWIDE', 'RESOLVED']);
    expect(meta(rowFor('Guyana'))).toContain(`${fmt(detected)} – ${fmt(ended)}`);
    expect(badges(rowFor('Haiti'))).toEqual(['NATIONWIDE', '⚡ LIVE']);
    expect(meta(rowFor('Haiti'))).toContain(fmt(detected));
  });
});

describe('InternetDisruptionsPanel DDoS', () => {
  it('counts exactly the protocol and vector rows it renders', () => {
    const entries = (prefix: string, n: number) =>
      Array.from({ length: n }, (_, i) => ({ label: `${prefix} ${i + 1}`, percentage: 10 - i * 0.5 }));
    const ddos: ListInternetDdosAttacksResponse = {
      protocol: entries('Protocol', 4),
      vector: entries('Vector', 10),
      dateRangeStart: '2026-11-18T00:00:00Z',
      dateRangeEnd: '2026-11-25T00:00:00Z',
      topTargetLocations: [],
      topLayer7TargetLocations: [],
    };
    panel.setDdos(ddos);
    tab('ddos').click();

    const rendered = el().querySelectorAll('.id-ddos .id-bar-row').length;
    expect(tab('ddos').querySelector('.id-tab-count')?.textContent).toBe(String(rendered));
    expect(rendered).toBe(14);
  });

  it('renders L3/L4 and L7 target countries in separate distinguishable sections', () => {
    const ddos: ListInternetDdosAttacksResponse = {
      protocol: [{ label: 'TCP', percentage: 70 }],
      vector: [{ label: 'SYN', percentage: 100 }],
      dateRangeStart: '2026-12-04T00:00:00Z',
      dateRangeEnd: '2026-12-11T00:00:00Z',
      topTargetLocations: [
        { countryCode: 'US', countryName: 'United States', percentage: 41.2, latitude: 37.09, longitude: -95.71 },
      ],
      topLayer7TargetLocations: [
        { countryCode: 'AU', countryName: 'Australia', percentage: 1.17, latitude: -25.27, longitude: 133.78 },
      ],
    };
    panel.setDdos(ddos);
    tab('ddos').click();

    const l3Section = el().querySelector('.id-section[data-ddos-layer="l3"]');
    const l7Section = el().querySelector('.id-section[data-ddos-layer="l7"]');
    expect(l3Section?.querySelector('.id-section-title')?.textContent).toContain('(L3/L4)');
    expect(l3Section?.textContent).toContain('United States');
    expect(l3Section?.textContent).toContain('41.2%');
    expect(l7Section?.querySelector('.id-section-title')?.textContent).toContain('(L7)');
    expect(l7Section?.textContent).toContain('Australia');
    expect(l7Section?.textContent).toContain('1.2%');
  });

  it('shows L7 targets instead of the empty state when the protocol and vector summaries are empty', () => {
    panel.setDdos({
      protocol: [],
      vector: [],
      dateRangeStart: '2026-12-04T00:00:00Z',
      dateRangeEnd: '2026-12-11T00:00:00Z',
      topTargetLocations: [],
      topLayer7TargetLocations: [
        { countryCode: 'AU', countryName: 'Australia', percentage: 1.17, latitude: -25.27, longitude: 133.78 },
      ],
    });
    tab('ddos').click();

    expect(el().querySelector('.id-ddos .id-empty')).toBeNull();
    expect(el().querySelector('.id-section[data-ddos-layer="l7"]')?.textContent).toContain('Australia');
  });
});

describe('InternetDisruptionsPanel Radar vs IODA (#12367)', () => {
  const live = (country: string, severity: InternetOutage['severity']): InternetOutage => ({
    id: `${country}-${severity}`, title: `Internet disruption in ${country}`, link: '', description: '',
    pubDate: new Date(Date.parse('2026-12-10T08:00:00Z')), country, lat: 0, lon: 0, severity, categories: [],
  });
  const signal = (band: string, ratio: number) => ({ band, ratio, latestAt: Date.now(), reason: '' });
  const country = (countryCode: string, countryName: string, band: string, probing: number, bgp: number): CountryConnectivity => ({
    countryCode, countryName, band,
    activeProbing: signal(probing < 0.95 ? band : 'normal', probing),
    bgp: signal(bgp < 0.95 ? band : 'normal', bgp),
  });
  const sourceRows = () => [...el().querySelectorAll('.id-source-row')];
  const sourceRow = (code: string) => el().querySelector(`.id-source-row[data-country="${code}"]`);
  const sourceBadges = (code: string) => [...(sourceRow(code)?.querySelectorAll('.id-badge') ?? [])].map((b) => b.textContent);

  it('shows agreement, disagreement, IODA-only and unmeasured rows, disagreement first', () => {
    panel.setOutages([live('Iran', 'total'), live('Syria', 'total'), live('Cuba', 'total')]);
    panel.setConnectivity({
      fetchedAt: Date.parse('2026-12-11T08:00:00Z'),
      countries: [
        country('IR', 'Iran', 'blackout', 0.04, 0.31),
        country('SY', 'Syria', 'normal', 1, 0.99),
        country('UG', 'Uganda', 'outage', 0.99, 0.7776),
        country('YE', 'Yemen', 'normal', 1, 1),
      ],
    });

    expect(sourceRows().map((r) => r.getAttribute('data-country'))).toEqual(['SY', 'IR', 'UG', 'CU']);
    expect(sourceBadges('SY')).toEqual(['Radar: nationwide', 'IODA: normal']);
    expect(sourceRow('SY')?.textContent).toContain('Sources disagree');
    expect(sourceBadges('IR')).toEqual(['Radar: nationwide', 'IODA: blackout']);
    expect(sourceRow('IR')?.textContent).toContain('Reachability 4% of the 28-day median');
    expect(sourceBadges('UG')).toEqual(['Not in Radar', 'IODA: outage']);
    expect(sourceRow('UG')?.textContent).toContain('77%');
    expect(sourceBadges('CU')).toEqual(['Radar: nationwide', 'IODA: not measured']);
    expect(sourceRow('CU')?.querySelector('.id-row-meta')).toBeNull();
    expect(sourceRow('YE')).toBeNull();
    // The Radar rows themselves are unchanged.
    expect(badges(rowFor('Iran'))).toEqual(['NATIONWIDE', '⚡ LIVE']);
    expect(el().textContent).toContain('A shutdown that lasts for weeks becomes the baseline');
  });

  it('keeps IODA rows hidden by focus revealable when Radar has no outages', () => {
    const scope = { countries: ['IR'], neighbours: false };
    panel.applyScope({ scope, ...resolveScope(scope) } as ResolvedScope);
    panel.setOutages([]);
    panel.setConnectivity({ fetchedAt: Date.now(), countries: [country('YE', 'Yemen', 'outage', 1, 0.7)] });
    expect(sourceRow('YE')).toBeNull();
    const showAll = el().querySelector<HTMLButtonElement>('[data-scope-strip] button[data-scope-action="show-all"]');
    expect(showAll, 'a hidden IODA-only row needs a Show all control').not.toBeNull();
    showAll!.click();
    expect(sourceRow('YE')).not.toBeNull();
  });

  it('hides the comparison, not "all reachable", once every IODA reading has expired', () => {
    const expired = (code: string, name: string): CountryConnectivity => ({
      countryCode: code, countryName: name, band: 'blackout',
      activeProbing: { band: 'blackout', ratio: 0.04, latestAt: Date.now() - 7 * 3_600_000, reason: '' },
      bgp: { band: 'blackout', ratio: 0.1, latestAt: Date.now() - 7 * 3_600_000, reason: '' },
    });
    panel.setOutages([]);
    panel.setConnectivity({ fetchedAt: Date.now() - 7 * 3_600_000, countries: [expired('IR', 'Iran'), expired('YE', 'Yemen')] });
    expect(el().querySelector('.id-source-comparison')).toBeNull();
    expect(el().textContent).not.toContain('as reachable');
  });

  it('never shows 95% beside a degraded band', () => {
    panel.setOutages([]);
    panel.setConnectivity({ fetchedAt: 1, countries: [country('TD', 'Chad', 'degraded', 1, 0.9496)] });
    expect(sourceRow('TD')?.textContent).toContain('94%');
  });

  it('says every measured country is reachable when neither source flags anything', () => {
    panel.setOutages([]);
    panel.setConnectivity({
      fetchedAt: 1,
      countries: [country('IR', 'Iran', 'normal', 1, 1), country('SY', 'Syria', 'unknown', 0, 0)],
    });
    expect(el().querySelector('.id-empty')?.textContent).toBe('No active outages detected');
    expect(el().querySelector('.id-source-empty')?.textContent).toBe('IODA reads all 1 measured countries as reachable');
  });

  it('hides the comparison until IODA data has been published', () => {
    panel.setOutages([live('Iran', 'total')]);
    panel.setConnectivity({ fetchedAt: 0, countries: [] });
    expect(el().querySelector('.id-source-comparison')).toBeNull();
    expect(rowFor('Iran')).toBeDefined();
  });
});
