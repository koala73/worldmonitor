import { test, expect, type FrameLocator, type Page } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import us from './fixtures/country-brief-us.json' with { type: 'json' };
import norwayFactors from './fixtures/country-factors-no.json' with { type: 'json' };
import { readCountryView } from '../api/mcp/ui/news-dashboard-app';
import { assembleRawSignals, failedRawSignal, validateRawSignal, RAW_SIGNAL_FAMILIES, type RawSignalsValue } from '../shared/country-raw-signals';
import type { CountrySignalCounts } from '../src/types';
import { buildDefenseIndustrialResponse } from '../shared/defense-industrial-response';
import { imfPeriodData, captureImfPeriods, type ImfPeriodScenario } from './country-brief-fixtures';
import { evidenceScreenshot } from './evidence-screenshot';

const root = process.cwd();
for (const scenario of ['mixed', 'legacy', 'partial', 'sparse'] as ImfPeriodScenario[]) {
  test(`IMF annual native ${scenario} at both widths`, async ({ page }, testInfo) => {
    const requests: object[] = [];
    const errors: object[] = [];
    const frames: object[] = [];
    let host: Awaited<ReturnType<typeof installCountryHost>> | undefined;
    page.context().on('request', request => requests.push({ event: 'request', url: request.url() }));
    page.context().on('requestfailed', request => requests.push({ event: 'failed', url: request.url(), failure: request.failure() }));
    page.context().on('response', response => requests.push({ event: 'response', url: response.url(), status: response.status() }));
    page.on('frameattached', frame => frames.push({ event: 'attached', url: frame.url() }));
    page.on('framenavigated', frame => frames.push({ event: 'navigated', url: frame.url() }));
    page.on('pageerror', error => errors.push({ message: error.message, stack: error.stack }));
    page.on('console', message => { if (message.type() === 'error') errors.push({ message: message.text(), location: message.location() }); });
    await page.setViewportSize({ width: scenario === 'mixed' ? 390 : 1280, height: 1000 });
    try {
      host = await installCountryHost(page, false, undefined, false, {}, undefined, undefined, false, false, undefined, scenario);
      const frame = page.frameLocator('iframe');
      const boot = await frame.locator('html').evaluate(() => ({ baseURI: document.baseURI, moduleUrl: document.querySelector<HTMLScriptElement>('script[type=module]')?.src }));
      await writeFile(testInfo.outputPath('fixture-document.json'), JSON.stringify(boot, null, 2));
      expect(boot.baseURI).toBe('http://127.0.0.1:4173/');
      expect(boot.moduleUrl).toMatch(/^http:\/\/127\.0\.0\.1:4173\/plugin\/assets\/country-/);
      await expect.poll(() => host!.bootTrace.some(event => event.event === 'host' && event.method === 'ui/initialize'), { timeout: 5000 }).toBe(true);
      await frame.getByRole('button', { name: 'Economy & trade', exact: true }).click();
      await captureImfPeriods(page, frame.locator('[data-brief-section=economic]'), scenario, testInfo, 'native');
    } finally { await writeFile(testInfo.outputPath('fixture-requests.json'), JSON.stringify({ requests, errors, frames, routes: host?.bootTrace }, null, 2)); }
  });
}
test.use({ serviceWorkers: 'block' });

type HostCall = { name: string; arguments: Record<string, unknown> };
type HostRequestIdentity = { requestId: number; name: string; section?: string; countryCode: string };
type RecoveryFixture = { coverage: 'empty' | 'unavailable'; shortages: 'populated' | 'empty' | 'empty-registry' | 'upstream-unavailable' | 'unavailable' | 'locked'; suppliers: boolean; };
type FactorsTimingFixture = { unavailable?: boolean; missing?: boolean };
// The controlled host answers the factors section after this timer. A Node timer can resolve a little before the
// requested delay when measured with Date.now() (the timer starts from the event loop's cached time: about 3% of
// setTimeout(1730) calls measured 1729 ms in Node 24, and CI hit exactly that). The assertions below prove the delay
// happened, not its exact millisecond, so they allow TIMER_JITTER_MS of slack.
const FACTORS_RESPONSE_DELAY_MS = 1_730;
const BLOCKED_SECTION_DELAY_MS = 11_000;
const TIMER_JITTER_MS = 100;
// The hosted brief reads reservoirs last, after its signal families (plugin-country-main runs
// readReservoirContext once the qualified Signals settle). That read sits outside every section's
// loading state, so a quiet model context does not mean it was sent. A call count taken before it
// lands picks it up later as an extra call (#11186). Wait for it before counting the opening reads.
const openingReadsSent = (host: { calls: HostCall[] }) =>
  expect.poll(() => host.calls.some(call => call.arguments.section === 'reservoirs')).toBe(true);
// Extra hostContext fields the controlled host reports from ui/initialize (display-mode tests).
let displayHostContext: Record<string, unknown> | undefined;
// A view tool call the host sends the moment the view reports initialized, while translations still load.
let callOnInitialized: { name: string; arguments: object } | undefined;

async function installCountryHost(page: Page, fullExposure = false, initialOpenError?: string, atlasFixture = false, atlasOutages: { energy?: boolean; timeline?: boolean } = {}, cachedShell?: string, rawScenario?: 'military-first' | 'raw-first', geometryUnavailable = false, defenseClockFixture = false, factorsTiming?: FactorsTimingFixture, imfScenario?: ImfPeriodScenario, recovery?: RecoveryFixture, pickerOpen = false, holdTranslations = false) {
  const bootTrace: Array<{ event: string; url?: string; method?: string; error?: string }> = [];
  const calls: HostCall[] = [];
  const factorTrace: Array<{ event: string; requestId?: number; section: string; countryCode: string; at: number }> = [];
  let blocked = 0;
  let releaseFactorsModule!: () => void;
  const blockersStarted = new Promise<void>(resolve => { releaseFactorsModule = resolve; });
  const requestIdentities = new Map<number, HostRequestIdentity>();
  const cancelled: string[] = [];
  const cancelledRequests: HostRequestIdentity[] = [];
  let delayCoverage = false;
  let releaseCoverage: () => void = () => {};
  const coverageDelayed = new Promise<void>(resolve => { releaseCoverage = resolve; });
  const contexts: Array<{ countryCode: string; topic: string; signals?: CountrySignalCounts; sections: Array<{ section: string; state: string; coverage?: string; renderedText: string }> }> = [];
  const links: string[] = [];
  // Since #8916 a host-mode download goes through ui/download-file; the host records each file.
  const downloads: Array<{ uri: string; mimeType: string; text: string }> = [];
  const hostEvents: Array<{ method: string; name?: string; at: number }> = [];
  let rawMode: 'observed' | 'transient' | 'denied' | 'zero' = 'observed';
  let rawAdvisoryLevel = 'normal';
  let admissionFailure: string | undefined;
  let delayRaw = false;
  let releaseRaw: () => void = () => {};
  const delayedRaw = new Promise<void>(resolve => { releaseRaw = resolve; });
  let rawCompleted = 0;
  let rawRetrievedAt = '2026-10-05T12:00:00.000Z';
  let releaseOrder: () => void = () => {};
  let delayOrder = Boolean(rawScenario);
  const orderedCompletion = new Promise<void>(resolve => { releaseOrder = () => { delayOrder = false; resolve(); }; });
  let failFacts = false;
  let factsDenied = false;
  let failActivity = false;
  // Production MCP never receives ship positions (#11665); the default fixture
  // still models a connection that does, so the shared rendering stays covered.
  let aisWithheld = false;
  let denyActivity = false;
  let atlasDenied = false;
  let atlasUnavailable = false;
  let disruptionsFailed = false;
  let energyFailed = atlasOutages.energy ?? false;
  let releaseDisruptions: () => void = () => {};
  const delayedDisruptions = new Promise<void>(resolve => { releaseDisruptions = resolve; });
  let atlasPartial = false;
  let delayAtlasDetail = false;
  let releaseAtlasDetail: () => void = () => {};
  const delayedAtlasDetail = new Promise<void>(resolve => { releaseAtlasDetail = resolve; });
  let partialBootstrap = false;
  let quotaExceeded = false;
  let admissions = 0;
  const admitted = new Set<string>();
  const panelCountries = new Map<string, string>();
  let delayUS = false;
  let delayAdmission = false;
  // Holding the English translation chunk keeps the view in startup (not ready).
  let releaseTranslations: () => void = () => {};
  const translationsHeld = new Promise<void>(resolve => { releaseTranslations = resolve; });
  let releaseAdmission: () => void = () => {};
  const admissionDelayed = new Promise<void>(resolve => { releaseAdmission = resolve; });
  let releaseUS: () => void = () => {};
  const delayed = new Promise<void>(resolve => { releaseUS = resolve; });
  const unmanaged: string[] = [];
  if (factorsTiming || imfScenario || recovery) await page.route('**/*', route => {
    if (imfScenario) bootTrace.push({ event: 'guard', url: route.request().url() });
    const url = new URL(route.request().url());
    return url.origin === 'http://127.0.0.1:4173' && !url.pathname.startsWith('/api/') ? route.continue() : route.fulfill({ status: 503, json: {} });
  });
  page.on('request', request => { if (request.url().includes('/api/')) unmanaged.push(request.url()); });
  await page.route('**/plugin/assets/**', async route => {
    if (imfScenario) bootTrace.push({ event: 'asset-entered', url: route.request().url() });
    if (route.request().url().endsWith('/country-removed.js')) return route.fulfill({ status: 404, contentType: 'text/html', body: 'Removed build asset', headers: { 'Access-Control-Allow-Origin': '*' } });
    const file = join(root, 'dist/plugin/assets', new URL(route.request().url()).pathname.split('/').at(-1)!);
    if (holdTranslations && /\/en-[\w-]+\.js$/.test(file)) await translationsHeld;
    if (factorsTiming && file.includes('/service_client-') && (await readFile(file, 'utf8')).includes('/api/scorecard/v1/get-five-factor-scorecard')) await blockersStarted;
    try {
      await route.fulfill({ path: file, headers: { 'Access-Control-Allow-Origin': '*' } });
      if (imfScenario) bootTrace.push({ event: 'asset-fulfilled', url: route.request().url() });
    } catch (error) {
      if (imfScenario) bootTrace.push({ event: 'asset-failed', url: route.request().url(), error: String(error) });
      throw error;
    }
  });
  await page.route('**/data/*.geojson', async route => geometryUnavailable ? route.fulfill({ status: 503, body: 'Controlled geometry failure', headers: { 'Access-Control-Allow-Origin': '*' } }) : route.fulfill({ path: join(root, 'public/data', new URL(route.request().url()).pathname.split('/').at(-1)!), headers: { 'Access-Control-Allow-Origin': '*' } }));
  await page.route('**/country-host-test', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><title>Country plugin acceptance — controlled fixtures</title><h1>Country plugin acceptance — controlled fixtures</h1><p>Tests the built iframe and host transport. Does not test live OAuth or source freshness.</p><iframe title="WorldMonitor country view" sandbox="allow-scripts allow-downloads" style="width:100%;height:950px;border:0"></iframe>' }));
  await page.exposeFunction('countryHost', async (method: string, params: HostCall & { content?: Array<{ text: string }>; url?: string; requestId?: number }, id?: number) => {
    if (imfScenario) bootTrace.push({ event: 'host', method });
    hostEvents.push({ method, name: params?.name, at: Date.now() });
    if (method === 'notifications/cancelled') {
      const identity = requestIdentities.get(params.requestId!);
      cancelled.push(identity?.name ?? 'unknown');
      if (identity) cancelledRequests.push(identity);
      return {};
    }
    if (method === 'ui/initialize') return { protocolVersion: '2026-01-26', hostCapabilities: { serverTools: {}, openLinks: {}, updateModelContext: {}, downloadFile: {} }, hostContext: { theme: 'dark', ...displayHostContext } };
    if (method.startsWith('ui/notifications/')) return {};
    if (method === 'ui/update-model-context') { contexts.push(JSON.parse(params.content![0]!.text)); return {}; }
    if (method === 'ui/open-link') { links.push(params.url!); return {}; }
    if (method === 'ui/download-file') { downloads.push((params as unknown as { contents: Array<{ resource: { uri: string; mimeType: string; text: string } }> }).contents[0]!.resource); return {}; }
    if (method !== 'tools/call') return {};
    calls.push(params);
    const args = params.arguments;
    const code = String(args.country_code ?? (args.arguments as Record<string, unknown>)?.country_code ?? (args.arguments as Record<string, unknown>)?.countryCode ?? panelCountries.get(String(args.panel_request ?? '')) ?? 'US');
    if (id !== undefined) requestIdentities.set(id, { requestId: id, name: params.name, section: typeof args.section === 'string' ? args.section : undefined, countryCode: code });
    if (params.name === 'get_country_brief') return { structuredContent: { ...us.brief, countryCode: code, brief: `Controlled ${code} assessment. Source observations, not live acceptance.` } };
    if (params.name === 'get_country_coverage' && delayCoverage) await coverageDelayed;
    if (params.name === 'get_country_coverage' && recovery?.coverage === 'unavailable') throw new Error('Controlled coverage outage');
    if (params.name === 'get_country_coverage') return { structuredContent: { countryCode: code, countryName: code, generatedAt: '2026-10-01T15:00:00Z', degraded: false, headlines: [{ title: `Controlled ${code} source article`, source: 'Fixture publisher', url: 'https://example.com/evidence', publishedAtMs: 1790863200000 }], events: [], sources: [{ source: 'news', state: 'ready' }, { source: 'events', state: recovery ? 'empty' : 'unavailable' }] } };
    if (params.name === 'open_country_brief') {
      // ChatGPT entrypoints open the view with no country; the server returns only the topic and charges nothing.
      if (!args.country_code) return { structuredContent: { topic: args.topic ?? 'overview' } };
      if (initialOpenError) return { isError: true, content: [{ type: 'text', text: initialOpenError }] };
      if (admissionFailure) return { isError: true, content: [{ type: 'text', text: admissionFailure }] };
      if (code === 'US' && delayAdmission) await admissionDelayed;
      if (quotaExceeded) throw new Error('Daily MCP quota exceeded (50 requests/day). Resets at next UTC midnight.');
      const reused = admitted.has(code) && !args.refresh;
      if (!reused) admissions++;
      admitted.add(code);
      const token = `${code}.controlled-admission-${admissions}`;
      panelCountries.set(token, code);
      return { structuredContent: { countryCode: code, topic: args.topic ?? 'overview', panelRequest: { token, countryCode: code, expiresAt: new Date(Date.now() + 300000).toISOString(), reused, usage: { used: admissions, limit: 50, remaining: 50 - admissions, resetsAt: '2026-10-03T00:00:00.000Z', unit: 'requests' } } } };
    }
    const section = String(args.section);
    // Since #9391 the view reads military flights as COUNTRY_SIGNAL_FAMILY_FLIGHT_PAGE pages of the countrySignals section.
    const flightPage = section === 'countrySignals' && (args.arguments as Record<string, unknown> | undefined)?.family === 'COUNTRY_SIGNAL_FAMILY_FLIGHT_PAGE';
    if (section === 'shortages' && recovery && ['unavailable', 'locked'].includes(recovery.shortages)) return { structuredContent: { section, state: recovery.shortages, reason: 'Controlled shortage ' + recovery.shortages } };
    if (factorsTiming && params.name === 'get_country_brief_section') {
      factorTrace.push({ event: 'dispatch', requestId: id, section, countryCode: code, at: Date.now() });
      if (section !== 'factors' && blocked < 3) {
        blocked++;
        if (blocked === 3) releaseFactorsModule();
        await new Promise(resolve => setTimeout(resolve, BLOCKED_SECTION_DELAY_MS));
      } else if (section === 'factors') {
        if (factorsTiming.missing) await new Promise(() => {});
        await new Promise(resolve => setTimeout(resolve, FACTORS_RESPONSE_DELAY_MS));
      }
      factorTrace.push({ event: 'response', requestId: id, section, countryCode: code, at: Date.now() });
    }
    if (rawScenario && delayOrder && (rawScenario === 'military-first' ? section === 'signalsRaw' : flightPage || ['flights', 'vessels', 'fleet'].includes(section))) await orderedCompletion;
    if (rawScenario && section === 'signalsRaw') {
      const time = rawRetrievedAt;
      const selectedCountry = code;
      const sources = Object.fromEntries(RAW_SIGNAL_FAMILIES.map(family => [family, failedRawSignal(family, rawMode === 'denied' ? 'locked' : 'unavailable', time, 'Controlled raw source failure')])) as RawSignalsValue['sources'];
      if (rawMode === 'observed' || rawMode === 'zero') {
        sources.earthquakes = validateRawSignal('earthquakes', { earthquakes: [{ id: 'fixture-eq', place: 'United States', magnitude: 4.5, location: { latitude: 38, longitude: -77 }, occurredAt: 1791000000000, source: 'USGS', category: 'earthquake', sourceUrl: 'https://example.com/quake' }] }, time) as typeof sources.earthquakes;
        sources.outages = validateRawSignal('outages', { outages: rawMode === 'zero' ? [] : [{ id: 'fixture-outage', title: 'Controlled outage', country: geometryUnavailable ? 'Canada' : 'United States', location: geometryUnavailable ? { latitude: 45.4215, longitude: -75.6972 } : { latitude: 38, longitude: -77 }, detectedAt: 1791000000000, endedAt: 1791000300000, link: 'https://example.com/outage' }] }, time) as typeof sources.outages;
        sources.advisories = validateRawSignal('advisories', { advisories: [{ title: 'Controlled advisory', link: 'https://example.com/advisory', source: 'US State Dept', sourceCountry: 'US', pubDate: '2026-10-01T12:00:00Z', level: rawAdvisoryLevel, country: 'US' }], byCountry: Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`C${index}`, 'normal'])) }, time) as typeof sources.advisories;
        sources.thermal = validateRawSignal('thermal', { clusters: [{ id: 'fixture-hot', countryCode: 'US', status: 'THERMAL_STATUS_SPIKE', firstDetectedAt: '2026-10-01T12:00:00Z', lastDetectedAt: '2026-10-01T14:00:00Z' }], fetchedAt: time, observationWindowHours: 24, sourceVersion: 'thermal-escalation-v1' }, time) as typeof sources.thermal;
      }
      if (delayRaw) await delayedRaw;
      rawCompleted++;
      return { structuredContent: assembleRawSignals(selectedCountry, sources, time) };
    }
    if (section === 'facts' && code === 'US' && delayUS) await delayed;
    if (section === 'facts' && factsDenied) return { structuredContent: { section, state: 'locked', reason: 'Controlled facts authorization loss' } };
    if (section === 'facts' && failFacts) return { structuredContent: { section, state: 'unavailable', reason: 'Controlled source failure' } };
    if (denyActivity && (flightPage || ['vessels', 'flights', 'fleet'].includes(section))) return { structuredContent: { section, state: 'locked', reason: 'Controlled authorization loss' } };
    if (failActivity && section === 'vessels') return { structuredContent: { section, state: 'unavailable', reason: 'Controlled AIS outage' } };
    if (aisWithheld && section === 'vessels') return { structuredContent: { section, state: 'ready', retrievedAt: new Date().toISOString(), value: { dataAvailable: true, positionsWithheld: true, snapshot: { snapshotAt: Date.now(), status: { connected: true, vessels: 41250 }, candidateReports: [], tankerReports: [], densityZones: [], disruptions: [{ id: 'controlled-withheld-gap', description: 'Controlled AIS gap near the coast', location: { latitude: 38, longitude: -77 }, severity: 'AIS_DISRUPTION_SEVERITY_HIGH' }] } } } };
    if (delayAtlasDetail && ['pipelineDetail', 'facilityDetail'].includes(section)) await delayedAtlasDetail;
    if (atlasOutages.timeline && section === 'disruptions') await delayedDisruptions;
    if (energyFailed && section === 'energy') return { structuredContent: { section, state: 'unavailable', reason: 'Controlled energy outage' } };
    if (disruptionsFailed && section === 'disruptions') return { structuredContent: { section, state: 'unavailable', reason: 'Controlled timeline outage' } };
    if (atlasUnavailable && section === 'facilities') return { structuredContent: { section, state: 'unavailable', reason: 'Controlled storage outage' } };
    if (atlasDenied && ['facilityDetail', 'facilities'].includes(section)) return { structuredContent: { section, state: 'locked', reason: 'Controlled Atlas connection lacks access' } };
    const pipeline = { id: 'us-pipeline', name: 'Controlled US Pipeline', operator: 'Fixture operator', commodityType: 'gas', fromCountry: 'US', toCountry: 'CA', transitCountries: [], capacityBcmYr: 12, capacityMbd: 0, lengthKm: 100, inService: 2025, publicBadge: 'flowing', startPoint: { lat: 38, lon: -77 }, endPoint: { lat: 43, lon: -79 }, waypoints: [], evidence: { physicalState: 'flowing', physicalStateSource: 'operator', commercialState: 'active', sanctionRefs: [], operatorStatement: { text: 'Controlled operator statement', url: 'https://example.com/pipeline-source', date: '2026-10-01' }, classifierVersion: 'fixture', classifierConfidence: 0.9 } };
    const facility = { id: 'us-storage', name: 'Controlled US Storage', operator: 'Fixture storage operator', country: 'US', facilityType: 'spr', capacityMb: 12, capacityTwh: 0, capacityMtpa: 0, workingCapacityUnit: 'Mb', inService: 2025, location: { lat: 38, lon: -77 }, publicBadge: 'operational', evidence: { physicalState: 'operational', physicalStateSource: 'operator', commercialState: 'active', operatorStatement: { text: 'Controlled storage statement', url: 'https://example.com/storage-source', date: '2026-10-01' }, sanctionRefs: [] } };
    const shortage = { id: 'us-shortage', country: 'US', product: 'diesel', severity: 'confirmed', firstSeen: '2026-09-29', lastConfirmed: '2026-10-01', resolvedAt: '', shortDescription: 'Controlled active shortage', impactTypes: ['transport'], causeChain: ['supply'], evidence: { evidenceSources: [{ authority: 'Fixture authority', title: 'Controlled shortage source', url: 'https://example.com/shortage-source', date: '2026-10-01', sourceType: 'official' }], classifierConfidence: 0.9 } };
    const values: Record<string, object> = {
      flights: { flights: code === 'FR' ? [
        { id: 'controlled-paris-flight', source: 'Fixture flight provider', operatorCountry: 'FR', location: { latitude: 48.8566, longitude: 2.3522 } },
        { id: 'controlled-zurich-flight', source: 'Fixture flight provider', operatorCountry: 'CH', location: { latitude: 47.3769, longitude: 8.5417 } },
      ] : [{ id: 'controlled-us-flight', source: 'Fixture flight provider', operatorCountry: 'US', location: { latitude: 38, longitude: -77 } }], pagination: { nextCursor: '' } },
      vessels: { dataAvailable: true, snapshot: { snapshotAt: Date.now(), status: { connected: true }, candidateReports: [{ mmsi: '235123456', name: 'Controlled military activity', shipType: 35, lat: code === 'FR' ? 47.3769 : 38, lon: code === 'FR' ? 8.5417 : -77, timestamp: Date.now() }] } },
      fleet: {},
      facts: { countryCode: code, countryName: code, wikipediaSummary: 'Controlled facts observed 2026-10-01.', capital: code === 'US' ? 'Washington, D.C.' : 'Kyiv', population: '340100000', areaSqKm: 9826675, languages: ['English'], currencies: ['US dollar'] },
      factors: factorsTiming ? (factorsTiming.unavailable || code !== 'NO' ? { unavailable: true, unavailableReason: 'Controlled factors source unavailable' } : norwayFactors) : us.scorecard,
      risk: { upstreamUnavailable: true },
      scenario: { countryCode: code, chokepointId: String((args.arguments as Record<string, unknown>).chokepoint_id), disruptionPct: Number((args.arguments as Record<string, unknown>).disruption_pct), dataAvailable: true, jodiOilCoverage: true, crudeLossKbd: 100, gulfCrudeShare: 0.3, products: [], limitations: [], coverageLevel: 'partial', gasSensitivity: { dataAvailable: true, lngImportsTj: 100000, totalDemandTj: 500000, lngDisruptionTj: Number((args.arguments as Record<string, unknown>).disruption_pct) * 300, deficitPct: Number((args.arguments as Record<string, unknown>).disruption_pct) * 0.06, dataMonth: '2026-05', dataSource: 'JODI', modelBasis: 'assumed_route_sensitivity', assessment: 'Controlled route sensitivity, not measured supplier exposure.' } },
      stock: { available: false },
      energy: atlasFixture && !energyFailed ? { countryCode: code, importShareAvailable: true, importShare: 12, importShareYear: 2025, importShareSource: 'Fixture source' } : { countryCode: code, upstreamUnavailable: true },
      pipelines: { pipelines: [pipeline, { ...pipeline, id: 'cn-pipeline', name: 'Other country pipeline', fromCountry: 'CN', toCountry: 'RU' }], fetchedAt: '2026-10-01', classifierVersion: 'fixture', upstreamUnavailable: false },
      facilities: { facilities: [facility, { ...facility, id: 'cn-storage', country: 'CN' }], fetchedAt: '2026-10-01', classifierVersion: 'fixture', upstreamUnavailable: false },
      shortages: { shortages: [shortage, { ...shortage, id: 'resolved', resolvedAt: '2026-10-01' }, { ...shortage, id: 'cn-shortage', country: 'CN' }], fetchedAt: '2026-10-01', classifierVersion: 'fixture', upstreamUnavailable: false },
      pipelineDetail: { pipeline, revisions: [], unavailable: false, fetchedAt: '2026-10-01' },
      facilityDetail: { facility, revisions: [], unavailable: false, fetchedAt: '2026-10-01' },
      shortageDetail: { shortage, unavailable: false, fetchedAt: '2026-10-01' },
      disruptions: { events: [{ id: 'controlled-disruption', assetId: 'us-pipeline', assetType: 'pipeline', countries: ['US', 'CA'], eventType: 'maintenance', shortDescription: 'Controlled pipeline maintenance', startAt: '2026-09-29', endAt: '2026-09-30', causeChain: ['maintenance'], capacityOfflineBcmYr: 2, capacityOfflineMbd: 0 }], fetchedAt: '2026-10-01', upstreamUnavailable: false },
      maritime: { countryCode: code, upstreamUnavailable: true },
      markets: { markets: [], dataAvailable: true },
      housing: { data: { bisPropertyResidential: { entries: [{ countryCode: code, indexValue: 156.4, yoyChange: -2.1, qoqChange: null, period: '2026-Q1' }] }, bisDsr: { entries: [{ countryCode: code, dsrPct: 8, change: 1.3, period: '2026-Q1' }] } } },
      imf: { data: {
        imfMacro: { countries: { [code]: { inflationPct: 2.5, year: 2026 } } },
        imfGrowth: { countries: { [code]: { realGdpGrowthPct: 1.8, gdpPerCapitaUsd: 85000, year: 2026 } } },
        imfLabor: { countries: { [code]: { unemploymentPct: 4.1, year: 2026 } } },
        imfExternal: { countries: { [code]: { exportsUsd: 123, year: 2026 } } },
      }, missing: [] },
      exposure: { exposures: fullExposure ? [{ chokepointId: 'hormuz', chokepointName: 'Strait of Hormuz', exposureScore: 0.2 }] : [], primaryChokepointId: 'hormuz', vulnerabilityIndex: 0.2, fetchedAt: '2026-10-01' },
      dependency: { flags: [], primaryExporterIso2: 'CN', primaryExporterShare: 0.2 },
      commodities: { vulnerabilities: [], upstreamUnavailable: true },
      products: { products: [] },
      debt: { entries: [] },
      flows: { flows: [] },
      tariffs: { datapoints: [] },
      food: { unavailable: false, records: [{ countryCode: code, commodity: 'wheat', marketingYear: '2025/26', stocksToUse: 0.25, hasStocksToUse: true, source: 'usda', totalUseTmt: 500 }] },
      demographics: { available: false },
    };
    if (recovery?.shortages === 'empty' && section === 'shortages') values.shortages = { shortages: [ { ...shortage, resolvedAt: '2026-10-01' }, { ...shortage, id: 'foreign', country: 'CN' } ], fetchedAt: '2026-10-01', upstreamUnavailable: false };
    if (recovery && ['empty-registry', 'upstream-unavailable'].includes(recovery.shortages) && section === 'shortages') values.shortages = { shortages: [], fetchedAt: '2026-10-01', upstreamUnavailable: recovery.shortages === 'upstream-unavailable' };
    if (recovery?.suppliers && section === 'products') values.products = { iso2: code, products: [{ hs4: '8703', description: 'Controlled vehicles', totalValue: 1000000000, year: 2024, denominatorBasis: 'reported_world', partnerBasis: 'share_threshold', omittedPartnerCount: 0, omittedPartnerShare: 0, topExporters: [{ partnerCode: 156, partnerIso2: 'CN', value: 600000000, share: 0.6 }, { partnerCode: 840, partnerIso2: 'US', value: 400000000, share: 0.4 }] }] };
    if (recovery?.suppliers && section === 'chokepoints') values.chokepoints = { chokepoints: [{ id: 'suez', name: 'Suez Canal', disruptionScore: 85 }], fetchedAt: '2026-10-01' };
    if (atlasPartial && section === 'pipelines') (values.pipelines as { upstreamUnavailable: boolean }).upstreamUnavailable = true;
    if (imfScenario) {
      values.imf = { data: imfPeriodData(imfScenario, code), missing: imfScenario === 'partial' ? ['imfGrowth'] : [] };
      values.stock = imfScenario === 'sparse' ? { available: false } : { available: true, code, indexName: 'TSX Composite', price: '35518.6', weekChangePercent: '0.08', currency: 'CAD' };
    }
    if (partialBootstrap && section === 'imf') {
      const value = values.imf as { data: Record<string, unknown>; missing: string[] };
      delete value.data.imfGrowth;
      value.missing = ['imfGrowth'];
    }
    if (partialBootstrap && section === 'housing') (values.housing as { missing?: string[] }).missing = ['bisPropertyCommercial'];
    if (section === 'defense' && defenseClockFixture) return { structuredContent: { section, state: 'ready', retrievedAt: '2026-10-06T08:00:00.000Z', value: buildDefenseIndustrialResponse(code, {
      fetchedAt: '2026-10-02T06:00:00.000Z',
      countries: { [code]: { expenditurePctGdp: { value: 1.3, year: 2024, source: 'World Bank' } } },
    }, {
      fetchedAt: '2026-10-05T07:00:00.000Z',
      importers: { [code]: { fetchedAt: '2026-10-01T05:00:00.000Z', retained: true, suppliers: [{ supplierIso2: 'CA', tivShare: 1 }],
        mappingCoverage: 0.8, window: { startYear: 2021, endYear: 2025 }, source: 'SIPRI Arms Transfers Database' } },
    }) } };
    if (section === 'defense' || section === 'resilience') return { structuredContent: { section, state: 'locked', reason: 'Controlled connection lacks access' } };
    if (flightPage) {
      return { structuredContent: { section, state: 'ready', value: { countryCode: code, family: 'COUNTRY_SIGNAL_FAMILY_FLIGHT_PAGE', windowIndex: Number((args.arguments as Record<string, unknown>).window_index ?? 0), flightPage: values.flights }, retrievedAt: '2026-10-01T15:00:00.000Z' } };
    }
    return { structuredContent: { section, state: 'ready', value: values[section] ?? {}, retrievedAt: '2026-10-01T15:00:00.000Z' } };
  });
  await page.goto('/country-host-test');
  const html = cachedShell ?? await readFile(join(root, 'dist/plugin/country.html'), 'utf8');
  await page.evaluate(({ html, initialCountry, earlyCall }) => {
    const frame = document.querySelector('iframe')!;
    window.addEventListener('message', async event => {
      if (event.source !== frame.contentWindow || event.data?.jsonrpc !== '2.0') return;
      if (earlyCall && event.data.id === 'early-call' && !event.data.method) {
        (window as unknown as { earlyCallResult: unknown }).earlyCallResult = event.data.result;
        return;
      }
      if (earlyCall && event.data.method === 'ui/notifications/initialized') {
        frame.contentWindow!.postMessage({ jsonrpc: '2.0', id: 'early-call', method: 'tools/call', params: earlyCall }, '*');
      }
      if (typeof event.data.method === 'string' && event.data.method.startsWith('ui/notifications/')) {
        void (window as unknown as { countryHost: (method: string, params: object) => Promise<object> }).countryHost(event.data.method, event.data.params ?? {});
        return;
      }
      if (!event.data.method || (!event.data.id && event.data.method !== 'notifications/cancelled')) return;
      try {
        const result = await (window as unknown as { countryHost: (method: string, params: object, id?: number) => Promise<object> }).countryHost(event.data.method, event.data.params, event.data.id);
        frame.contentWindow!.postMessage({ jsonrpc: '2.0', id: event.data.id, result }, '*');
        if (event.data.method === 'ui/initialize') {
          const args = initialCountry ? { country_code: initialCountry, topic: 'overview' } : { topic: 'economy' };
          frame.contentWindow!.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: args }, '*');
          const opened = await (window as unknown as { countryHost: (method: string, params: object) => Promise<object> }).countryHost('tools/call', { name: 'open_country_brief', arguments: args });
          frame.contentWindow!.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: opened }, '*');
        }
      } catch (error) {
        frame.contentWindow!.postMessage({ jsonrpc: '2.0', id: event.data.id, error: { code: -32603, message: String(error) } }, '*');
      }
    });
    frame.srcdoc = html.replace('<head>', `<head><base href="${location.origin}/">`);
  }, { html, initialCountry: pickerOpen ? '' : factorsTiming ? 'NO' : 'US', earlyCall: callOnInitialized });
  const action = (name: string, args: object) => page.evaluate(({ name, args }) => new Promise<Record<string, unknown>>(resolve => {
    const id = -Math.random();
    const frame = document.querySelector('iframe')!;
    const receive = (event: MessageEvent) => {
      if (event.source !== frame.contentWindow || event.data.id !== id || event.data.method) return;
      window.removeEventListener('message', receive); resolve(event.data.result);
    };
    window.addEventListener('message', receive);
    frame.contentWindow!.postMessage({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }, '*');
  }), { name, args });
  return { downloads, hostEvents, bootTrace, factorTrace, cancelledRequests, delayRaw: () => { delayRaw = true; }, releaseRaw, get rawCompleted() { return rawCompleted; }, admissionFail: (reason: string) => { admissionFailure = reason; }, rawInfo: () => { rawAdvisoryLevel = 'info'; }, calls, contexts, links, unmanaged, cancelled, action, releaseOrder, rawFail: () => { rawMode = 'transient'; rawRetrievedAt = '2026-10-05T12:30:00.000Z'; }, rawDeny: () => { rawMode = 'denied'; rawRetrievedAt = '2026-10-05T12:40:00.000Z'; }, rawZero: () => { rawMode = 'zero'; rawRetrievedAt = '2026-10-05T12:35:00.000Z'; }, rawRecover: () => { rawMode = 'observed'; rawRetrievedAt = '2026-10-05T12:45:00.000Z'; }, releaseDisruptions, failAtlas: () => { atlasUnavailable = true; }, recoverAtlas: () => { atlasUnavailable = false; }, delayAtlasDetail: () => { delayAtlasDetail = true; }, releaseAtlasDetail, failDisruptions: () => { disruptionsFailed = true; }, failEnergy: () => { energyFailed = true; }, partialAtlas: () => { atlasPartial = true; }, denyAtlas: () => { atlasDenied = true; }, activityOutage: () => { failActivity = true; }, withholdAis: () => { aisWithheld = true; }, activityRecover: () => { failActivity = false; }, denyActivity: () => { denyActivity = true; }, partial: () => { partialBootstrap = true; }, complete: () => { partialBootstrap = false; }, quota: () => { quotaExceeded = true; }, get admissions() { return admissions; }, delayAdmission: () => { delayAdmission = true; }, releaseAdmission, releaseTranslations, delayCoverage: () => { delayCoverage = true; }, releaseCoverage, fail: () => { failFacts = true; }, denyFacts: () => { factsDenied = true; }, recover: () => { failFacts = false; factsDenied = false; }, delay: () => { delayUS = true; }, release: releaseUS };
}

// Export report sits in the More actions disclosure since #10295.
async function openExport(frame: FrameLocator) {
  await frame.getByText('More actions', { exact: true }).click();
  await frame.getByRole('button', { name: 'Export report ↗', exact: true }).click();
}

async function hostDownload(host: { downloads: Array<{ text: string }> }, before: number): Promise<string> {
  await expect.poll(() => host.downloads.length).toBeGreaterThan(before);
  return host.downloads.at(-1)!.text;
}

test('native queued Norway factors render retained pillars after the website deadline', async ({ page }, info) => {
  const host = await installCountryHost(page, false, undefined, false, {}, undefined, undefined, false, false, {});
  const frame = page.frameLocator('iframe');
  const factors = frame.locator('[data-brief-section=factors]');
  await expect(frame.locator('.cdp-country-name')).toHaveText('Norway');
  await factors.scrollIntoViewIfNeeded();
  await evidenceScreenshot(factors, { path: info.outputPath('norway-factors-loading.png') });
  await expect(factors).toContainText('Production');
  const text = await factors.innerText();
  const dispatch = host.factorTrace.find(event => event.section === 'factors' && event.event === 'dispatch')!;
  const response = host.factorTrace.find(event => event.section === 'factors' && event.event === 'response')!;
  const first = host.factorTrace[0]!;
  expect(dispatch.at - first.at).toBeGreaterThanOrEqual(BLOCKED_SECTION_DELAY_MS - TIMER_JITTER_MS);
  expect(response.at - dispatch.at).toBeGreaterThanOrEqual(FACTORS_RESPONSE_DELAY_MS - TIMER_JITTER_MS);
  expect(response.at - first.at).toBeGreaterThan(12_000);
  for (const label of ['Food', 'Energy', 'Technology', 'Defense']) expect(text).toContain(label);
  await expect(factors.locator('.cdp-scorecard-score')).toHaveText(norwayFactors.scorecard.pillars.map(pillar => `${pillar.score}/5`));
  let outstanding = 0;
  let maximum = 0;
  for (const event of host.factorTrace) {
    outstanding += event.event === 'dispatch' ? 1 : -1;
    maximum = Math.max(maximum, outstanding);
  }
  expect(maximum).toBe(3);
  await evidenceScreenshot(factors, { path: info.outputPath('norway-factors-ready-desktop.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await factors.scrollIntoViewIfNeeded();
  await evidenceScreenshot(factors, { path: info.outputPath('norway-factors-ready-mobile.png') });
  expect(host.unmanaged).toEqual([]);
  await writeFile(info.outputPath('norway-factors-trace.json'), JSON.stringify({ trace: host.factorTrace, text, computedAt: norwayFactors.scorecard.computedAt, controlledModuleOrder: true, originalIncidentTimingProven: false }, null, 2));
});

test('native queued Norway factors preserve the designed unavailable card', async ({ page }, info) => {
  const host = await installCountryHost(page, false, undefined, false, {}, undefined, undefined, false, false, { unavailable: true });
  const factors = page.frameLocator('iframe').locator('[data-brief-section=factors]');
  await expect(factors.locator('.cdp-five-factor-scorecard')).toHaveAttribute('data-brief-state', 'unavailable');
  await expect(factors).not.toContainText('Production');
  await factors.scrollIntoViewIfNeeded();
  await evidenceScreenshot(factors, { path: info.outputPath('norway-factors-unavailable.png') });
  expect(host.unmanaged).toEqual([]);
});

test('native queued Norway factors retain the actual dispatched host timeout', async ({ page }, info) => {
  const COMPRESSED_TIMEOUT_MS = 600;
  await page.addInitScript((compressedMs: number) => {
    type RecordedTimeout = { delay: number; scheduledAt: number; firedAt?: number };
    const probe = window as unknown as { __recordedHostTimeouts?: RecordedTimeout[] };
    const originalSetTimeout = window.setTimeout.bind(window);
    const recorded: RecordedTimeout[] = [];
    probe.__recordedHostTimeouts = recorded;
    window.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (timeout === 30_000) {
        const entry: RecordedTimeout = { delay: timeout, scheduledAt: Date.now() };
        recorded.push(entry);
        return originalSetTimeout((...cbArgs: unknown[]) => {
          entry.firedAt = Date.now();
          if (typeof handler === 'function') handler(...cbArgs);
        }, compressedMs, ...args);
      }
      return originalSetTimeout(handler, timeout, ...args);
    }) as typeof window.setTimeout;
  }, COMPRESSED_TIMEOUT_MS);
  const warnings: string[] = [];
  page.on('console', message => { if (message.type() === 'warning') warnings.push(message.text()); });
  const host = await installCountryHost(page, false, undefined, false, {}, undefined, undefined, false, false, { missing: true });
  const frame = page.frameLocator('iframe');
  const factors = frame.locator('[data-brief-section=factors]');
  await expect.poll(() => host.factorTrace.find(event => event.section === 'factors' && event.event === 'dispatch')).toBeTruthy();
  await expect(factors).toHaveAttribute('data-load-state', 'unavailable', { timeout: 10_000 });
  const recordedTimeouts = await frame.locator('body').evaluate(
    () => (window as unknown as { __recordedHostTimeouts?: Array<{ delay: number; scheduledAt: number; firedAt?: number }> }).__recordedHostTimeouts ?? [],
  );
  const firedTimers = recordedTimeouts.filter(entry => entry.delay === 30_000 && entry.firedAt !== undefined);
  expect(firedTimers.length).toBeGreaterThanOrEqual(2);
  const earliestFiredAt = Math.min(...firedTimers.map(entry => entry.firedAt!));
  const dispatchedTimer = firedTimers.find(entry => entry.scheduledAt >= earliestFiredAt - TIMER_JITTER_MS);
  expect(dispatchedTimer).toBeDefined();
  expect(dispatchedTimer!.firedAt! - dispatchedTimer!.scheduledAt).toBeGreaterThanOrEqual(COMPRESSED_TIMEOUT_MS - TIMER_JITTER_MS);
  expect(warnings.some(message => message.includes('WorldMonitor host request timed out.'))).toBe(true);
  await expect(factors.locator('.cdp-scorecard-pillar')).toHaveCount(0);
  await factors.scrollIntoViewIfNeeded();
  await evidenceScreenshot(factors, { path: info.outputPath('norway-factors-host-timeout.png') });
  await writeFile(info.outputPath('host-timeout-trace.json'), JSON.stringify({ trace: host.factorTrace, warnings, recordedTimeouts }, null, 2));
});

for (const [phase, action] of [
  ['queued', 'switch'],
  ['active', 'close'],
] as const) {
  test(`native queued Norway factors cancel on ${action} while ${phase}`, async ({ page }, info) => {
      const host = await installCountryHost(page, false, undefined, false, {}, undefined, undefined, false, false, {});
      const frame = page.frameLocator('iframe');
      await expect(frame.locator('.cdp-country-name')).toHaveText('Norway');
      await expect.poll(() => host.factorTrace.filter(event => event.event === 'dispatch').length).toBeGreaterThanOrEqual(3);
      if (phase === 'active') await expect.poll(() => host.factorTrace.some(event => event.section === 'factors' && event.event === 'dispatch')).toBe(true);
      const factorsRequest = host.factorTrace.find(event => event.section === 'factors' && event.countryCode === 'NO' && event.event === 'dispatch');
      if (action === 'close') await frame.locator('#deep-dive-close').click();
      else {
        await frame.getByRole('textbox', { name: 'Country name or code' }).fill('France');
        await frame.getByRole('button', { name: 'Open country', exact: true }).click();
      }
      await expect.poll(() => host.cancelled.includes('get_country_brief_section')).toBe(true);
      if (phase === 'active') await expect.poll(() => host.cancelledRequests).toEqual(expect.arrayContaining([{ requestId: factorsRequest!.requestId, name: 'get_country_brief_section', section: 'factors', countryCode: 'NO' }]));
      if (phase === 'queued') expect(host.calls.filter(call => call.name === 'get_country_brief_section' && call.arguments.section === 'factors' && (call.arguments.arguments as { countryCode?: string }).countryCode === 'NO')).toHaveLength(0);
      await expect.poll(() => host.factorTrace.filter(event => event.event === 'response').length).toBeGreaterThanOrEqual(phase === 'queued' ? 3 : 4);
      if (phase === 'active') await expect.poll(() => host.factorTrace.some(event => event.section === 'factors' && event.countryCode === 'NO' && event.event === 'response')).toBe(true);
      if (action === 'close') await expect(frame.locator('#country-deep-dive-panel')).toBeHidden();
      else {
        await expect(frame.locator('.cdp-country-name')).toHaveText('France');
        await expect(frame.locator('[data-brief-section=factors] .cdp-five-factor-scorecard')).toHaveAttribute('data-brief-state', 'unavailable');
        await expect(frame.locator('[data-brief-section=factors] .cdp-scorecard-pillar')).toHaveCount(0);
      }
      await writeFile(info.outputPath('cancel-trace.json'), JSON.stringify({ phase, action, factorsRequest, trace: host.factorTrace, cancelled: host.cancelled, cancelledRequests: host.cancelledRequests, finalCountry: action === 'switch' ? 'FR' : null }, null, 2));
    });
}

test('static country tiers match the website without adding host data readers', async ({ page }, info) => {
  const host = await installCountryHost(page);
  const frame = page.frameLocator('iframe');
  await expect.poll(() => host.contexts.at(-1)?.signals?.militaryFlights).toBe(1);
  await expect.poll(() => host.contexts.at(-1)?.sections.filter(section => section.state === 'loading').length).toBe(0);
  await writeFile(info.outputPath('static-tier-opening.json'), JSON.stringify({ context: host.contexts.at(-1), calls: host.calls }, null, 2));
  await expect.poll(() => host.contexts.at(-1)?.signals?.isTier1).toBe(true);
  await evidenceScreenshot(page, { path: info.outputPath('static-tier-us-desktop.png'), fullPage: true });
  await openingReadsSent(host);
  const initialCalls = host.calls.length;
  const selected = await host.action('select_country_view', { country_code: 'US', topic: 'security' });
  expect(selected).toMatchObject({ structuredContent: { countryCode: 'US', signals: { isTier1: true } } });
  await frame.getByRole('button', { name: 'Overview', exact: true }).click();
  await expect.poll(() => host.contexts.at(-1)?.topic).toBe('overview');
  expect(host.calls.slice(initialCalls)).toEqual([]);
  expect(host.admissions).toBe(1);

  await frame.getByRole('textbox', { name: 'Country name or code' }).fill('Switzerland');
  await frame.getByRole('button', { name: 'Open country', exact: true }).click();
  await expect.poll(() => host.contexts.at(-1)?.countryCode).toBe('CH');
  await expect.poll(() => host.contexts.at(-1)?.signals?.isTier1).toBe(false);
  expect(host.contexts.at(-1)?.signals?.criticalNews).toBeNull();
  expect(host.contexts.at(-1)?.signals?.protests).toBeNull();
  expect(host.admissions).toBe(2);
  await page.setViewportSize({ width: 390, height: 844 });
  await evidenceScreenshot(page, { path: info.outputPath('static-tier-ch-mobile.png'), fullPage: true });

  host.denyActivity();
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await expect.poll(() => host.admissions).toBe(3);
  await expect.poll(() => host.contexts.at(-1)?.signals?.militaryFlights).toBeNull();
  await expect.poll(() => host.contexts.at(-1)?.signals?.isTier1).toBe(false);
  await expect.poll(() => host.contexts.at(-1)?.sections.find(section => section.section === 'signals')?.state).toBe('unavailable');
  await frame.getByRole('button', { name: 'Security', exact: true }).click();
  await frame.locator('[data-brief-section=signals]').scrollIntoViewIfNeeded();
  await evidenceScreenshot(page, { path: info.outputPath('static-tier-denied-ch-mobile.png'), fullPage: true });
  await frame.getByRole('textbox', { name: 'Country name or code' }).fill('USA');
  await frame.getByRole('button', { name: 'Open country', exact: true }).click();
  await expect.poll(() => host.contexts.at(-1)?.countryCode).toBe('US');
  await expect.poll(() => host.contexts.at(-1)?.signals?.isTier1).toBe(true);
  expect(host.contexts.at(-1)?.signals?.militaryFlights).toBeNull();
  await expect.poll(() => host.contexts.at(-1)?.sections.find(section => section.section === 'signals')?.state).toBe('unavailable');
  await page.setViewportSize({ width: 1440, height: 1000 });
  await frame.getByRole('button', { name: 'Security', exact: true }).click();
  await frame.locator('[data-brief-section=signals]').scrollIntoViewIfNeeded();
  await evidenceScreenshot(page, { path: info.outputPath('static-tier-denied-us-desktop.png'), fullPage: true });
  expect(host.admissions).toBe(3);
  expect(host.unmanaged).toEqual([]);
  await writeFile(info.outputPath('static-tier-final.json'), JSON.stringify({ contexts: host.contexts, calls: host.calls, admissions: host.admissions }, null, 2));
});

test('country territory counts honor loaded polygons instead of neighboring bounding-box observations', async ({ page }, info) => {
  const host = await installCountryHost(page);
  const frame = page.frameLocator('iframe');
  await expect(frame.locator('[data-brief-section=military] .cdp-military-grid')).toContainText('Own Flights1');
  await frame.getByRole('textbox', { name: 'Country name or code' }).fill('FR');
  await frame.getByRole('button', { name: 'Open country', exact: true }).click();
  await expect(frame.locator('#countryStatus')).toContainText('France country brief.');
  await frame.getByRole('button', { name: 'Security', exact: true }).click();
  const military = frame.locator('[data-brief-section=military]');
  const grid = military.locator('.cdp-military-grid');
  await expect(grid).toContainText('Own Flights1');
  await military.scrollIntoViewIfNeeded();
  await evidenceScreenshot(page, { path: info.outputPath('country-territory-desktop.png'), fullPage: true });
  await expect(grid).toContainText('Foreign Flights0');
  await expect(grid).toContainText('Naval Vessels0');
  await expect(grid).toContainText('Foreign PresenceUnknown');
  await expect.poll(() => host.contexts.at(-1)?.sections.find(section => section.section === 'military')?.renderedText).toMatch(/Foreign Flights\s*0/);
  expect(host.admissions).toBe(2);
  await frame.getByRole('button', { name: 'Overview', exact: true }).click();
  await frame.getByRole('button', { name: 'Security', exact: true }).click();
  expect(host.admissions).toBe(2);
  await page.setViewportSize({ width: 390, height: 844 });
  await military.scrollIntoViewIfNeeded();
  await evidenceScreenshot(page, { path: info.outputPath('country-territory-mobile.png'), fullPage: true });
});

test('country Signals reuse loaded military observations and keep missing sources explicit', async ({ page }, info) => {
  const host = await installCountryHost(page, true);
  const frame = page.frameLocator('iframe');
  await frame.getByRole('button', { name: 'Security', exact: true }).click();
  const signals = frame.locator('[data-brief-section=signals]');
  await expect(signals).toContainText('1 Military Air');
  await expect(signals).toContainText('1 Naval Vessels');
  await expect(signals).toContainText('Critical News unavailable');
  // Since #9391 the military observations fill the severity breakdown; missing sources stay explicit as chips and the partial-coverage note.
  await expect(signals).toContainText('Unavailable inputs are not evidence of zero activity.');
  await expect(signals.locator('.cdp-signal-breakdown')).toContainText('Low2');
  await expect(signals.locator('.cdp-signal-recent')).toContainText('No recent high-severity signals.');
  await expect(signals).toHaveAttribute('data-brief-coverage', 'partial');
  await expect.poll(() => host.contexts.at(-1)?.signals?.militaryFlights).toBe(1);
  expect(host.contexts.at(-1)?.signals?.criticalNews).toBeNull();
  await expect.poll(() => host.contexts.at(-1)?.sections.filter(section => section.state === 'loading').length).toBe(0);
  await openingReadsSent(host);
  const initialReads = host.calls.length;
  await frame.getByRole('button', { name: 'Economy & trade', exact: true }).click();
  await frame.getByRole('button', { name: 'Security', exact: true }).click();
  expect(host.calls.slice(initialReads)).toEqual([]);
  expect(host.admissions).toBe(1);
  await evidenceScreenshot(signals, { path: info.outputPath('signals-observed-desktop.png') });
  host.activityOutage();
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await expect(signals).toContainText('Showing previously loaded observations');
  await expect(signals).toContainText('1 Naval Vessels');
  await expect(signals).toContainText('1 Military Air');
  await expect.poll(() => host.contexts.at(-1)?.signals?.militaryVessels).toBe(1);
  await evidenceScreenshot(signals, { path: info.outputPath('signals-source-outage-desktop.png') });
  host.activityRecover();
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await expect(signals).toContainText('1 Naval Vessels');
  await expect(signals).not.toContainText('Naval Vessels unavailable');
  await expect.poll(() => host.contexts.at(-1)?.signals?.militaryVessels).toBe(1);
  await expect(signals).not.toContainText('Showing previously loaded observations');
  expect(host.admissions).toBe(3);
  expect(host.unmanaged).toEqual([]);
  await page.setViewportSize({ width: 390, height: 844 });
  await evidenceScreenshot(signals, { path: info.outputPath('signals-recovered-mobile.png') });
  expect(await frame.locator('body').evaluate(body => body.scrollWidth <= window.innerWidth + 1)).toBe(true);
  await writeFile(info.outputPath('signals-request-cost.json'), JSON.stringify({ surface: 'compiled opaque iframe, controlled observations', initialHostCalls: initialReads, initialDailyUnits: 1, navigationCalls: 0, newSignalsReaders: 1, signalProjection: 'observed military counts, remaining sources explicitly unavailable' }, null, 2));
  host.denyActivity();
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await expect(signals).toContainText('Military Air unavailable');
  await expect(signals).toContainText('Naval Vessels unavailable');
  await expect(signals).not.toContainText('Showing previously loaded observations');
  await expect.poll(() => host.contexts.at(-1)?.signals?.militaryFlights).toBeNull();
  await expect.poll(() => host.contexts.at(-1)?.signals?.militaryVessels).toBeNull();
  expect(host.admissions).toBe(4);
});

test('informational advisories remain observed without caution escalation', async ({ page }, info) => {
  const host = await installCountryHost(page, true, undefined, false, {}, undefined, 'raw-first');
  const frame = page.frameLocator('iframe');
  await frame.getByRole('button', { name: 'Security', exact: true }).click();
  host.releaseOrder();
  host.rawInfo();
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await expect.poll(() => host.contexts.at(-1)?.signals?.travelAdvisoryMaxLevel).toBe('info');
  const signals = frame.locator('[data-brief-section=signals]');
  await expect(signals).toContainText('1 Advisory: Info');
  await expect(signals).not.toContainText('Exercise Caution');
  await evidenceScreenshot(signals, { path: info.outputPath('info-advisory-desktop.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await evidenceScreenshot(signals, { path: info.outputPath('info-advisory-mobile.png') });
});

for (const denied of [true, false]) test(`admission failure ${denied ? 'clears denied' : 'preserves transient'} raw Signals`, async ({ page }, info) => {
  const host = await installCountryHost(page, true, undefined, false, {}, undefined, 'raw-first');
  const frame = page.frameLocator('iframe');
  await frame.getByRole('button', { name: 'Security', exact: true }).click();
  host.releaseOrder();
  await expect.poll(() => host.contexts.at(-1)?.signals?.militaryFlights).toBe(1);
  await expect.poll(() => host.contexts.at(-1)?.signals?.earthquakes).toBe(1);
  await openingReadsSent(host);
  const sectionCalls = host.calls.filter(call => call.name === 'get_country_brief_section').length;
  host.admissionFail(denied ? 'Controlled entitlement forbidden' : 'Controlled temporary admission failure');
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await expect(frame.locator('#countryStatus')).toContainText(denied ? 'not authorized' : 'Controlled temporary admission failure');
  await expect.poll(() => host.contexts.at(-1)?.signals?.earthquakes).toBe(denied ? null : 1);
  await expect.poll(() => host.contexts.at(-1)?.signals?.militaryFlights).toBe(1);
  expect(host.contexts.at(-1)?.signals?.isTier1).toBe(true);
  expect(host.calls.filter(call => call.name === 'get_country_brief_section')).toHaveLength(sectionCalls);
  const signals = frame.locator('[data-brief-section=signals]');
  if (denied) {
    await expect(signals).toContainText('Earthquakes unavailable');
    await expect(signals).not.toContainText('USGS, Natural Resources Canada (NRCan) and EMSC-CSEM');
    const downloadCount = host.downloads.length;
    await frame.getByRole('button', { name: 'Evidence', exact: true }).click();
    const exported = await hostDownload(host, downloadCount);
    await writeFile(info.outputPath('denied-admission-evidence.md'), exported);
    expect(exported).not.toContain('Earthquakes: 1');
    expect(exported).not.toContain('USGS, Natural Resources Canada (NRCan) and EMSC-CSEM');
  }
  await evidenceScreenshot(signals, { path: info.outputPath(`admission-${denied ? 'denied' : 'transient'}-desktop.png`) });
  await page.setViewportSize({ width: 390, height: 844 });
  await evidenceScreenshot(signals, { path: info.outputPath(`admission-${denied ? 'denied' : 'transient'}-mobile.png`) });
});

test('AI admission denial clears raw Signals and cancels late raw republishing', async ({ page }, info) => {
  const host = await installCountryHost(page, true, undefined, false, {}, undefined, 'raw-first');
  const frame = page.frameLocator('iframe');
  await frame.getByRole('button', { name: 'Security', exact: true }).click();
  host.releaseOrder();
  await expect.poll(() => host.contexts.at(-1)?.signals?.militaryFlights).toBe(1);
  await expect.poll(() => host.contexts.at(-1)?.signals?.earthquakes).toBe(1);
  host.delayRaw();
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await expect.poll(() => host.calls.filter(call => call.arguments.section === 'signalsRaw').length).toBe(2);
  host.admissionFail('Controlled entitlement forbidden');
  await frame.getByRole('button', { name: 'New AI assessment', exact: true }).click();
  await expect.poll(() => host.contexts.at(-1)?.signals?.earthquakes).toBeNull();
  await expect.poll(() => host.contexts.at(-1)?.signals?.militaryFlights).toBe(1);
  expect(host.contexts.at(-1)?.signals?.isTier1).toBe(true);
  await expect.poll(() => host.cancelled.filter(name => name === 'get_country_brief_section').length).toBeGreaterThan(0);
  host.releaseRaw();
  await expect.poll(() => host.rawCompleted).toBe(2);
  const signals = frame.locator('[data-brief-section=signals]');
  await expect(signals).toContainText('Earthquakes unavailable');
  await expect(signals).not.toContainText('USGS, Natural Resources Canada (NRCan) and EMSC-CSEM');
  expect(host.contexts.at(-1)?.signals?.earthquakes).toBeNull();
  await evidenceScreenshot(signals, { path: info.outputPath('ai-admission-denied-desktop.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await evidenceScreenshot(signals, { path: info.outputPath('ai-admission-denied-mobile.png') });
});

test.describe('localized normal travel advice', () => {
  test.use({ locale: 'fr-FR' });
  test('renders normal advice in French without English fallback or caution escalation', async ({ page }, info) => {
    const host = await installCountryHost(page, true, undefined, false, {}, undefined, 'raw-first');
    const frame = page.frameLocator('iframe');
    await frame.getByRole('button', { name: 'Security', exact: true }).click();
    const signals = frame.locator('[data-brief-section=signals]');
    await expect(signals).toContainText('Précautions habituelles');
    await expect(signals).not.toContainText('Normal Precautions');
    await expect(signals).not.toContainText('Faire preuve de prudence');
    await evidenceScreenshot(signals, { path: info.outputPath('normal-advice-fr-desktop.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    await evidenceScreenshot(signals, { path: info.outputPath('normal-advice-fr-mobile.png') });
    host.releaseOrder();
  });
});

test('raw Signals keep earthquake counts unknown and exclude foreign outages when country geometry is unavailable', async ({ page }, info) => {
  const host = await installCountryHost(page, true, undefined, false, {}, undefined, 'raw-first', true);
  const frame = page.frameLocator('iframe');
  await frame.getByRole('button', { name: 'Security', exact: true }).click();
  const signals = frame.locator('[data-brief-section=signals]');
  await expect.poll(() => host.contexts.at(-1)?.signals?.outages).toBe(0);
  await expect.poll(() => host.contexts.at(-1)?.signals?.earthquakes).toBeNull();
  await expect(signals).toContainText('Earthquakes unavailable');
  await expect(signals).toContainText('Earthquake country count is unknown because country geometry is unavailable.');
  await expect(signals).not.toContainText('1 Earthquakes');
  await expect(signals).not.toContainText('1 Outages');
  await evidenceScreenshot(signals, { path: info.outputPath('geometry-unavailable-signals.png') });
  host.releaseOrder();
});

for (const order of ['military-first', 'raw-first'] as const) test(`observed raw Signals preserve independent completion slots, scope and recovery: ${order}`, async ({ page }, info) => {
  const host = await installCountryHost(page, true, undefined, false, {}, undefined, order);
  const frame = page.frameLocator('iframe');
  await frame.getByRole('button', { name: 'Security', exact: true }).click();
  const signals = frame.locator('[data-brief-section=signals]');
  if (order === 'military-first') { await expect.poll(() => host.contexts.at(-1)?.signals?.militaryFlights).toBe(1); expect(host.contexts.at(-1)?.signals?.earthquakes).toBeNull(); }
  else { await expect.poll(() => host.contexts.at(-1)?.signals?.earthquakes).toBe(1); expect(host.contexts.at(-1)?.signals?.militaryFlights).toBeNull(); }
  host.releaseOrder();
  await expect.poll(() => host.contexts.at(-1)?.signals).toMatchObject({ militaryFlights: 1, militaryVessels: 1, earthquakes: 1, outages: 1, travelAdvisories: 1, travelAdvisoryMaxLevel: 'normal', thermalEscalations: 1, isTier1: true });
  await expect(signals).toContainText('Normal Precautions');
  await expect(signals).not.toContainText('Exercise Caution');
  await expect(signals).toContainText('1 Thermal escalations');
  await expect(signals).toContainText('Snapshot time unknown');
  await expect(signals).toContainText('Original returned-sample dates');
  await expect(signals).toContainText('US State Dept');
  await expect.poll(() => host.contexts.at(-1)?.sections.filter(section => section.state === 'loading').length).toBe(0);
  await openingReadsSent(host);
  const initialCalls = host.calls.length;
  expect(host.calls.filter(call => call.arguments.section === 'signalsRaw')).toHaveLength(1);
  await frame.getByRole('button', { name: 'Economy & trade', exact: true }).click();
  await frame.getByRole('button', { name: 'Security', exact: true }).click();
  expect(host.calls.slice(initialCalls)).toEqual([]); expect(host.admissions).toBe(1);
  await evidenceScreenshot(signals, { path: info.outputPath(`raw-signals-${order}-desktop.png`) });
  host.rawFail();
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await expect(signals).toContainText('these counts are not fresh');
  await expect.poll(() => (host.contexts.at(-1) as any)?.signalCoverage?.earthquakes.retained).toBe(true);
  const coverage = (host.contexts.at(-1) as any).signalCoverage;
  expect(coverage.earthquakes.observation.retrievedAt).toBe('2026-10-05T12:00:00.000Z');
  expect(coverage.earthquakes.latestRetrievedAt).toBe('2026-10-05T12:30:00.000Z');
  await evidenceScreenshot(signals, { path: info.outputPath(`raw-signals-${order}-retained-desktop.png`) });
  await page.setViewportSize({ width: 390, height: 844 });
  await signals.locator('p').filter({ hasText: 'earthquakes:' }).first().evaluate(element => element.scrollIntoView({ block: 'start' }));
  await evidenceScreenshot(page, { path: info.outputPath(`raw-signals-${order}-retained-mobile-coverage.png`) });
  await page.setViewportSize({ width: 1280, height: 720 });
  const downloadCount = host.downloads.length;
  await frame.getByRole('button', { name: 'Evidence', exact: true }).click();
  const exported = await hostDownload(host, downloadCount);
  await writeFile(info.outputPath(`raw-signals-${order}-retained.md`), exported);
  expect(exported).toContain('Earthquakes: 1');
  expect(exported).toContain('these counts are not fresh');
  expect(exported).toContain('Snapshot time unknown');
  expect(exported).toContain('USGS, Natural Resources Canada (NRCan) and EMSC-CSEM');
  expect(exported).toContain('US State Dept');
  host.rawZero();
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await expect.poll(() => host.contexts.at(-1)?.signals?.outages).toBe(0);
  await expect(signals).not.toContainText('these counts are not fresh');
  await evidenceScreenshot(signals, { path: info.outputPath(`raw-signals-${order}-zero-desktop.png`) });
  host.rawDeny();
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await expect.poll(() => host.contexts.at(-1)?.signals?.earthquakes).toBeNull();
  await expect.poll(() => host.contexts.at(-1)?.signals?.militaryFlights).toBe(1);
  await evidenceScreenshot(signals, { path: info.outputPath(`raw-signals-${order}-denied-desktop.png`) });
  host.rawRecover();
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await expect.poll(() => host.contexts.at(-1)?.signals?.earthquakes).toBe(1);
  await page.setViewportSize({ width: 390, height: 844 });
  await evidenceScreenshot(signals, { path: info.outputPath(`raw-signals-${order}-mobile.png`) });
  const rawScope = signals.locator('p').filter({ hasText: 'earthquakes:' }).first();
  await rawScope.evaluate(element => element.scrollIntoView({ block: 'start' }));
  await evidenceScreenshot(page, { path: info.outputPath(`raw-signals-${order}-mobile-coverage.png`) });
  expect(await frame.locator('body').evaluate(body => body.scrollWidth <= window.innerWidth + 1)).toBe(true);
  expect(host.unmanaged).toEqual([]);
  await writeFile(info.outputPath('raw-signals-evidence.json'), JSON.stringify({ order, context: host.contexts.at(-1), initialCalls, rawCalls: host.calls.filter(call => call.arguments.section === 'signalsRaw').length, localTopicNavigationCalls: 0, calls: host.calls, proof: 'compiled opaque iframe, controlled observations; excludes native download, live auth, providers and source-time equality' }, null, 2));
  await host.action('select_country_view', { country_code: 'CN', topic: 'security', refresh: true });
  await expect.poll(() => host.contexts.at(-1)?.signals?.earthquakes).toBe(0);
  expect((host.contexts.at(-1) as any)?.signalCoverage.earthquakes.retained).toBe(false);
});

test('cached country resource loads the current compiled panel after its old assets are removed', async ({ page }, info) => {
  const fetchBefore = globalThis.fetch;
  let shell: string;
  try {
    globalThis.fetch = async () => new Response('<!doctype html><html><head></head><body><main id="countryRoot">Old country panel</main><script type="module" src="/plugin/assets/country-removed.js"></script></body></html>', { headers: { 'Content-Type': 'text/html' } });
    const response = await (await readCountryView(1, {})).json();
    shell = response.result.contents[0].text;
  } finally { globalThis.fetch = fetchBefore; }
  const requests: string[] = [];
  page.on('request', request => requests.push(request.url()));
  await page.route('**/plugin/country.html*', route => route.fulfill({ path: join(root, 'dist/plugin/country.html'), headers: { 'Access-Control-Allow-Origin': '*' } }));
  const host = await installCountryHost(page, false, undefined, true, {}, shell);
  const frame = page.frameLocator('iframe');
  await expect(frame.locator('.cdp-country-name')).toHaveText('United States', { timeout: 5000 });
  expect(requests.some(url => url.endsWith('/country-removed.js'))).toBe(false);
  await frame.getByRole('button', { name: 'Resources & infrastructure', exact: true }).click();
  const energy = frame.locator('[data-brief-section=energy]');
  await expect(energy).toContainText('1 pipeline');
  await energy.getByRole('button', { name: 'Controlled US Pipeline', exact: true }).click();
  await expect(frame.locator('[data-country-atlas-detail]')).toContainText('Controlled operator statement');
  await expect(frame.locator('[data-country-atlas-detail]')).toContainText('Controlled pipeline maintenance');
  await frame.getByRole('button', { name: 'Back to country', exact: true }).click();
  await frame.getByRole('button', { name: 'Overview', exact: true }).click();
  expect(host.admissions).toBe(1);
  await evidenceScreenshot(page, { path: info.outputPath('cached-country-current-build.png'), fullPage: true });
  await page.setViewportSize({ width: 430, height: 1200 });
  await expect(frame.locator('.cdp-country-name')).toHaveText('United States');
  await evidenceScreenshot(page, { path: info.outputPath('cached-country-current-build-mobile.png'), fullPage: true });
});

test('country military observations render under one allocation and survive an AIS outage', async ({ page }, info) => {
  const host = await installCountryHost(page);
  const frame = page.frameLocator('iframe');
  await frame.getByRole('button', { name: 'Security', exact: true }).click();
  const military = frame.locator('[data-brief-section=military]');
  await expect(military).toContainText('Flight counts include observations licensed');
  await expect(military).toContainText('military operations reports and known naval vessels from the relay sample of up to 1,500 candidates');
  const aisCalls = host.calls.filter(call => call.arguments.section === 'vessels');
  expect(aisCalls).toHaveLength(1);
  expect(aisCalls[0]?.arguments.arguments).toMatchObject({ ne_lat: 0, ne_lon: 0, sw_lat: 0, sw_lon: 0 });
  await expect(military.locator('.cdp-military-grid')).toContainText('Own Flights1');
  await expect(military.locator('.cdp-military-grid')).toContainText('Naval Vessels1');
  expect(host.admissions).toBe(1);
  expect(host.unmanaged).toEqual([]);
  await military.scrollIntoViewIfNeeded();
  await evidenceScreenshot(page, { path: info.outputPath('country-military-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await military.scrollIntoViewIfNeeded();
  await evidenceScreenshot(page, { path: info.outputPath('country-military-mobile.png'), fullPage: true });
  host.activityOutage();
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await expect(military.locator('.cdp-military-grid')).toContainText('Naval VesselsUnavailable');
  await expect(military.locator('.cdp-military-grid')).toContainText('Foreign PresenceUnknown');
  await expect(military).toContainText('Live AIS observations unavailable');
  await expect(military.locator('.cdp-military-grid')).toContainText('Own Flights1');
  await expect.poll(() => host.contexts.at(-1)?.sections.find(section => section.section === 'military')?.renderedText).toContain('Live AIS observations unavailable');
  expect(host.admissions).toBe(2);
  await military.scrollIntoViewIfNeeded();
  await evidenceScreenshot(page, { path: info.outputPath('country-military-outage-mobile.png'), fullPage: true });
  host.activityRecover();
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await expect(military.locator('.cdp-military-grid')).toContainText('Naval Vessels1');
  expect(host.admissions).toBe(3);
});

test('withheld AIS ship positions show vessel counts as unavailable, not zero, and keep AIS disruptions', async ({ page }, info) => {
  const host = await installCountryHost(page);
  host.withholdAis();
  const frame = page.frameLocator('iframe');
  await frame.getByRole('button', { name: 'Security', exact: true }).click();
  const military = frame.locator('[data-brief-section=military]');
  await expect(military).toContainText('Live ship positions are withheld on this connection');
  await expect(military).not.toContainText('relay sample of up to 1,500 candidates');
  await expect(military.locator('.cdp-military-grid')).toContainText('Naval VesselsUnavailable');
  await expect(military.locator('.cdp-military-grid')).not.toContainText('Naval Vessels0');
  await expect(military.locator('.cdp-military-grid')).toContainText('Own Flights1');
  await expect.poll(() => host.contexts.at(-1)?.signals?.militaryVessels).toBeNull();
  expect(host.unmanaged).toEqual([]);
  await military.scrollIntoViewIfNeeded();
  await evidenceScreenshot(page, { path: info.outputPath('country-military-ais-withheld-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await military.scrollIntoViewIfNeeded();
  await evidenceScreenshot(page, { path: info.outputPath('country-military-ais-withheld-mobile.png'), fullPage: true });
});

test('partial bootstrap coverage is visible and clears when the country recovers', async ({ page }, info) => {
  const host = await installCountryHost(page);
  const frame = page.frameLocator('iframe');
  await expect(frame.locator('[data-brief-section=facts]')).toContainText('Washington, D.C.');
  host.partial();
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await frame.getByRole('button', { name: 'Economy & trade', exact: true }).click();
  const economic = frame.locator('[data-brief-section=economic]');
  await expect(economic).toContainText('2.5%');
  await expect(economic).toContainText('Partial coverage. Unavailable data: growth and GDP');
  await expect(frame.locator('[data-brief-section=housing]')).toContainText('Partial coverage. Unavailable data: commercial property');
  await expect.poll(() => host.contexts.at(-1)?.sections.find(section => section.section === 'economic')?.coverage).toBe('partial');
  expect(host.contexts.at(-1)?.sections.find(section => section.section === 'economic')?.renderedText).toContain('Unavailable data: growth and GDP');
  await openExport(frame);
  const downloadCount = host.downloads.length;
  await frame.getByRole('button', { name: 'Download report HTML', exact: true }).click();
  const report = await hostDownload(host, downloadCount);
  expect(report).toContain('Unavailable data: growth and GDP');
  expect(report).toContain('Unavailable data: commercial property');
  await frame.getByRole('button', { name: '← Back to brief', exact: true }).click();
  await frame.getByRole('button', { name: 'Economy & trade', exact: true }).click();
  await economic.scrollIntoViewIfNeeded();
  await evidenceScreenshot(page, { path: info.outputPath('country-partial-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 1000 });
  await economic.locator('.cdp-section-coverage').evaluate(element => element.scrollIntoView({ block: 'center' }));
  await expect(economic.locator('.cdp-section-coverage')).toBeInViewport();
  await evidenceScreenshot(page, { path: info.outputPath('country-partial-mobile.png'), fullPage: true });
  host.complete();
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await expect(economic).toContainText('1.8%');
  await expect(economic.locator('.cdp-section-coverage')).toHaveCount(0);
  await expect(frame.locator('[data-brief-section=housing] .cdp-section-coverage')).toHaveCount(0);
});

test('built opaque country view uses the shared sections, host reads, sources and actual report output', async ({ page }, info) => {
  const host = await installCountryHost(page);
  const frame = page.frameLocator('iframe');
  await expect(frame.locator('.cdp-country-name')).toHaveText(/United States/);
  await expect(frame.locator('[data-brief-section=facts]')).toContainText('Washington, D.C.');
  await expect(frame.locator('#countryUsage')).toContainText('49 of 50 requests remaining');
  await expect(frame.locator('[data-brief-section=factors]')).toContainText('Production');
  // Named, not counted, so a new shared section fails with its name (activity arrived in #9739).
  await expect.poll(() => frame.locator('[data-brief-section]').evaluateAll(cards => cards.map(card => (card as HTMLElement).dataset.briefSection).sort())).toEqual([
    'activity', 'assessment', 'commodities', 'debt', 'demographics', 'economic', 'energy', 'factors', 'facts', 'flows', 'food', 'housing',
    'infrastructure', 'maritime', 'markets', 'military', 'news', 'products', 'sanctions', 'scenario', 'signals', 'tariffs', 'timeline', 'trade',
  ]);
  expect(await frame.locator('#deep-dive-content').evaluate(el => el.getBoundingClientRect().width)).toBeGreaterThan(1000);
  await frame.getByRole('button', { name: 'Resources & infrastructure', exact: true }).click();
  await expect(frame.locator('[data-brief-section=food]')).toContainText('2025/26');
  await expect(frame.locator('[data-brief-section=food]')).toContainText('25.0%');
  await frame.getByRole('button', { name: 'Economy & trade', exact: true }).click();
  await expect(frame.locator('[data-brief-section=economic]')).toContainText('2.5%');
  await expect(frame.locator('[data-brief-section=economic]')).toContainText('IMF WEO');
  await expect(frame.locator('[data-brief-section=housing]')).toContainText('156.4');
  await expect(frame.locator('[data-brief-section=housing]')).toContainText('2026-Q1');
  await frame.getByRole('button', { name: 'Security', exact: true }).click();
  await expect(frame.locator('[data-brief-section=military]')).toContainText('not authorized');
  await frame.getByRole('button', { name: 'Sources', exact: true }).click();
  await frame.getByRole('link', { name: /Controlled US source article/ }).click();
  await expect.poll(() => host.links).toContain('https://example.com/evidence');
  await frame.getByRole('button', { name: 'Overview', exact: true }).click();
  await expect.poll(() => host.contexts.at(-1)?.topic).toBe('overview');
  expect(host.contexts.at(-1)?.countryCode).toBe('US');
  expect(host.contexts.at(-1)?.sections.find(section => section.section === 'housing')?.renderedText).toContain('2026-Q1');
  await openExport(frame);
  await expect(frame.getByRole('button', { name: 'Download report HTML', exact: true })).toBeVisible();
  const downloadCount = host.downloads.length;
  await frame.getByRole('button', { name: 'Download report HTML', exact: true }).click();
  const report = await hostDownload(host, downloadCount);
  expect(report).toContain('Washington, D.C.');
  expect(report).toContain('2026-Q1');
  expect(report).toContain('Controlled US source article');
  await frame.getByRole('button', { name: '← Back to brief', exact: true }).click();
  await frame.getByRole('button', { name: 'Economy & trade', exact: true }).click();
  for (const [name, width, height] of [['desktop', 1280, 1000], ['mobile', 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await frame.locator('[data-brief-section=economic]').scrollIntoViewIfNeeded();
    await evidenceScreenshot(page, { path: info.outputPath(`country-plugin-${name}.png`), fullPage: true });
    await frame.locator('[data-brief-section=housing]').scrollIntoViewIfNeeded();
    await evidenceScreenshot(page, { path: info.outputPath(`country-housing-${name}.png`), fullPage: true });
    await expect.poll(() => frame.locator('body').evaluate(body => body.scrollWidth <= innerWidth + 1)).toBe(true);
  }
  expect(host.unmanaged).toEqual([]);
  expect(host.calls.some(call => call.name === 'get_country_brief_section')).toBe(true);
});

test('refresh keeps prior observations and delayed country work cannot repaint a new country', async ({ page }, info) => {
  const host = await installCountryHost(page);
  const frame = page.frameLocator('iframe');
  await expect(frame.locator('[data-brief-section=facts]')).toContainText('Washington, D.C.');
  await expect.poll(() => host.calls.filter(call => call.arguments.section === 'factors').length).toBe(1);
  const facts = frame.locator('[data-brief-section=facts]');
  const housing = frame.locator('[data-brief-section=housing]');
  await expect(housing).toContainText('156.4');
  await expect(housing).toContainText('2026-Q1');
  const original = await facts.getByText('Controlled facts observed 2026-10-01.', { exact: true }).elementHandle();
  const housingText = await housing.textContent();
  let previousNotice: Awaited<ReturnType<typeof facts.elementHandle>> | null = null;
  for (const failure of ['First', 'Second', 'Third']) {
    host.fail();
    await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
    const staleNotice = previousNotice;
    if (staleNotice) await expect.poll(() => staleNotice.evaluate(node => node.isConnected)).toBe(false);
    await expect(facts).toContainText('This section could not be loaded. Retry to refresh it.');
    await expect(facts, `${failure} failure preserves originals`).toContainText('Washington, D.C.');
    await expect(facts).toContainText('Controlled facts observed 2026-10-01.');
    expect(await original!.evaluate(node => node.isConnected)).toBe(true);
    await expect(facts.locator('.cdp-refresh-failure')).toHaveCount(1);
    await expect(facts.locator('[data-brief-state=unavailable]')).toHaveCount(1);
    await expect(facts).toHaveAttribute('data-load-state', 'unavailable');
    await expect(housing).toHaveText(housingText!);
    previousNotice = await facts.locator('.cdp-refresh-failure').elementHandle();
  }
  await frame.getByRole('button', { name: 'All sections', exact: true }).click();
  await expect(facts.getByText('Controlled facts observed 2026-10-01.', { exact: true })).toBeVisible();
  for (const [name, width, height] of [['desktop', 1280, 900], ['mobile', 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await evidenceScreenshot(facts, { path: info.outputPath(`facts-third-failure-${name}.png`) });
  }
  host.denyFacts();
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await expect(facts).toContainText('This section is not authorized by the current connection.');
  await expect(facts.locator('.cdp-pro-locked')).toHaveCount(1);
  await expect(facts).not.toContainText('Washington, D.C.');
  expect(await original!.evaluate(node => node.isConnected)).toBe(false);
  host.recover(); host.fail();
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await expect(facts).toContainText('This section could not be loaded. Retry to refresh it.');
  await expect(facts).not.toContainText('Washington, D.C.');
  await expect(facts.locator('.cdp-refresh-failure')).toHaveCount(0);
  host.recover();
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await expect(facts).toContainText('Washington, D.C.');
  await expect(facts.locator('.cdp-refresh-failure')).toHaveCount(0);
  await expect(facts.locator('[data-brief-state=unavailable]')).toHaveCount(0);
  expect(await original!.evaluate(node => node.isConnected)).toBe(false);
  await expect(housing).toHaveText(housingText!);
  await frame.getByRole('button', { name: 'All sections', exact: true }).click();
  await expect(facts.getByText('Controlled facts observed 2026-10-01.', { exact: true })).toBeVisible();
  for (const [name, width, height] of [['desktop', 1280, 900], ['mobile', 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await evidenceScreenshot(facts, { path: info.outputPath(`facts-recovered-${name}.png`) });
  }
  const coverageReads = host.calls.filter(call => call.name === 'get_country_coverage').length;
  host.delayCoverage();
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await expect.poll(() => host.calls.filter(call => call.name === 'get_country_coverage').length).toBe(coverageReads + 1);
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await expect.poll(() => host.cancelled).toContain('get_country_coverage');
  host.releaseCoverage();
  expect(host.calls.filter(call => call.name === 'get_country_brief')).toHaveLength(1);
  expect(host.admissions).toBe(9);
  await expect(frame.locator('#countryUsage')).toContainText('41 of 50 requests remaining');
  await frame.getByRole('button', { name: 'New AI assessment', exact: true }).click();
  await expect.poll(() => host.calls.filter(call => call.name === 'get_country_brief').length).toBe(2);
  host.recover();
  host.delay();
  host.delayAdmission();
  const beforeRefreshAdmissions = host.admissions;
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await frame.getByRole('textbox', { name: 'Country name or code' }).fill('Ukraine');
  host.releaseAdmission();
  await expect(frame.locator('#countryUsage')).toContainText(`${49 - beforeRefreshAdmissions} of 50 requests remaining`);
  await expect(frame.getByRole('textbox', { name: 'Country name or code' })).toHaveValue('Ukraine');
  await frame.getByRole('button', { name: 'Open country', exact: true }).click();
  await expect(frame.locator('.cdp-country-name')).toHaveText('Ukraine');
  host.release();
  await expect(frame.locator('[data-brief-section=facts]')).toContainText('Kyiv');
  await expect(frame.locator('[data-brief-section=facts]')).not.toContainText('Washington, D.C.');
  await expect.poll(() => host.contexts.at(-1)?.countryCode).toBe('UA');
  await frame.getByRole('textbox', { name: 'Country name or code' }).fill('United States');
  await frame.getByRole('button', { name: 'Open country', exact: true }).click();
  await expect(frame.locator('[data-brief-section=assessment]')).toContainText('Controlled US assessment');
  expect(host.calls.filter(call => call.name === 'get_country_brief')).toHaveLength(3);
  host.fail();
  await frame.getByRole('textbox', { name: 'Country name or code' }).fill('France');
  await frame.getByRole('button', { name: 'Open country', exact: true }).click();
  await expect(frame.locator('.cdp-country-name')).toHaveText('France');
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(facts).toContainText('This section could not be loaded. Retry to refresh it.');
    await expect(facts).not.toContainText('Controlled facts observed 2026-10-01.');
    await expect(facts.locator('.cdp-refresh-failure')).toHaveCount(0);
    await expect(facts).toHaveAttribute('data-load-state', 'unavailable');
    if (attempt === 0) {
      const missingNotice = await facts.locator('[data-brief-state=unavailable]').elementHandle();
      await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
      await expect.poll(() => missingNotice!.evaluate(node => node.isConnected)).toBe(false);
    }
  }
  expect(host.unmanaged).toEqual([]);
});

test('decision calculations and their JSON download use the authenticated host source', async ({ page }) => {
  const host = await installCountryHost(page);
  const frame = page.frameLocator('iframe');
  await expect(frame.locator('[data-brief-section=facts]')).toContainText('Washington, D.C.');
  await frame.locator('.cdp-more-actions > summary').click();
  await frame.getByRole('button', { name: 'Decision brief', exact: true }).click();
  const output = frame.getByRole('region', { name: 'Decision brief', exact: true });
  await output.getByRole('button', { name: 'Capture / refresh both' }).click();
  await expect(output.getByRole('status')).toContainText('Captured.');
  await expect(output.locator('.cdp-decision-paper')).toContainText('2026-05');
  const download = page.waitForEvent('download');
  await output.getByRole('button', { name: 'Download decision JSON', exact: true }).click();
  const file = await (await download).path();
  const saved = JSON.parse(await readFile(file!, 'utf8'));
  expect(saved.selection.countryCode).toBe('US');
  expect(JSON.stringify(saved)).toContain('2026-05');
  expect(host.calls.filter(call => call.arguments.section === 'scenario')).toHaveLength(2);
  expect(host.unmanaged).toEqual([]);
});


test('country navigation and repeated questions reuse reads and show a quota denial without losing observations', async ({ page }, info) => {
  const start = performance.now();
  const host = await installCountryHost(page, true);
  const frame = page.frameLocator('iframe');
  await expect(frame.locator('[data-brief-section=facts]')).toContainText('Washington, D.C.');
  await expect.poll(() => host.calls.filter(call => call.arguments.section === 'exposure').length).toBe(10);
  await expect.poll(() => host.contexts.at(-1)?.sections.filter(section => section.state === 'loading').length).toBe(0);
  await expect.poll(() => host.calls.filter(call => call.arguments.section === 'dependency').length).toBe(10);
  const initialMs = performance.now() - start;
  const initialReads = host.calls.length;
  await frame.getByRole('button', { name: 'Open country', exact: true }).click();
  await frame.getByRole('button', { name: 'Economy & trade', exact: true }).click();
  await frame.getByRole('button', { name: 'Resources & infrastructure', exact: true }).click();
  // Optional reads (reservoirs and the newer signal families) are outside the
  // sections' loading state and can still be arriving here. Switching topics
  // must reuse every read: nothing after this point may repeat an earlier call.
  // A late read may arrive once; its next occurrence counts as a repeat.
  const callKey = (call: HostCall) => JSON.stringify([call.name, call.arguments]);
  const repeatedAfter = (index: number, ignore: (call: HostCall) => boolean = () => false) => {
    const seen = new Set(host.calls.slice(0, index).map(callKey));
    return host.calls.slice(index).filter(call => {
      if (ignore(call)) return false;
      const key = callKey(call);
      if (seen.has(key)) return true;
      seen.add(key);
      return false;
    });
  };
  expect(repeatedAfter(initialReads)).toEqual([]);
  expect(host.admissions).toBe(1);
  expect(host.calls.filter(call => call.arguments.section === 'risk')).toHaveLength(1);
  expect(host.calls.filter(call => call.name !== 'open_country_brief').every(call => call.arguments.panel_request === 'US.controlled-admission-1')).toBe(true);
  await frame.getByRole('textbox', { name: 'Country name or code' }).fill('Ukraine');
  await frame.getByRole('button', { name: 'Open country', exact: true }).click();
  await expect(frame.locator('[data-brief-section=facts]')).toContainText('Kyiv');
  await expect.poll(() => host.contexts.at(-1)?.countryCode).toBe('UA');
  await expect.poll(() => host.contexts.at(-1)?.sections.filter(section => section.state === 'loading').length).toBe(0);
  const beforeReturn = host.calls.length;
  await frame.getByRole('textbox', { name: 'Country name or code' }).fill('United States');
  await frame.getByRole('button', { name: 'Open country', exact: true }).click();
  await expect(frame.locator('[data-brief-section=facts]')).toContainText('Washington, D.C.');
  await expect.poll(() => host.contexts.at(-1)?.countryCode).toBe('US');
  expect(host.admissions).toBe(2);
  const returnCalls = host.calls.length - beforeReturn;
  expect(host.calls.filter(call => call.arguments.section === 'facts')).toHaveLength(2);
  const beforeRefresh = host.calls.length;
  const beforeRefreshAdmissions = host.admissions;
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await expect.poll(() => host.admissions).toBe(beforeRefreshAdmissions + 1);
  await expect.poll(() => host.calls.filter(call => call.arguments.section === 'dependency').length).toBe(30);
  await expect.poll(() => host.contexts.at(-1)?.sections.filter(section => section.state === 'loading').length).toBe(0);
  const refreshRequest = `US.controlled-admission-${host.admissions}`;
  await expect(frame.locator('#countryUsage')).toContainText('47 of 50 requests remaining');
  host.quota();
  const beforeDenied = host.calls.length;
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await expect(frame.locator('#countryStatus')).toContainText('Daily MCP quota exceeded');
  await expect(frame.locator('#countryStatus')).toContainText('UTC midnight');
  await expect(frame.locator('[data-brief-section=facts]')).toContainText('Washington, D.C.');
  // The refresh before this one can still be finishing its optional reads,
  // which carry its admission. The denied refresh itself makes only the
  // admission call and no section read.
  expect(host.calls.slice(beforeDenied).filter(call => call.arguments.panel_request !== refreshRequest).map(call => call.name)).toEqual(['open_country_brief']);
  // A straggler is a first read; a section re-read under the old admission would repeat one.
  expect(repeatedAfter(beforeDenied, call => call.name === 'open_country_brief')).toEqual([]);
  const refreshCalls = host.calls.slice(beforeRefresh).filter(call => call.arguments.panel_request === refreshRequest).length + 1;
  await writeFile(info.outputPath('country-request-cost.json'), JSON.stringify({ measuredSurface: 'built opaque iframe, controlled host', initialHostCalls: initialReads, initialDailyUnits: 1, initialMs: Math.round(initialMs), repeatedCountryAndTopicsCalls: 0, navigationBackHostCalls: returnCalls, navigationBackDailyUnits: 0, refreshHostCalls: refreshCalls, refreshDailyUnits: 1, deniedRefreshSectionCalls: 0, deniedRefreshDailyUnits: 0 }, null, 2));
});

test('an open without a country shows the country picker and loads nothing until a country is chosen', async ({ page }) => {
  const host = await installCountryHost(page, false, undefined, false, {}, undefined, undefined, false, false, undefined, undefined, undefined, true);
  const frame = page.frameLocator('iframe');
  await expect(frame.locator('#countryStatus')).toContainText('Select a country to open its brief.');
  await page.waitForTimeout(500);
  expect(host.calls.map(call => call.name)).toEqual(['open_country_brief']);
  expect(host.admissions).toBe(0);
  // The picker keeps the topic the open asked for (economy) when the user then picks a country,
  // including after a rejected entry.
  await frame.locator('input[name="country"]').fill('Narnia');
  await frame.locator('#openCountry').click();
  await expect(frame.locator('#countryStatus')).toContainText('Use a recognized country name');
  await frame.locator('input[name="country"]').fill('US');
  await frame.locator('#openCountry').click();
  await expect.poll(() => host.admissions).toBe(1);
  expect(host.calls.filter(call => call.name === 'open_country_brief').at(-1)?.arguments).toMatchObject({ country_code: 'US', topic: 'economy' });
  await expect.poll(() => host.calls.some(call => call.name === 'get_country_brief_section')).toBe(true);
});

test('a country chosen during startup opens on the picker topic, which is then used up', async ({ page }) => {
  const host = await installCountryHost(page, false, undefined, false, {}, undefined, undefined, false, false, undefined, undefined, undefined, true, true);
  const frame = page.frameLocator('iframe');
  await expect.poll(() => host.calls.filter(call => call.name === 'open_country_brief').length).toBe(1);
  await page.waitForTimeout(300);
  await frame.locator('input[name="country"]').fill('US');
  await frame.locator('#openCountry').click();
  await page.waitForTimeout(300);
  expect(host.admissions).toBe(0);
  host.releaseTranslations();
  await expect.poll(() => host.admissions).toBe(1);
  expect(host.calls.filter(call => call.name === 'open_country_brief').at(-1)?.arguments).toMatchObject({ country_code: 'US', topic: 'economy' });
  // The queued open used the picker topic, so the next choice opens on the default topic.
  await frame.locator('input[name="country"]').fill('FR');
  await frame.locator('#openCountry').click();
  await expect.poll(() => host.calls.filter(call => call.name === 'open_country_brief').at(-1)?.arguments?.country_code).toBe('FR');
  expect(host.calls.filter(call => call.name === 'open_country_brief').at(-1)?.arguments).toMatchObject({ country_code: 'FR', topic: 'overview' });
});

test('a countryless host result cancels a country open that is still waiting for admission', async ({ page }) => {
  const host = await installCountryHost(page, false, undefined, false, {}, undefined, undefined, false, false, undefined, undefined, undefined, true);
  const frame = page.frameLocator('iframe');
  await expect(frame.locator('#countryStatus')).toContainText('Select a country to open its brief.');
  host.delayAdmission();
  await frame.locator('input[name="country"]').fill('US');
  await frame.locator('#openCountry').click();
  await expect.poll(() => host.calls.filter(call => call.name === 'open_country_brief').length).toBe(2);
  // The host opens the view again without a country while US admission is pending.
  await page.evaluate(() => document.querySelector('iframe')!.contentWindow!.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { structuredContent: { topic: 'security' } } }, '*'));
  await page.waitForTimeout(200);
  host.releaseAdmission();
  await page.waitForTimeout(800);
  expect(host.calls.some(call => call.name === 'get_country_brief_section')).toBe(false);
});

test('an initial host open denial displays its reason without section loads', async ({ page }) => {
  const host = await installCountryHost(page, false, 'Daily MCP quota exceeded (50 requests/day). Resets at next UTC midnight.');
  const frame = page.frameLocator('iframe');
  await expect(frame.locator('#countryStatus')).toContainText('Daily MCP quota exceeded');
  await expect(frame.locator('#countryStatus')).toContainText('UTC midnight');
  await expect(frame.locator('#countryUsage')).toBeHidden();
  expect(host.calls.map(call => call.name)).toEqual(['open_country_brief']);
});


test('Atlas counts open original asset details, evidence and timeline under one country allocation', async ({ page }, info) => {
  const host = await installCountryHost(page, false, undefined, true);
  const frame = page.frameLocator('iframe');
  await frame.getByRole('button', { name: 'Resources & infrastructure', exact: true }).click();
  const energy = frame.locator('[data-brief-section=energy]');
  await expect(energy).toContainText('Pipelines touching US');
  await expect(energy).toContainText('1 pipeline');
  await expect(energy).toContainText('1 facility');
  await expect(energy).toContainText('1 confirmed');
  await expect(energy).not.toContainText('Other country pipeline');
  await expect(energy.getByRole('button', { name: 'diesel — Controlled active shortage', exact: true })).toHaveCount(1);
  await energy.scrollIntoViewIfNeeded();
  await evidenceScreenshot(page, { path: info.outputPath('atlas-counts-desktop.png'), fullPage: true });
  await energy.getByRole('button', { name: 'Controlled US Pipeline', exact: true }).click();
  const output = frame.locator('[data-country-atlas-detail]');
  await expect(output).toContainText('Controlled operator statement');
  await expect(output).toContainText('Controlled pipeline maintenance');
  await expect(output).toContainText('12.0 bcm/yr');
  await expect.poll(() => output.locator('.pp-drawer').evaluate(el => el.clientHeight >= el.scrollHeight - 1 && el.clientHeight > 250)).toBe(true);
  await output.locator('.pp-drawer').scrollIntoViewIfNeeded();
  await evidenceScreenshot(page, { path: info.outputPath('atlas-pipeline-desktop.png'), fullPage: true });
  await output.getByRole('link', { name: '2026-10-01', exact: true }).click();
  await expect.poll(() => host.links).toContain('https://example.com/pipeline-source');
  await expect.poll(() => host.contexts.at(-1)).toMatchObject({ selectedAtlasAsset: { type: 'pipeline', id: 'us-pipeline', renderedText: expect.stringContaining('Controlled operator statement') } });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => output.locator('.pp-drawer').evaluate(el => el.clientHeight >= el.scrollHeight - 1 && el.clientHeight > 250)).toBe(true);
  await output.locator('.pp-drawer').scrollIntoViewIfNeeded();
  await evidenceScreenshot(page, { path: info.outputPath('atlas-pipeline-mobile.png'), fullPage: true });
  await expect.poll(() => frame.locator('body').evaluate(body => body.scrollWidth <= innerWidth + 1)).toBe(true);
  await frame.getByRole('button', { name: 'Back to country', exact: true }).click();
  await energy.getByRole('button', { name: 'Controlled US Storage', exact: true }).click();
  await expect(output).toContainText('Controlled storage statement');
  await expect(output).toContainText('12 Mb');
  await expect.poll(() => output.locator('.sf-drawer').evaluate(el => el.clientHeight >= el.scrollHeight - 1)).toBe(true);
  await evidenceScreenshot(page, { path: info.outputPath('atlas-storage-mobile.png'), fullPage: true });
  await frame.getByRole('button', { name: 'Back to country', exact: true }).click();
  await energy.getByRole('button', { name: 'diesel — Controlled active shortage', exact: true }).click();
  await expect(output).toContainText('Controlled shortage source');
  await expect.poll(() => output.locator('.fs-drawer').evaluate(el => el.clientHeight >= el.scrollHeight - 1)).toBe(true);
  await evidenceScreenshot(page, { path: info.outputPath('atlas-shortage-mobile.png'), fullPage: true });
  await frame.getByRole('button', { name: 'Back to country', exact: true }).click();
  expect(host.admissions).toBe(1);
  expect(host.unmanaged).toEqual([]);
  expect(host.calls.filter(call => String(call.arguments.section).endsWith('Detail')).every(call => (call.arguments.arguments as Record<string, unknown>).country_code === 'US')).toBe(true);
  host.denyAtlas();
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await expect(energy).toContainText('Storage Atlas data is not authorized by this connection');
  await expect(energy).toContainText('Controlled US Pipeline');
  await energy.scrollIntoViewIfNeeded();
  await evidenceScreenshot(page, { path: info.outputPath('atlas-denial-mobile.png'), fullPage: true });
});


test('Atlas remains usable when energy metrics and disruption timelines fail and partial coverage is explicit', async ({ page }) => {
  const host = await installCountryHost(page, false, undefined, true);
  const frame = page.frameLocator('iframe');
  await frame.getByRole('button', { name: 'Resources & infrastructure', exact: true }).click();
  const energy = frame.locator('[data-brief-section=energy]');
  await expect(energy).toContainText('Controlled US Pipeline');
  host.failEnergy(); host.failDisruptions(); host.partialAtlas();
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await expect(energy).toContainText('This section could not be loaded');
  await expect(energy).toContainText('Pipeline Atlas coverage is partial');
  await energy.getByRole('button', { name: 'Controlled US Pipeline', exact: true }).click();
  const output = frame.locator('[data-country-atlas-detail]');
  await expect(output).toContainText('Controlled operator statement');
  await expect(output).toContainText('Disruption timeline unavailable');
  await expect(output).not.toContainText('No disruption events on file');
  await frame.getByRole('button', { name: 'Back to country', exact: true }).click();
  host.denyAtlas();
  await energy.getByRole('button', { name: 'Controlled US Storage', exact: true }).click();
  await expect(output).toContainText('Controlled Atlas connection lacks access');
  expect(host.unmanaged).toEqual([]);
  expect(host.admissions).toBe(2);
});


test('agent Atlas actions share country scope and country changes cancel pending details', async ({ page }) => {
  const host = await installCountryHost(page, false, undefined, true);
  const frame = page.frameLocator('iframe');
  await frame.getByRole('button', { name: 'Resources & infrastructure', exact: true }).click();
  await expect(frame.locator('[data-brief-section=energy]')).toContainText('Controlled US Pipeline');
  expect(await host.action('open_country_atlas_asset', { type: 'pipeline', id: 'cn-pipeline' })).toMatchObject({ isError: true });
  expect(await host.action('open_country_atlas_asset', { type: 'pipeline', id: 'us-pipeline', extra: true })).toMatchObject({ isError: true });
  const opened = await host.action('open_country_atlas_asset', { type: 'pipeline', id: 'us-pipeline' });
  expect(opened).toMatchObject({ structuredContent: { selectedAtlasAsset: { type: 'pipeline', id: 'us-pipeline', renderedText: expect.stringContaining('Controlled operator statement') } } });
  await expect(frame.locator('[data-country-atlas-detail]')).toContainText('Controlled operator statement');
  await frame.getByRole('button', { name: 'Back to country', exact: true }).click();
  host.delayAtlasDetail();
  await frame.getByRole('button', { name: 'Controlled US Storage', exact: true }).click();
  await expect(frame.locator('[data-country-atlas-detail]')).toContainText('Loading');
  await host.action('select_country_view', { country_code: 'CN', topic: 'resources' });
  await expect.poll(() => host.cancelled).toContain('get_country_brief_section');
  host.releaseAtlasDetail();
  await expect(frame.locator('[data-country-atlas-detail]')).toHaveCount(0);
  await expect.poll(() => host.contexts.at(-1)).toMatchObject({ countryCode: 'CN', selectedAtlasAsset: null });
  expect(host.admissions).toBe(2);
  expect(host.unmanaged).toEqual([]);
});


test('initial energy failure does not block Atlas and delayed timelines do not block asset evidence', async ({ page }) => {
  const host = await installCountryHost(page, false, undefined, true, { energy: true, timeline: true });
  const frame = page.frameLocator('iframe');
  await frame.getByRole('button', { name: 'Resources & infrastructure', exact: true }).click();
  const energy = frame.locator('[data-brief-section=energy]');
  await expect(energy).toContainText('This section could not be loaded');
  await energy.getByRole('button', { name: 'Controlled US Pipeline', exact: true }).click();
  const output = frame.locator('[data-country-atlas-detail]');
  await expect(output).toContainText('12.0 bcm/yr');
  await expect(output).toContainText('Controlled operator statement');
  await expect(output).toContainText('Loading disruption timeline');
  host.releaseDisruptions();
  await expect(output).toContainText('Controlled pipeline maintenance');
  expect(host.admissions).toBe(1);
});


test('transient Atlas failure preserves same-country rows and detail actions while denial clears them', async ({ page }, info) => {
  const host = await installCountryHost(page, false, undefined, true);
  const frame = page.frameLocator('iframe');
  await frame.getByRole('button', { name: 'Resources & infrastructure', exact: true }).click();
  const energy = frame.locator('[data-brief-section=energy]');
  await expect(energy).toContainText('Controlled US Storage');
  host.failAtlas();
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await expect(energy).toContainText('Storage Atlas data unavailable. Previously loaded Atlas observations remain visible.');
  await energy.scrollIntoViewIfNeeded();
  await evidenceScreenshot(page, { path: info.outputPath('atlas-retained-desktop.png'), fullPage: true });
  await energy.getByRole('button', { name: 'Controlled US Storage', exact: true }).click();
  await expect(frame.locator('[data-country-atlas-detail]')).toContainText('12 Mb');
  await frame.getByRole('button', { name: 'Back to country', exact: true }).click();
  host.recoverAtlas(); host.denyAtlas();
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await expect(energy).toContainText('Storage Atlas data is not authorized');
  await expect(energy.getByRole('button', { name: 'Controlled US Storage', exact: true })).toHaveCount(0);
  expect(host.admissions).toBe(3);
});


test('built country defense view and report preserve independent producer clocks', async ({ page }, info) => {
  const host = await installCountryHost(page, false, undefined, false, {}, undefined, undefined, false, true);
  const frame = page.frameLocator('iframe');
  await frame.getByRole('button', { name: 'Security', exact: true }).click();
  const military = frame.locator('[data-brief-section=military]');
  await expect(military).toContainText('World Bank snapshot assembled 2026-10-02T06:00:00.000Z');
  await expect(military).toContainText('SIPRI (US) snapshot assembled 2026-10-01T05:00:00.000Z');
  await expect(military).toContainText('Supplier data retained');
  await expect(military).toContainText('Mapped coverage');
  await expect(military).not.toContainText('2026-10-05T07:00:00.000Z');
  // Flights and vessels are a separate producer. When they land, the military
  // body is rebuilt, defense mount included, so the nodes the loop scrolls to
  // are replaced. Wait for that render first.
  await expect(military).toContainText('Own Flights');
  for (const [name, width, height] of [['desktop', 1280, 1000], ['mobile', 390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await military.getByText('World Bank snapshot assembled 2026-10-02T06:00:00.000Z', { exact: true }).scrollIntoViewIfNeeded();
    await expect(military.getByText('SIPRI (US) snapshot assembled 2026-10-01T05:00:00.000Z', { exact: true })).toBeInViewport();
    await expect.poll(() => frame.locator('body').evaluate(body => body.scrollWidth <= innerWidth + 1)).toBe(true);
    await evidenceScreenshot(page, { path: info.outputPath(`defense-clocks-${name}.png`), fullPage: true });
  }
  await openExport(frame);
  const report = frame.locator('.cdp-output-paper');
  await expect(report).toContainText('World Bank snapshot assembled 2026-10-02T06:00:00.000Z');
  await expect(report).toContainText('SIPRI (US) snapshot assembled 2026-10-01T05:00:00.000Z');
  await expect(report).toContainText('Supplier data retained');
  await expect(report).not.toContainText('2026-10-05T07:00:00.000Z');
  await report.getByText('World Bank snapshot assembled 2026-10-02T06:00:00.000Z', { exact: true }).scrollIntoViewIfNeeded();
  await expect(report.getByText('SIPRI (US) snapshot assembled 2026-10-01T05:00:00.000Z', { exact: true })).toBeInViewport();
  await evidenceScreenshot(page, { path: info.outputPath('defense-clocks-report-mobile.png'), fullPage: true });
  expect(host.unmanaged).toEqual([]);
});


test('controlled whole-empty Timeline survives partial failure and recovery', async ({ page }, info) => {
  const recovery: RecoveryFixture = { coverage: 'empty', shortages: 'populated', suppliers: false };
  const host = await installCountryHost(page, false, undefined, true, {}, undefined, undefined, false, false, undefined, undefined, recovery);
  const frame = page.frameLocator('iframe');
  await frame.getByRole('button', { name: 'All sections', exact: true }).click();
  const timeline = frame.locator('[data-brief-section=timeline]');
  const facts = frame.locator('[data-brief-section=facts]');
  await expect(timeline).toContainText('events: empty');
  await expect(timeline.locator('svg text').filter({ hasText: 'No events in 7 days' })).toHaveCount(4);
  await expect(timeline.locator('circle')).toHaveCount(0);
  for (let attempt = 0; attempt < 3; attempt++) {
    recovery.coverage = 'unavailable';
    const previousNotice = attempt > 0 ? await timeline.locator('.cdp-refresh-failure').elementHandle() : null;
    await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
    if (previousNotice) {
      await expect.poll(() => previousNotice.evaluate(node => node.isConnected)).toBe(false);
      await previousNotice.dispose();
    }
    await expect(timeline).toContainText('Country timeline sources are unavailable.');
    await expect(timeline).toContainText('events: empty');
    await expect(timeline.locator('.cdp-refresh-failure')).toHaveCount(1);
    await expect(facts).toContainText('Washington, D.C.');
  }
  await evidenceScreenshot(timeline, { path: info.outputPath('whole-empty-retained.png') });
  recovery.coverage = 'empty';
  await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
  await expect(timeline.locator('.cdp-refresh-failure')).toHaveCount(0);
  await expect(timeline.locator('svg text').filter({ hasText: 'No events in 7 days' })).toHaveCount(4);
  await expect(timeline.locator('circle')).toHaveCount(0);
  await evidenceScreenshot(timeline, { path: info.outputPath('whole-empty-recovered.png') });
  expect(host.unmanaged).toEqual([]);
});

test('controlled affected supplier names the modeled safe alternative', async ({ page }, info) => {
  const recovery: RecoveryFixture = { coverage: 'empty', shortages: 'populated', suppliers: true };
  const host = await installCountryHost(page, false, undefined, true, {}, undefined, undefined, false, false, undefined, undefined, recovery);
  const frame = page.frameLocator('iframe');
  await expect(frame.locator('[data-brief-section=facts]')).toContainText('Washington, D.C.');
  await frame.getByRole('textbox', { name: 'Country name or code' }).fill('Germany');
  await frame.getByRole('button', { name: 'Open country', exact: true }).click();
  await expect(frame.locator('.cdp-country-name')).toHaveText('Germany');
  await frame.getByRole('button', { name: 'Economy & trade', exact: true }).click();
  const products = frame.locator('[data-brief-section=products]');
  await expect(products.locator('.cdp-risk-critical')).toHaveCount(1);
  await expect(products.locator('.cdp-risk-safe')).toHaveCount(1);
  await expect(products).toContainText('imports from CN (60%) transit');
  await expect(products).toContainText('disruption 85/100');
  await expect(products).toContainText('US supplies 40% via routes avoiding this chokepoint.');
  await expect(products).toContainText('Omitted suppliers: 0');
  await evidenceScreenshot(products, { path: info.outputPath('affected-safe-suppliers.png') });
  expect(host.unmanaged).toEqual([]);
});

test('controlled shortages distinguish empty, unavailable, retained, denial and recovery', async ({ page }, info) => {
  const recovery: RecoveryFixture = { coverage: 'empty', shortages: 'empty', suppliers: false };
  const host = await installCountryHost(page, false, undefined, true, {}, undefined, undefined, false, false, undefined, undefined, recovery);
  const frame = page.frameLocator('iframe');
  await frame.getByRole('button', { name: 'Resources & infrastructure', exact: true }).click();
  const energy = frame.locator('[data-brief-section=energy]');
  const refresh = async () => {
    const previousPipeline = await energy.getByText('Controlled US Pipeline', { exact: true }).elementHandle();
    expect(previousPipeline).not.toBeNull();
    await frame.getByRole('button', { name: 'Refresh country', exact: true }).click();
    await expect.poll(() => previousPipeline!.evaluate(node => node.isConnected)).toBe(false);
    await previousPipeline!.dispose();
    await expect(energy).toContainText('Controlled US Pipeline');
  };
  await expect(energy).toContainText('No active fuel shortages in US in the loaded registry.');
  await expect(energy).toContainText('Controlled US Pipeline');
  recovery.shortages = 'upstream-unavailable';
  await refresh();
  await expect(energy).toContainText('Fuel shortage Atlas data unavailable. Previously loaded Atlas observations remain visible.');
  await expect(energy).toContainText('No active fuel shortages in US in the loaded registry.');
  recovery.shortages = 'populated';
  await refresh();
  await expect(energy).toContainText('Controlled active shortage');
  await expect(energy).not.toContainText('No active fuel shortages');
  for (let attempt = 0; attempt < 3; attempt++) {
    recovery.shortages = 'unavailable';
    await refresh();
    await expect(energy).toContainText('Fuel shortage Atlas data unavailable. Previously loaded Atlas observations remain visible.');
    await expect(energy).toContainText('Controlled active shortage');
    await expect(energy).toContainText('Controlled US Pipeline');
    await expect(energy.getByText('Fuel shortage Atlas data unavailable. Previously loaded Atlas observations remain visible.', { exact: true })).toHaveCount(1);
  }
  recovery.shortages = 'locked';
  await refresh();
  await expect(energy).toContainText('Fuel shortage Atlas data is not authorized');
  await expect.poll(() => host.contexts.at(-1)?.sections.find(section => section.section === 'energy')?.renderedText).toContain('Fuel shortage Atlas data is not authorized');
  expect(host.contexts.at(-1)?.sections.find(section => section.section === 'energy')?.renderedText).not.toContain('Controlled active shortage');
  await expect(energy).not.toContainText('Controlled active shortage');
  await expect(energy).not.toContainText('No active fuel shortages');
  await expect(energy).toContainText('Controlled US Pipeline');
  recovery.shortages = 'unavailable';
  await refresh();
  await expect(energy).toContainText('Fuel shortage Atlas data unavailable. Other loaded observations remain visible.');
  await expect(energy).not.toContainText('Controlled active shortage');
  await expect(energy).not.toContainText('No active fuel shortages');
  await evidenceScreenshot(energy, { path: info.outputPath('shortage-unavailable-after-denial.png') });
  recovery.shortages = 'upstream-unavailable';
  await refresh();
  await expect(energy).toContainText('Fuel shortage Atlas data unavailable. Other loaded observations remain visible.');
  await expect(energy).not.toContainText('No active fuel shortages');
  recovery.shortages = 'empty-registry';
  await refresh();
  await expect(energy).toContainText('No active fuel shortages in US in the loaded registry.');
  await expect(energy).not.toContainText('Atlas data unavailable');
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    await evidenceScreenshot(energy, { path: info.outputPath(`shortage-empty-recovered-${width}.png`) });
    await expect.poll(() => frame.locator('body').evaluate(body => body.scrollWidth <= innerWidth + 1)).toBe(true);
  }
  expect(host.unmanaged).toEqual([]);
});

test.describe('country view display modes', () => {
  test.afterEach(() => { displayHostContext = undefined; callOnInitialized = undefined; });

  test('a view tool call sent as soon as the view reports initialized waits for startup and opens the country', async ({ page }) => {
    callOnInitialized = { name: 'select_country_view', arguments: { country_code: 'FR', topic: 'overview' } };
    await installCountryHost(page);
    const frame = page.frameLocator('iframe');
    await expect.poll(() => page.evaluate(() => (window as unknown as { earlyCallResult?: unknown }).earlyCallResult), { timeout: 20_000 }).toBeTruthy();
    const result = await page.evaluate(() => (window as unknown as { earlyCallResult: { isError?: boolean; structuredContent?: Record<string, unknown> } }).earlyCallResult);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent?.state).not.toBe('connecting');
    await expect(frame.locator('.cdp-country-name')).toHaveText(/France/);
  });

  const setHostContext = (page: Page, context: Record<string, unknown>, frameSize?: { width: number; height: number }) => page.evaluate(({ context, frameSize }) => {
    const frame = document.querySelector('iframe')!;
    if (frameSize) { frame.style.width = `${frameSize.width}px`; frame.style.height = `${frameSize.height}px`; }
    frame.contentWindow!.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: context }, '*');
  }, { context, frameSize });

  test('a host without fullscreen gets no expand button and content-height sizing', async ({ page }) => {
    displayHostContext = { displayMode: 'inline', availableDisplayModes: ['inline'] };
    const host = await installCountryHost(page);
    const frame = page.frameLocator('iframe');
    await expect(frame.locator('.cdp-country-name')).toHaveText(/United States/);
    await expect(frame.getByRole('button', { name: 'Expand' })).toBeHidden();
    await expect.poll(() => host.hostEvents.filter(event => event.method === 'ui/notifications/size-changed').length).toBeGreaterThan(0);
  });

  test('the handshake finishes before the first country data request', async ({ page }) => {
    const host = await installCountryHost(page);
    const frame = page.frameLocator('iframe');
    await expect(frame.locator('[data-brief-section=facts]')).toContainText('Washington, D.C.');
    const initialized = host.hostEvents.findIndex(event => event.method === 'ui/notifications/initialized');
    const firstViewRead = host.hostEvents.findIndex(event => event.method === 'tools/call' && event.name !== 'open_country_brief');
    expect(initialized).toBeGreaterThanOrEqual(0);
    expect(firstViewRead).toBeGreaterThan(initialized);
  });

  for (const size of [{ width: 380, height: 700 }, { width: 1200, height: 800 }]) {
    test(`fullscreen at ${size.width} by ${size.height} fills the container and scrolls inside it`, async ({ page }, info) => {
      displayHostContext = { displayMode: 'inline', availableDisplayModes: ['inline', 'fullscreen'] };
      await installCountryHost(page);
      const frame = page.frameLocator('iframe');
      await expect(frame.locator('[data-brief-section=facts]')).toContainText('Washington, D.C.');
      await expect(frame.getByRole('button', { name: 'Expand' })).toBeVisible();
      await page.setViewportSize({ width: Math.max(size.width + 40, 420), height: size.height + 200 });
      await setHostContext(page, { displayMode: 'fullscreen', containerDimensions: size }, size);
      const body = frame.locator('body');
      await expect(body).toHaveAttribute('data-wm-fill', '');
      await expect(frame.getByRole('button', { name: 'Expand' })).toBeHidden();
      await expect.poll(() => body.evaluate(element => element.getBoundingClientRect().height)).toBe(size.height);
      expect(await body.evaluate(element => element.scrollHeight <= element.clientHeight + 1 && element.scrollWidth <= element.clientWidth + 1)).toBe(true);
      expect(await frame.locator('#country-deep-dive-panel').evaluate(panel => [...panel.querySelectorAll('*')].some(element => /(auto|scroll)/.test(getComputedStyle(element).overflowY) && element.scrollHeight > element.clientHeight + 1))).toBe(true);
      const panel = await frame.locator('#country-deep-dive-panel').evaluate(element => { const box = element.getBoundingClientRect(); return { width: box.width, bottom: box.bottom, left: box.left, right: window.innerWidth - box.right }; });
      expect(panel.width).toBeLessThanOrEqual(960);
      expect(panel.bottom).toBeLessThanOrEqual(size.height + 1);
      if (size.width > 960) expect(Math.abs(panel.left - panel.right)).toBeLessThanOrEqual(1);
      await evidenceScreenshot(page, { path: info.outputPath(`country-fullscreen-${size.width}.png`) });
    });
  }

  test('in-view tools carry titles with unchanged names, descriptions and schemas', async ({ page }) => {
    await installCountryHost(page);
    const frame = page.frameLocator('iframe');
    await expect(frame.locator('.cdp-country-name')).toHaveText(/United States/);
    const tools = await page.evaluate(() => new Promise<Array<{ name: string; title?: string; description: string; inputSchema: Record<string, unknown> }>>(resolve => {
      const view = document.querySelector('iframe')!.contentWindow!;
      const listener = (event: MessageEvent) => {
        if (event.source !== view || event.data?.id !== 'list-1') return;
        window.removeEventListener('message', listener);
        resolve(event.data.result.tools);
      };
      window.addEventListener('message', listener);
      view.postMessage({ jsonrpc: '2.0', id: 'list-1', method: 'tools/list', params: {} }, '*');
    }));
    expect(tools.map(tool => [tool.name, tool.title])).toEqual([['select_country_view', 'Change the country or topic'], ['open_country_atlas_asset', 'Open a country energy asset']]);
    expect(tools[0]!.description).toBe('Change the country or topic in this rendered country brief. Returns the applied country, topic and section states.');
    expect(tools[1]!.description).toBe('Open a loaded pipeline, storage facility or active fuel shortage detail in the current country view. Returns the displayed details and sources.');
    expect(tools[0]!.inputSchema.required).toEqual(['country_code']);
    expect(tools[1]!.inputSchema).toEqual({ type: 'object', additionalProperties: false, properties: { type: { type: 'string', enum: ['pipeline', 'storage', 'shortage'] }, id: { type: 'string' } }, required: ['type', 'id'] });
    for (const tool of tools) expect(tool.description.split('\n')[0]!.length).toBeLessThanOrEqual(200);
  });
});
