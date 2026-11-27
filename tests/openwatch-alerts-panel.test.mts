import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  adaptCrypto,
  adaptEarthquakes,
  adaptEcbFxRates,
  adaptNewsItems,
  adaptServiceStatuses,
  buildOpenWatchSignalInput,
  deriveEcbChangePercent,
} from '../src/services/openwatch-signal-adapter.ts';

const source = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');

describe('OpenWatch feed adapters', () => {
  it('maps earthquake, crypto, status and news source fields', () => {
    const occurredAt = 1_800_000_000_000;
    const pubDate = new Date(occurredAt);
    assert.deepEqual(adaptEarthquakes([
      { id: 'q1', magnitude: 6.2, place: 'Near coast', occurredAt, sourceUrl: 'https://example.test/q1' },
      { id: '', magnitude: 7 }, null,
    ]), [{
      id: 'q1', magnitude: 6.2, place: 'Near coast', time: occurredAt,
      url: 'https://example.test/q1',
    }]);
    assert.deepEqual(adaptCrypto([
      { symbol: 'BTC', change: -7.5 }, { symbol: 'ETH', change: Number.NaN },
    ]), [{ symbol: 'BTC', changePercent24h: -7.5 }]);
    assert.deepEqual(adaptServiceStatuses([
      { id: 'cloud', name: 'Cloud', status: 'degraded' }, { status: 'outage' },
    ]), [{ id: 'cloud', name: 'Cloud', status: 'degraded' }]);
    assert.deepEqual(adaptNewsItems([
      { title: 'Policy update', link: 'https://example.test/news', pubDate, source: 'Wire' },
      { title: 'Missing URL' },
    ]), [{
      title: 'Policy update', url: 'https://example.test/news', time: occurredAt, source: 'Wire',
    }]);
  });

  it('derives ECB change percent against the prior rate and skips invalid prior rates', () => {
    assert.equal(deriveEcbChangePercent(1.1, 0.1), 10);
    assert.equal(deriveEcbChangePercent(0.1, 0.2), null);
    assert.equal(deriveEcbChangePercent(Number.NaN, 0.1), null);
    assert.deepEqual(adaptEcbFxRates([
      { pair: 'USD/EUR', rate: 1.1, change1d: 0.1, date: '2026-11-27' },
      { pair: 'BAD/EUR', rate: 0.1, change1d: 0.2 },
      { pair: '', rate: 2, change1d: 0.1 },
    ]), [{ pair: 'USD/EUR', changePercent: 10, rate: 1.1, date: '2026-11-27', source: 'ECB' }]);
  });

  it('maps optional detail fields without filling missing ones', () => {
    assert.deepEqual(adaptEarthquakes([{
      id: 'q1',
      magnitude: 6.2,
      depthKm: 12.5,
      location: { latitude: 35.5, longitude: 139.25 },
      concernLevel: 'elevated',
      concernScore: 72,
    }]), [{
      id: 'q1',
      magnitude: 6.2,
      depthKm: 12.5,
      latitude: 35.5,
      longitude: 139.25,
      concernLevel: 'elevated',
      concernScore: 72,
    }]);
    assert.deepEqual(
      adaptCrypto([{ symbol: 'BTC', change: 7, name: 'Bitcoin', price: 91_234.5 }]),
      [{ symbol: 'BTC', changePercent24h: 7, name: 'Bitcoin', price: 91_234.5 }],
    );
    assert.deepEqual(adaptEcbFxRates([
      { pair: 'USD/EUR', rate: 1.1, change1d: 0.1, date: '2026-11-27' },
    ]), [{ pair: 'USD/EUR', changePercent: 10, rate: 1.1, date: '2026-11-27', source: 'ECB' }]);
    assert.deepEqual(adaptServiceStatuses([
      { id: 'api', status: 'outage', category: 'cloud', description: 'Control plane down' },
    ]), [{ id: 'api', status: 'outage', category: 'cloud', description: 'Control plane down' }]);
    assert.deepEqual(adaptNewsItems([{
      title: 'Port outage',
      link: 'https://example.test/port',
      locationName: 'Kaohsiung',
      threat: { level: 'high' },
      corroborationCount: 3,
      storyMeta: { sourceCount: 9 },
      snippet: 'Terminals were suspended.',
    }]), [{
      title: 'Port outage',
      url: 'https://example.test/port',
      locationName: 'Kaohsiung',
      threatLevel: 'high',
      corroborationCount: 3,
      snippet: 'Terminals were suspended.',
    }]);
  });

  it('skips unusable detail shapes and falls back to storyMeta.sourceCount', () => {
    assert.deepEqual(adaptEarthquakes([{
      id: 'q2',
      magnitude: 6,
      depthKm: Number.NaN,
      location: null,
      concernLevel: '   ',
      concernScore: '72',
    }]), [{ id: 'q2', magnitude: 6 }]);
    assert.deepEqual(adaptNewsItems([{
      title: 'Outage',
      link: '/story',
      locationName: '   ',
      threat: 'high',
      corroborationCount: Number.NaN,
      storyMeta: { sourceCount: 4 },
      snippet: '   ',
    }]), [{ title: 'Outage', url: '/story', corroborationCount: 4 }]);
  });

  it('composes source arrays and ignores malformed rows', () => {
    const input = buildOpenWatchSignalInput({
      earthquakes: [{ id: 'q', magnitude: 5, occurredAt: 'bad-date' }, false],
      crypto: [{ symbol: 'BTC', change: 2 }],
      fx: [{ pair: 'GBP/EUR', rate: 0.9, change1d: -0.01 }],
      services: [{ id: 'api', status: 'outage' }],
      news: [{ title: 'Outage report', link: '/story', pubDate: new Date(1_800_000_000_000) }],
    });
    assert.equal(input.earthquakes?.[0]?.time, undefined);
    assert.equal(input.crypto?.[0]?.changePercent24h, 2);
    assert.ok((input.fx?.[0]?.changePercent ?? 0) < 0);
    assert.equal(input.services?.[0]?.status, 'outage');
    assert.equal(input.news?.[0]?.url, '/story');
  });
});

describe('OpenWatch panel registration', () => {
  it('registers the opt-in full panel, tracking category, global scope and command', () => {
    const panels = source('../src/config/panels.ts');
    const scope = source('../src/config/panel-scope.ts');
    const commands = source('../src/config/commands.ts');
    assert.match(panels, /const FULL_PANELS[\s\S]*?'openwatch-alerts': \{ name: 'OpenWatch Alerts', enabled: false, priority: 2 \}/);
    assert.match(panels, /dataTracking:[\s\S]*?'openwatch-alerts'/);
    assert.match(scope, /'openwatch-alerts': 'global'/);
    assert.match(commands, /id: 'panel:openwatch-alerts', keywords: \[[^\]]{3,}\]/);
  });

  it('uses lazy news injection and wires priming plus five-minute refresh', () => {
    const layout = source('../src/app/panel-layout.ts');
    const app = source('../src/App.ts');
    const intervals = source('../src/config/variants/base.ts');
    assert.match(layout, /lazyPanel\('openwatch-alerts'[\s\S]*?\(\) => this\.ctx\.allNews/);
    assert.match(app, /primeTask\('openwatch-alerts', \(\) => panel\.fetchData\(\)\)/);
    assert.match(app, /'openwatch-alerts',[\s\S]*?REFRESH_INTERVALS\.openwatchAlerts/);
    assert.match(intervals, /openwatchAlerts: 5 \* 60 \* 1000/);
  });

  it('persists rules and events under central keys and keeps rendered data on failure', () => {
    const intervals = source('../src/config/variants/base.ts');
    assert.match(intervals, /openWatchRules: 'worldmonitor-openwatch-rules'/);
    assert.match(intervals, /openWatchEvents: 'worldmonitor-openwatch-events'/);

    const panel = source('../src/components/OpenWatchAlertsPanel.ts');
    assert.match(panel, /Promise\.allSettled\(/);
    assert.match(panel, /mergeOpenWatchSignalEvents\(this\.events, evaluated, MAX_EVENTS\)/);
    assert.match(panel, /const MAX_EVENTS = 300/);
    assert.match(panel, /private _hasData = false/);
    assert.match(panel, /showError\(t\('components\.openwatchAlerts\.loadError'\)/);
    assert.match(panel, /private applyRules\(/);
  });

  it('ships translated panel titles and UI copy for zh and zh-TW', () => {
    const en = JSON.parse(source('../src/locales/en.json'));
    const zh = JSON.parse(source('../src/locales/zh.json'));
    const zhTW = JSON.parse(source('../src/locales/zh-TW.json'));

    assert.equal(en.panels.openwatchAlerts, 'OpenWatch Alerts');
    assert.equal(zh.panels.openwatchAlerts, 'OpenWatch 警报');
    assert.equal(zhTW.panels.openwatchAlerts, 'OpenWatch 警示');
    assert.notEqual(zh.components.openwatchAlerts.empty, en.components.openwatchAlerts.empty);
    assert.notEqual(zhTW.components.openwatchAlerts.empty, en.components.openwatchAlerts.empty);

    assert.equal(en.components.openwatchAlerts.details, 'Details');
    assert.notEqual(zh.components.openwatchAlerts.details, en.components.openwatchAlerts.details);
    assert.notEqual(zhTW.components.openwatchAlerts.details, en.components.openwatchAlerts.details);
    assert.deepEqual(
      Object.keys(zh.components.openwatchAlerts.detailLabels).sort(),
      Object.keys(en.components.openwatchAlerts.detailLabels).sort(),
    );
    assert.deepEqual(
      Object.keys(zhTW.components.openwatchAlerts.detailLabels).sort(),
      Object.keys(en.components.openwatchAlerts.detailLabels).sort(),
    );
    for (const [key, value] of Object.entries(en.components.openwatchAlerts.detailLabels)) {
      assert.notEqual(zh.components.openwatchAlerts.detailLabels[key], value, `zh.${key}`);
      assert.notEqual(zhTW.components.openwatchAlerts.detailLabels[key], value, `zh-TW.${key}`);
    }
  });

  it('renders optional details as native expandable rows and restores open state', () => {
    const panel = source('../src/components/OpenWatchAlertsPanel.ts');

    assert.match(panel, /normalizeOpenWatchSignalDetails\(entry\.details\)/);
    assert.match(panel, /private readonly openEventDetails = new Set<string>\(\)/);
    assert.match(panel, /<details class="openwatch-event-details" data-event-key="\$\{entry\.key\}"/);
    assert.match(panel, /this\.openEventDetails\.add\(eventKey\)/);
    assert.match(panel, /this\.openEventDetails\.delete\(eventKey\)/);
    assert.match(panel, /t\('components\.openwatchAlerts\.details'\)/);
    assert.match(panel, /detailLabels\.\$\{detail\.key\}/);
    // The expanded row must not replace the external story link.
    assert.match(panel, /safeUrlAttr\(entry\.url\)/);

    const css = source('../src/styles/panels.css');
    assert.match(css, /\.openwatch-alerts-panel \.openwatch-event-details \{[\s\S]*?grid-column: 1 \/ -1;/);
    assert.match(css, /\.openwatch-alerts-panel \.openwatch-detail dt \{/);
  });
});
