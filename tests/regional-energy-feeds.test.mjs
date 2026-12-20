import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import tls, { rootCertificates } from 'node:tls';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { regionalEnergyBackoff, orderRegionalEnergySections, REGIONAL_ENERGY_LEAD_GROUP_SIZE } from '../scripts/_regional-energy-order.mjs';
import { claimBundleTurn, acknowledgeBundleTurn } from '../scripts/_bundle-turn.mjs';
import { extractBundleSections } from './helpers/bundle-section-parser.mjs';
import { sectionWorstCaseMs, BUNDLE_PREFLIGHT_HEADROOM_MS } from '../scripts/_bundle-runner.mjs';
import { fetchRegionalEnergyFeed, regionalEnergySeedOptions } from '../scripts/_regional-energy-source.mjs';
import feeds from '../scripts/shared/regional-energy-feeds.json' with { type: 'json' };
import { __testing__ as health } from '../api/health.js';
import { assessContentAge } from '../api/_content-age.js';
import {
  parsePgcb, parseNiso, parseCammesa, parseEskom, parseOns,
  parseAnpTrade, parseAnpPriceRows, parsePetrobangla, parseGse,
  discoverEskomCsv, discoverGsePdf, discoverPetrobanglaPdf,
  buildFeedSnapshot,
} from '../scripts/lib/regional-energy-feeds.mjs';

const fixture = name => readFileSync(new URL(`./fixtures/regional-energy/${name}`, import.meta.url), 'utf8');
const json = name => JSON.parse(fixture(name));
const point = (rows, metric) => rows.find(r => r.metric === metric);
const BATCH_2 = new Set(['evn', 'korem', 'coes', 'iccc', 'fccc', 'mem']);
const BATCH_3 = new Set(['qatarenergy', 'erb', 'npa', 'sonabhy', 'zera', 'doe', 'anptl', 'creg', 'ursea', 'ems', 'nosbih', 'mepso']);
const OWNER_ISSUE = { fuelwatch: 10838, oil111: 10113, osinergmin: 11559, eppo: 12061, anre: 12569 };
// Parked feeds keep their parser and tests but have no bundle section or health entry.
const liveFeeds = feeds.filter(feed => !feed.parkedIssue);
const parkedFeeds = feeds.filter(feed => feed.parkedIssue);

describe('regional energy source observations', () => {
  it('rejects large unterminated HTML without blocking the worker', () => {
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { parsePgcb, parseNiso, discoverPetrobanglaPdf } from './scripts/lib/regional-energy-feeds.mjs';
      for (const token of ['<!--', '<', '<table>', '<tr>', '<td>', '<span id="MainContent_lblCurrentDay">']) {
        const html = token.repeat(Math.ceil(1_000_000 / token.length));
        for (const parse of [parsePgcb, parseNiso, discoverPetrobanglaPdf]) assert.throws(() => parse(html));
      }
      assert.throws(() => parsePgcb('<table>Generation(MW)' + 'Gas'.repeat(350_000) + '</table>'));
    `], { cwd: new URL('../', import.meta.url), timeout: 5000 });
  });

  it('runs every regional feed in its own service and gives each a lead turn after persistent timeouts', () => {
    const source = readFileSync(new URL('../scripts/seed-bundle-regional-energy.mjs', import.meta.url), 'utf8');
    const sections = extractBundleSections(source).map(section => ({ ...section, timeoutMs: Number(section.timeoutMsExpr.replaceAll('_', '')) }));
    assert.deepEqual(sections.map(section => section.label), liveFeeds.map(feed => `Regional-Energy-${feed.id}`));
    assert.deepEqual(parkedFeeds.map(feed => [feed.id, feed.parkedIssue]), [['searg', 11154]]);
    for (const feed of liveFeeds) {
      const section = sections.find(s => s.label === `Regional-Energy-${feed.id}`);
      assert.equal(section.script, feed.script);
      assert.equal(Number(section.intervalMsExpr), feed.intervalMin * 60_000);
    }
    assert.match(source, /maxBundleMs: 570_000/);
    assert.match(source, /prefetchFreshness: true/);
    assert.match(source, /claimBundleTurn\('regional-energy'\)/);
    assert.match(source, /onTerminalComplete:[\s\S]*acknowledgeBundleTurn\('regional-energy', claim\)/);

    const energy = readFileSync(new URL('../scripts/seed-bundle-energy-sources.mjs', import.meta.url), 'utf8');
    assert.doesNotMatch(energy, /Regional-Energy-|seed-regional-energy-/, 'regional feeds must not ride the daily energy-sources bundle');
    const registry = JSON.parse(readFileSync(new URL('../scripts/railway-services.json', import.meta.url), 'utf8'));
    const service = registry.find(entry => entry.service === 'seed-bundle-regional-energy');
    assert.equal(service?.entry, 'scripts/seed-bundle-regional-energy.mjs');
    assert.equal(service.cronSchedule, '*/15 * * * *');
    assert.equal(registry.find(entry => entry.service === 'seed-bundle-energy-sources').cronSchedule, undefined);
    for (const feed of liveFeeds) assert.ok(service.watchPatterns.includes(`scripts/${feed.script}`));
    for (const feed of parkedFeeds) assert.ok(!service.watchPatterns.includes(`scripts/${feed.script}`));
    // Health tolerates three intervals; the cron must leave room for a late tick.
    assert.ok(Math.min(...liveFeeds.map(feed => feed.intervalMin)) * 3 >= 3 * 15);

    const groups = Math.ceil(sections.length / REGIONAL_ENERGY_LEAD_GROUP_SIZE);
    const ledWithin = new Map(sections.map(section => [section.label, Infinity]));
    for (let turn = 0; turn < 2 * sections.length; turn++) {
      const ordered = orderRegionalEnergySections(sections, turn);
      assert.equal(new Set(ordered).size, sections.length);
      const lead = ordered.slice(0, REGIONAL_ENERGY_LEAD_GROUP_SIZE);
      const worstCase = lead.reduce((total, section) => total + sectionWorstCaseMs(section), BUNDLE_PREFLIGHT_HEADROOM_MS);
      assert.ok(worstCase <= 560_000, `lead group must fit one tick even when every member times out: ${worstCase}`);
      for (const section of lead) ledWithin.set(section.label, Math.min(ledWithin.get(section.label), turn + 1));
    }
    for (const [label, ticks] of ledWithin) assert.ok(ticks <= groups, `${label} first led after ${ticks} ticks; expected at most ${groups}`);
  });

  it('uses its own durable turn and advances it only on terminal acknowledgement', async () => {
    const commands = [];
    const options = {
      credentials: { restUrl: 'https://redis.example', token: 'fixture' },
      token: 'regional-turn',
      fetchImpl: async (_url, init) => {
        commands.push(JSON.parse(init.body));
        return Response.json({ result: commands.length === 1 ? [1, '2'] : 1 });
      },
    };
    const claim = await claimBundleTurn('regional-energy', options);
    assert.deepEqual(claim, { turn: 2, token: 'regional-turn' });
    assert.equal(commands.length, 1);
    assert.deepEqual(commands[0].slice(3, 5), ['bundle:turn:regional-energy', 'bundle:turn:regional-energy:lease']);
    assert.equal(await acknowledgeBundleTurn('regional-energy', claim, options), true);
    assert.deepEqual(commands[1].slice(3, 5), commands[0].slice(3, 5));
  });

  it('reads PGCB fuel columns without hidden demand or load-shedding cells', () => {
    const rows = parsePgcb(fixture('pgcb.html'));
    assert.equal(point(rows, 'generation').value, 15636);
    assert.equal(point(rows, 'generation.gas').value, 4593);
    assert.equal(point(rows, 'imports.india').value, 1972);
    assert.equal(point(rows, 'imports.nepal').value, 38);
    assert.equal(point(rows, 'generation.solar').value, 0);
    assert.equal(rows[0].period, '2026-10-29T13:30:00.000Z');
    assert.equal(point(rows, 'demand'), undefined);
    assert.equal(point(rows, 'load_shedding'), undefined);
  });

  // PGCB added a Nuclear column after Wind on 2026-11-23 (Rooppur).
  it('reads the PGCB table with its Nuclear column', () => {
    const rows = parsePgcb(fixture('pgcb-nuclear.html'));
    const at = period => metric => rows.find(r => r.metric === metric && r.period === period)?.value;
    const six = at('2026-11-26T00:00:00.000Z');
    assert.equal(six('generation'), 8846);
    assert.equal(six('generation.gas'), 3811);
    assert.equal(six('generation.coal'), 3132);
    assert.equal(six('generation.wind'), 26);
    assert.equal(six('generation.nuclear'), 0);
    assert.equal(six('imports.india'), 916 + 66 + 849);
    assert.equal(six('imports.nepal'), 0);
    assert.equal(at('2026-11-25T23:00:00.000Z')('generation.wind'), 16);
    assert.equal(point(parsePgcb(fixture('pgcb.html')), 'generation.nuclear'), undefined, 'the older table has no Nuclear column');
  });

  it('rejects a PGCB row whose width does not match its header', () => {
    const html = fixture('pgcb-nuclear.html').replace('<td>26</td>', '');
    assert.throws(() => parsePgcb(html), /Changed PGCB row/);
  });

  it('reads dated NISO daily energy separately from peak power', () => {
    const rows = parseNiso(fixture('niso.html'));
    assert.equal(point(rows, 'generation.peak').value, 4365.2);
    assert.equal(point(rows, 'generation.peak').unit, 'MW');
    assert.equal(point(rows, 'energy.generated').value, 100068.34);
    assert.equal(point(rows, 'energy.sent_out').unit, 'MWh');
    assert.equal(rows[0].period, '2026-10-28');
    assert.throws(() => parseNiso('<html>maintenance</html>'));
  });

  it('uses observed CAMMESA demand and generation, excluding forecasts', () => {
    const rows = parseCammesa(json('cammesaDemand.json'), json('cammesaGeneration.json'));
    assert.equal(point(rows, 'demand').value, 15407);
    assert.equal(point(rows, 'generation.hydro').value, 7461.8);
    assert.equal(point(rows, 'imports').value, 0);
    assert.equal(rows[0].period, '2026-10-29T03:00:00.000Z');
    const forecasts = parseCammesa([{ fecha: '2026-10-29T23:00:00-0300', demPrevista: 20000 }], json('cammesaGeneration.json'));
    assert.equal(point(forecasts, 'demand'), undefined);
  });

  it('rejects empty, nonnumeric, and incompatible provider data', () => {
    assert.throws(() => parsePgcb('<table><tr><td>1</td></tr></table>'));
    assert.throws(() => parseCammesa([], []));
    assert.throws(() => parseOns('id_subsistema;wrong\nSIN;1'));
    assert.throws(() => parseAnpTrade('ANO;MÊS\n2026;OUT'));
  });

  it('ignores Eskom forecast and zero demand placeholders while retaining renewable night zeroes', () => {
    const rows = parseEskom(fixture('eskomDemandCsv.csv'), fixture('eskomOutageCsv.csv'), fixture('eskomHourly.csv'));
    assert.ok(rows.some(r => r.metric === 'demand' && r.value > 0));
    assert.ok(!rows.some(r => r.metric === 'demand' && r.period.startsWith('2026-10-30')));
    assert.ok(rows.some(r => r.metric === 'generation.solar_pv' && r.value === 0));
    assert.ok(rows.some(r => r.metric === 'outages.unplanned.average' && r.unit === 'MW'));
    const scientific = parseEskom(fixture('eskomDemandCsv.csv'), fixture('eskomOutageCsv.csv'), 'Date Time Hour Beginning,Wind,PV,CSP,Other RE\n2026-10-27 00:00:00,100,3.0000000000000001E-3,0,0');
    assert.equal(point(scientific, 'generation.solar_pv').value, 0.003);
  });

  it('reads ONS national totals without adding subsystem rows again', () => {
    const rows = parseOns(fixture('onsBalanceCsv.csv'));
    assert.equal(point(rows.filter(r => r.period === '2026-10-28T02:00:00.000Z'), 'demand').value, 82744.42);
    assert.ok(rows.every(r => r.area === 'SIN'));
    assert.ok(rows.some(r => r.metric === 'exchange.net' && r.value < 0));
  });

  it('skips blank ONS cells and keeps the other measurements for that hour', () => {
    const header = 'id_subsistema;nom_subsistema;din_instante;val_gerhidraulica;val_gertermica;val_gereolica;val_gersolar;val_carga;val_intercambio';
    const row = (hour, thermal) => `SIN;SISTEMA INTERLIGADO NACIONAL;2026-12-11 ${hour}:00:00;60000.5;${thermal};17000.25;0.0;83000.75;-1.5`;
    const points = parseOns([header, row('00', ''), row('01', '  '), row('02', '9000.5')].join('\n'));
    assert.deepEqual(points.filter(p => p.metric === 'generation.thermal').map(p => [p.period, p.value]), [['2026-12-11T05:00:00.000Z', 9000.5]]);
    assert.equal(points.filter(p => p.metric === 'demand').length, 3);
    assert.equal(points.filter(p => p.metric === 'generation.solar' && p.value === 0).length, 3);
    assert.throws(() => parseOns([header, row('00', 'n/d')].join('\n')), /Invalid energy measurement/);
    // A series with no value anywhere fails the run, so the last good snapshot stays published.
    assert.throws(() => parseOns([header, row('00', ''), row('01', '')].join('\n')), /generation\.thermal/);
    assert.throws(() => parseOns([header, 'SIN;SISTEMA INTERLIGADO NACIONAL;2026-12-11 00:00:00;;;;;;'].join('\n')));
  });

  it('reads ANP monthly trade in cubic metres without mixing products or USD revenue', () => {
    const rows = parseAnpTrade(fixture('anpTradeCsv.csv'));
    assert.ok(rows.some(r => r.metric === 'fuel.imports' && r.value === 1397657.37 && r.period === '2026-05'));
    assert.ok(rows.every(r => r.unit === 'm3' && r.area === 'ÓLEO DIESEL'));
  });

  it('reads national ANP prices with their own reporting week and units', () => {
    const rows = parseAnpPriceRows([
      ['DATA INICIAL', 'DATA FINAL', 'BRASIL', 'PRODUTO', 'NÚMERO DE POSTOS PESQUISADOS', 'UNIDADE DE MEDIDA', 'PREÇO MÉDIO REVENDA'],
      [new Date('2026-10-18'), new Date('2026-10-24'), 'BRASIL', 'GASOLINA COMUM', 4600, 'R$/l', 6.49],
    ]);
    assert.deepEqual(rows, [{ metric: 'fuel.retail_price', period: '2026-10-24', value: 6.49, unit: 'BRL/l', area: 'GASOLINA COMUM' }]);
  });

  it('reads the Petrobangla reporting day and LNG share of total supply', () => {
    const rows = parsePetrobangla(json('petroPdf.json'));
    assert.equal(point(rows, 'gas.supply').value, 2552.8);
    assert.equal(point(rows, 'gas.lng_supply').value, 973.5);
    assert.ok(Math.abs(point(rows, 'gas.lng_share_of_supply').value - 38.1346) < 0.001);
    assert.equal(rows[0].period, '2026-10-28');
  });

  it('preserves GSE blank months and signed cross-border energy with PDF column positions', () => {
    const rows = parseGse(json('gseEnPdf.json'));
    assert.equal(point(rows.filter(r => r.period === '2026-09'), 'energy.generated').value, 1132.73);
    assert.equal(point(rows.filter(r => r.period === '2026-05'), 'energy.thermal'), undefined);
    assert.equal(point(rows.filter(r => r.period === '2026-06'), 'energy.thermal').value, 1.7);
    assert.ok(rows.some(r => r.metric === 'energy.exchange.net' && r.area === 'Turkey' && r.value < 0));
    assert.ok(!rows.some(r => r.period === '2026-10'));
    assert.ok(rows.every(r => r.unit === 'GWh'));
  });

  it('rejects a GSE page that repeats balance labels without quadratic work', () => {
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { readFileSync } from 'node:fs';
      import { parseGse } from './scripts/lib/regional-energy-feeds.mjs';
      const items = JSON.parse(readFileSync('tests/fixtures/regional-energy/gseEnPdf.json', 'utf8'));
      for (let i = 0; i < 40_000; i++) items.push({ text: 'Total Generation', x: 10, y: 1000 + i, width: 50 });
      assert.throws(() => parseGse(items), /Changed GSE balance rows/);
    `], { cwd: new URL('../', import.meta.url), timeout: 5000 });
  });
});

describe('source discovery and publication boundary', () => {
  it('activates each health probe only after publication and freshness writes', async t => {
    const savedEnv = { ...process.env }, savedFetch = globalThis.fetch;
    t.after(() => {
      globalThis.fetch = savedFetch;
      for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
      Object.assign(process.env, savedEnv);
    });
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.example.test';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
    const calls = [];
    globalThis.fetch = async (_url, options) => {
      calls.push(JSON.parse(options.body));
      return Response.json({ result: 'OK' });
    };
    for (const feed of parkedFeeds) {
      const name = 'regionalEnergy' + feed.id[0].toUpperCase() + feed.id.slice(1);
      assert.equal(health.SEED_META[name], undefined, `${name} is parked and must not alarm`);
      assert.equal(health.STANDALONE_KEYS[name], undefined);
    }
    for (const feed of liveFeeds) {
      const name = 'regionalEnergy' + feed.id[0].toUpperCase() + feed.id.slice(1);
      const config = health.SEED_META[name];
      assert.equal(health.STANDALONE_KEYS[name], `energy:regional:${feed.id}:v1`);
      assert.ok(health.ON_DEMAND_KEYS.has(name));
      assert.equal(health.ACTIVATION_MARKERS[name], config.activationKey);
      assert.equal(config.maxStaleMin, feed.intervalMin * 3);
      assert.equal(config.maxContentAgeMin, feed.maxContentAgeMin);
      assert.equal(config.cutover.activationKey, config.activationKey);
      assert.equal(config.cutover.issue, OWNER_ISSUE[feed.id] ?? (BATCH_3.has(feed.id) ? 10051 : BATCH_2.has(feed.id) ? 9893 : 9842));
      const options = regionalEnergySeedOptions(feed.id);
      // Only EMS publishes with a failed part, and reports it there.
      assert.equal(typeof options.afterPublish, feed.id === 'ems' ? 'function' : 'undefined');
      assert.equal(calls.length, liveFeeds.indexOf(feed));
      await options.afterFreshness();
      assert.deepEqual(calls.at(-1), ['SET', config.activationKey, '1']);
    }
  });
  it('keeps EVN fresh while it posts the Friday and Saturday bulletins together on Sunday', () => {
    // EVN usually skips the Saturday post and publishes the Friday and Saturday
    // bulletins together on Sunday. Railway's first sight of the batch: 8, 15
    // and 29 Nov and 6 Dec 2026 at 12:31Z, 14:47Z, 08:48Z and 15:47Z (#11969).
    const { maxContentAgeMin, contentMeta } = regionalEnergySeedOptions('evn');
    const metaAt = (period, now) => ({ ...contentMeta({ sourceId: 'evn', observations: [{ period }] }, now), maxContentAgeMin });
    const stale = (period, at) => assessContentAge(metaAt(period, Date.parse(at)), Date.parse(at)).contentStale;
    const intervalMin = feeds.find(f => f.id === 'evn').intervalMin;
    const sundayBatchSeen = Date.parse('2026-12-06T15:47:00Z');
    assert.equal(stale('2026-12-03', '2026-12-06T15:47:00Z'), false, 'the latest Sunday batch seen');
    assert.equal(stale('2026-12-03', new Date(sundayBatchSeen + intervalMin * 60_000).toISOString()), false, 'one seed interval later');
    assert.equal(stale('2026-11-12', '2026-11-16T07:01:00Z'), true, 'Monday bulletin time with no Sunday batch');
  });
  it('rejects unapproved redirects and provider failures before parsing', async () => {
    for (const response of [new Response('', { status: 503 }), new Response('', {
      status: 302, headers: { location: 'http://127.0.0.1/private' },
    }), new Response('maintenance', { status: 200 }), new Response('', {
      headers: { 'content-length': '25000001' },
    })]) {
      let calls = 0;
      await assert.rejects(fetchRegionalEnergyFeed('pgcb', { fetchFn: async () => { calls++; return response; } }));
      assert.equal(calls, 1);
    }
  });

  it('routes the default NOS BiH fetch through TLS with the missing intermediate', async t => {
    const stop = new Error('stop before opening a socket');
    const connect = t.mock.method(tls, 'connect', () => { throw stop; });
    await assert.rejects(fetchRegionalEnergyFeed('nosbih'), error => error.cause === stop);
    const [options] = connect.mock.calls[0].arguments;
    assert.equal(options.servername, 'www.nosbih.ba');
    assert.notEqual(options.rejectUnauthorized, false);
    const issuer = readFileSync(new URL('../scripts/data/regional-energy/nosbih-issuer.pem', import.meta.url), 'utf8');
    assert.ok(options.ca?.includes(issuer));
  });

  it('pins regional energy intermediates and verifies issuer signatures against standard roots', () => {
    const fingerprints = {
      nosbih: 'BF:BC:39:E9:FA:2B:84:C9:A9:23:37:E2:34:4E:E2:38:1D:8D:3D:3A:E8:EA:75:EF:4E:48:E5:80:7E:D8:0C:69',
      pgcb: '58:F0:F7:56:75:8E:93:FB:0B:6B:17:A3:6A:38:50:47:5D:68:BC:0D:6C:99:CB:E2:2A:1B:18:35:1C:89:FF:1F',
      petrobangla: '8C:54:C3:34:B6:6B:A4:E4:26:77:2A:F4:A3:F9:13:6C:19:A1:AE:C7:29:FD:B2:8C:53:5C:07:A5:A4:EF:22:E0',
    };
    for (const [id, fingerprint] of Object.entries(fingerprints)) {
      const issuer = new X509Certificate(readFileSync(new URL(`../scripts/data/regional-energy/${id}-issuer.pem`, import.meta.url)));
      assert.equal(issuer.fingerprint256, fingerprint);
      assert.equal(issuer.ca, true);
      assert.ok(rootCertificates.some(pem => {
        const root = new X509Certificate(pem);
        return issuer.checkIssued(root) && issuer.verify(root.publicKey);
      }));
    }
  });
  it('selects Eskom CSV attachments by exact title, not monthly folders or image results', () => {
    assert.equal(discoverEskomCsv([
      { title: { rendered: 'Hourly_Generation' }, source_url: 'https://www.eskom.co.za/dataportal/wp-content/uploads/2026/11/Hourly_Generation.csv' },
      { title: { rendered: 'Hourly_Generation' }, source_url: 'https://www.eskom.co.za/image.jpg' },
    ], 'Hourly_Generation'), 'https://www.eskom.co.za/dataportal/wp-content/uploads/2026/11/Hourly_Generation.csv');
    assert.throws(() => discoverEskomCsv([{ title: { rendered: 'Hourly_Generation' }, source_url: 'https://evil.example/a.csv' }], 'Hourly_Generation'));
  });

  it('discovers updated GSE reports and Petrobangla daily report links', () => {
    assert.equal(discoverGsePdf({ data: { contents: [{ files: [
      { name: '2025', path: 'https://admin.gse.com.ge/storage/old.pdf' },
      { name: '2026', path: 'https://admin.gse.com.ge/storage/current.pdf' },
    ] }] } }), 'https://admin.gse.com.ge/storage/current.pdf');
    assert.equal(discoverPetrobanglaPdf('<tr><td>দৈনিক-গ্যাস-ইনটেক-অফটেক-প্রতিবেদন</td><td><a href="https://objectstorage.ap-dcc-gazipur-1.oraclecloud15.com/n/x/b/V2Ministry/o/office-petrobangla/latest.pdf">PDF</a></td></tr>'), 'https://objectstorage.ap-dcc-gazipur-1.oraclecloud15.com/n/x/b/V2Ministry/o/office-petrobangla/latest.pdf');
  });

  it('does not replace source dates with fetch time and rejects future or invalid observations', () => {
    const p = { metric: 'demand', period: '2026-10-28T12:00:00.000Z', value: 0, unit: 'MW', area: '' };
    const data = buildFeedSnapshot('pgcb', [p], 'https://erp.powergrid.gov.bd/w/generations/view_generations', Date.parse('2026-10-29T12:00:00Z'));
    assert.equal(data.observedAt, p.period);
    assert.equal(data.fetchedAt, '2026-10-29T12:00:00.000Z');
    for (const invalid of [{ ...p, value: NaN }, { ...p, period: '2099-01-01' }, { ...p, period: '2026-02-30' }]) {
      assert.throws(() => buildFeedSnapshot('pgcb', [invalid], data.dataUrl, Date.parse('2026-10-29')));
    }
    assert.throws(() => buildFeedSnapshot('pgcb', [], data.dataUrl));
  });
});

// ANP workbooks come from a remote host, so their ZIP headers and sheet
// shapes are untrusted input to the seeder.
const ANP_TRADE_PAGE = 'https://www.gov.br/anp/pt-br/centrais-de-conteudo/dados-abertos/importacoes-e-exportacoes';
const ANP_TRADE_CSV = 'https://www.gov.br/anp/ie/derivados/importacoes-exportacoes-derivados-2026.csv';
// ANP has moved the weekly price page between /precos/ and /arquivos-precos/
// and back, so the seeder tries both and takes the first that links a workbook.
const ANP_PRICE_DIR = 'https://www.gov.br/anp/pt-br/assuntos/precos-e-defesa-da-concorrencia';
const ANP_PRICE_PAGES = ['precos', 'arquivos-precos'].map(dir => `${ANP_PRICE_DIR}/${dir}/levantamento-de-precos-de-combustiveis-ultimas-semanas-pesquisadas`);
const ANP_PRICE_PAGE = ANP_PRICE_PAGES[0];
const ANP_WORKBOOK = 'https://www.gov.br/anp/arquivos/resumo_semanal_lpc_2026-10-19_2026-10-25.xlsx';
const anpFetch = workbook => async url => new Response({
  [ANP_TRADE_PAGE]: `<a href="${ANP_TRADE_CSV}">csv</a>`,
  [ANP_TRADE_CSV]: fixture('anpTradeCsv.csv'),
  [ANP_PRICE_PAGE]: `<a href="${ANP_WORKBOOK}">xlsx</a>`,
  [ANP_WORKBOOK]: workbook,
}[url]);

// One deflated entry whose headers declare 64 bytes but which inflates past the budget.
function understatedZip(name, inflatedBytes) {
  const data = deflateRawSync(Buffer.alloc(inflatedBytes));
  const file = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18); local.writeUInt32LE(64, 22); local.writeUInt16LE(file.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
  central.writeUInt32LE(data.length, 20); central.writeUInt32LE(64, 24); central.writeUInt16LE(file.length, 28);
  const dirAt = 30 + file.length + data.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(46 + file.length, 12); end.writeUInt32LE(dirAt, 16);
  return Buffer.concat([local, file, data, central, file, end]);
}

async function anpPriceWorkbook() {
  const XLSX = await import('@e965/xlsx');
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
    ['DATA INICIAL', 'DATA FINAL', 'BRASIL', 'PRODUTO', 'NÚMERO DE POSTOS PESQUISADOS', 'UNIDADE DE MEDIDA', 'PREÇO MÉDIO REVENDA'],
    [new Date('2026-11-29T00:00:00Z'), new Date('2026-12-05T00:00:00Z'), 'BRASIL', 'GASOLINA COMUM', 4600, 'R$/l', 6.49],
  ], { cellDates: true, UTC: true }), 'BRASIL');
  return Buffer.from(XLSX.write(book, { type: 'buffer', bookType: 'xlsx', UTC: true }));
}
// Serves the given routes and answers 404 for any other URL, as gov.br does.
const routedFetch = routes => async url => (url in routes ? new Response(routes[url]) : new Response('Not found', { status: 404 }));
const anpRoutes = (pricePage, workbook) => ({
  [ANP_TRADE_PAGE]: `<a href="${ANP_TRADE_CSV}">csv</a>`,
  [ANP_TRADE_CSV]: fixture('anpTradeCsv.csv'),
  [pricePage]: `<a href="${ANP_WORKBOOK}">xlsx</a>`,
  [ANP_WORKBOOK]: workbook,
});

describe('ANP weekly price page discovery', () => {
  for (const [label, live] of [['/precos/', ANP_PRICE_PAGES[0]], ['/arquivos-precos/', ANP_PRICE_PAGES[1]]]) {
    it(`publishes prices when only the ${label} page is served`, async () => {
      const data = await fetchRegionalEnergyFeed('anp', { fetchFn: routedFetch(anpRoutes(live, await anpPriceWorkbook())), nowMs: Date.parse('2026-12-10T00:00:00Z') });
      const price = data.observations.find(p => p.metric === 'fuel.retail_price');
      assert.deepEqual(price, { metric: 'fuel.retail_price', period: '2026-12-05', value: 6.49, unit: 'BRL/l', area: 'GASOLINA COMUM' });
      assert.ok(data.observations.some(p => p.metric === 'fuel.imports'));
    });
  }

  it('skips a served page that links no workbook', async () => {
    const routes = anpRoutes(ANP_PRICE_PAGES[1], await anpPriceWorkbook());
    routes[ANP_PRICE_PAGES[0]] = '<p>Página em manutenção</p>';
    const data = await fetchRegionalEnergyFeed('anp', { fetchFn: routedFetch(routes), nowMs: Date.parse('2026-12-10T00:00:00Z') });
    assert.ok(data.observations.some(p => p.metric === 'fuel.retail_price'));
  });

  it('fails with a clear error when every known price page is missing', async () => {
    const routes = anpRoutes(`${ANP_PRICE_DIR}/elsewhere`, await anpPriceWorkbook());
    await assert.rejects(
      fetchRegionalEnergyFeed('anp', { fetchFn: routedFetch(routes) }),
      err => err.code === 'ANP_PRICE_PAGE_NOT_FOUND' && /^ANP_PRICE_PAGE_NOT_FOUND: /.test(err.message),
    );
  });

  it('moves past a page that errors to one that serves the workbook', async () => {
    const routes = anpRoutes(ANP_PRICE_PAGES[1], await anpPriceWorkbook());
    const fetchFn = async url => (url === ANP_PRICE_PAGES[0] ? new Response('busy', { status: 503 }) : routedFetch(routes)(url));
    const data = await fetchRegionalEnergyFeed('anp', { fetchFn, nowMs: Date.parse('2026-12-10T00:00:00Z') });
    assert.ok(data.observations.some(p => p.metric === 'fuel.retail_price'));
  });

  it('reports an outage rather than a missing page when no path serves the workbook', async () => {
    const routes = anpRoutes(`${ANP_PRICE_DIR}/elsewhere`, await anpPriceWorkbook());
    const fetchFn = async url => (url === ANP_PRICE_PAGES[0] ? new Response('busy', { status: 503 }) : routedFetch(routes)(url));
    await assert.rejects(fetchRegionalEnergyFeed('anp', { fetchFn }), /anp provider HTTP 503/);
  });

  it('fails on a network error instead of trying the next path', async () => {
    const routes = anpRoutes(ANP_PRICE_PAGES[1], await anpPriceWorkbook());
    const fetchFn = async url => {
      if (url === ANP_PRICE_PAGES[0]) throw new TypeError('fetch failed');
      return routedFetch(routes)(url);
    };
    await assert.rejects(fetchRegionalEnergyFeed('anp', { fetchFn }), /fetch failed/);
  });
});

describe('ANP workbook bounds', () => {
  it('measures real inflation instead of the sizes a workbook declares', async () => {
    const bomb = understatedZip('xl/worksheets/sheet1.xml', 60_000_000);
    assert.ok(bomb.length < 25_000_000);
    await assert.rejects(fetchRegionalEnergyFeed('anp', { fetchFn: anpFetch(bomb) }), /ANP workbook exceeds size budget/);
  });

  it('reads sheet rows by their cells, not up to their last column', async () => {
    const XLSX = await import('@e965/xlsx');
    const book = XLSX.utils.book_new();
    // Every row's only cell sits in column XFD (16,384). Densifying 3,000 such
    // rows needs about 400 MB, far beyond the child's heap.
    const sheet = { '!ref': 'XFD1:XFD3000' };
    for (let r = 1; r <= 3000; r++) sheet[`XFD${r}`] = { t: 'n', v: r };
    XLSX.utils.book_append_sheet(book, sheet, 'BRASIL');
    const dir = mkdtempSync(join(tmpdir(), 'anp-wide-'));
    const workbook = join(dir, 'wide.xlsx');
    writeFileSync(workbook, Buffer.from(XLSX.write(book, { type: 'buffer', bookType: 'xlsx', UTC: true })));
    const child = spawnSync(process.execPath, ['--max-old-space-size=160', '--input-type=module', '-e', `
      import { readFileSync } from 'node:fs';
      import { fetchRegionalEnergyFeed } from './scripts/_regional-energy-source.mjs';
      const routes = ${JSON.stringify({ [ANP_TRADE_PAGE]: `<a href="${ANP_TRADE_CSV}">csv</a>`, [ANP_PRICE_PAGE]: `<a href="${ANP_WORKBOOK}">xlsx</a>` })};
      routes[${JSON.stringify(ANP_TRADE_CSV)}] = readFileSync('tests/fixtures/regional-energy/anpTradeCsv.csv', 'utf8');
      routes[${JSON.stringify(ANP_WORKBOOK)}] = readFileSync(${JSON.stringify(workbook)});
      try {
        await fetchRegionalEnergyFeed('anp', { fetchFn: async url => new Response(routes[url]) });
      } catch (err) {
        console.error(err.message);
      }
    `], { cwd: new URL('..', import.meta.url), timeout: 60_000, encoding: 'utf8' });
    rmSync(dir, { recursive: true, force: true });
    // The sheet has no ANP header, so a bounded read ends in that parser error.
    assert.equal(child.status, 0, child.stderr.slice(-400));
    assert.match(child.stderr, /Missing ANP price header/);
  });
});

describe('regional energy failure backoff', () => {
  const minute = 60_000;
  const now = Date.UTC(2026, 11, 15);
  const fetchedAt = now - 20 * 60 * minute;
  const seed = { fetchedAt, newestItemAt: fetchedAt, state: 'OK', recordCount: 1, sourceVersion: 'regional-energy-anp-v1' };
  const point = { metric: 'fuel.retail_price', area: 'BR', unit: 'BRL', period: new Date(fetchedAt).toISOString() };
  const data = { sourceId: 'anp', fetchedAt: point.period, observations: [point] };
  const failure = { at: now + minute, snapshotFetchedAt: fetchedAt, status: 'GRACEFUL_FAIL', build: 'a', sourceVersion: seed.sourceVersion, consecutiveFailures: 9 };
  const retry = (overrides = {}) => regionalEnergyBackoff({ seed, data, failure, build: 'a', now: now + 15 * minute, ...overrides });

  it('counts failed bundle runs and resumes on the scheduled tick even after a slow child', () => {
    const attempts = [];
    let previous;
    for (let min = 0; min < 1440; min += 15) {
      const tick = now + min * minute;
      const result = retry({ failure: previous, now: tick });
      if (result?.until > tick) continue;
      attempts.push(min);
      previous = { ...failure, at: tick + 9 * minute, consecutiveFailures: (result?.count ?? 0) + 1 };
    }
    assert.deepEqual(attempts, [0, 15, 30, 45, 105, 165, 225, 285, 345, 525, 705, 885, 1065, 1245, 1425]);
  });

  it('reserves a tick before transport, content or individual series expires', () => {
    const deadline = now + 60 * minute;
    const older = { ...point, period: new Date(deadline - 21 * 86400000).toISOString() };
    assert.equal(retry({ data: { ...data, observations: [older, { ...point, area: 'SP' }] } }).until, deadline - 15 * minute);
    assert.equal(retry({ data: { ...data, observations: [older, point] } }).until, now + 180 * minute);
    assert.equal(retry({ seed: { ...seed, newestItemAt: deadline - 120 * 86400000 } }).until, deadline - 15 * minute);
    assert.equal(retry({ data: { ...data, fetchedAt: new Date(deadline - 3 * 86400000).toISOString() } }).until, deadline - 15 * minute);
  });

  it('ignores stale failure history, incomplete metadata and hourly sources', () => {
    for (const change of [{ build: 'b' }, { failure: null }, { failure: { ...failure, sourceVersion: 'old' } },
      { failure: { ...failure, at: fetchedAt - 1 } }, { seed: { ...seed, newestItemAt: null } },
      { data: { ...data, observations: [{ ...point, period: 'bad' }] } },
      { data: { ...data, sourceId: 'ems' } }]) assert.equal(retry(change), null);
  });
});
