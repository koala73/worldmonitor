import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const CORE_PATH = path.join(REPO_ROOT, 'public/data/wrapped-2026/core.json');
const INSPECT_PATH = path.join(REPO_ROOT, 'public/data/wrapped-2026/inspect.json');
const ATLAS_PATH = path.join(REPO_ROOT, 'public/data/countries-110m.json');
const LINKS_PATH = path.join(REPO_ROOT, 'src/wrapped/links.ts');

const coreRaw = readFileSync(CORE_PATH, 'utf8');
const inspectRaw = readFileSync(INSPECT_PATH, 'utf8');
const core = JSON.parse(coreRaw);
const inspect = JSON.parse(inspectRaw);

test('Earth Wrapped 2026 payload stays well under 1.5 MB initial budget', () => {
  const coreBytes = statSync(CORE_PATH).size;
  const atlasBytes = statSync(ATLAS_PATH).size;
  const coreGz = gzipSync(coreRaw).length;
  assert.ok(coreBytes + atlasBytes < 1_000_000, `Expected core+atlas < 1MB raw, got ${coreBytes + atlasBytes}`);
  assert.ok(coreGz < 250_000, `Expected core.json gzip < 250KB, got ${coreGz}`);
});

test('Verified Pass 1 archive totals, monthly headlines, and flagship metrics match ground truth', () => {
  assert.equal(core.meta.headlinesEnglish, 36_806_765);
  assert.equal(core.meta.publishers, 24_333);
  assert.equal(core.meta.verifiedEvents, 674);
  assert.equal(core.meta.majorEvents, 324);
  assert.equal(core.meta.contextEvents, 350);
  assert.equal(core.meta.structuredRecords, 32_791);
  assert.equal(core.meta.geocodedRecords, 32_495);
  assert.equal(core.meta.nullCoordRecords, 296);
  assert.equal(core.meta.chokepoints, 28);
  assert.equal(core.meta.measuredValues, 11_602);
  assert.equal(core.meta.storylines, 7);

  // Every month Jan–Dec carries 3 real defining headlines from events.csv
  assert.equal(core.beat01.monthHighlights.length, 12);
  for (let m = 0; m < 12; m++) {
    assert.equal(core.beat01.monthHighlights[m].length, 3, `Month ${m + 1} should have 3 headlines`);
    for (const h of core.beat01.monthHighlights[m]) {
      assert.ok(h.id && h.headline.length > 12);
    }
  }

  // Hormuz & Brent
  assert.equal(core.beat02.hormuzSummary.febMean, 78.25);
  assert.equal(core.beat02.hormuzSummary.marMean, 3.19);
  assert.equal(core.beat02.hormuzSummary.dropPct, -95.92);
  assert.equal(core.beat02.hormuzSummary.brentPeak, 138.21);

  // Suez Caveat #3: Suez rose in 2026
  assert.ok(core.beat02.redSea.suezNovMean > core.beat02.redSea.suezJanMean);

  // Beat 3 Apr 17–19 Decoy exact values
  const byDate = Object.fromEntries(core.beat03.window.map((d) => [d.date, d.transits]));
  assert.equal(byDate['2026-04-17'], 8);
  assert.equal(byDate['2026-04-18'], 20);
  assert.equal(byDate['2026-04-19'], 2);

  // Beat 4 & 5 counts & caveats
  assert.equal(core.beat04.counts.usgs, 2023);
  assert.equal(core.beat04.counts.usgsM7, 15);
  assert.equal(core.beat04.counts.nullCoords, 296);
  assert.equal(core.beat05.ucdpThrough, '2026-11-30');
  assert.equal(core.beat05.ucdpTotalEvents, 20_098);
  assert.equal(core.beat05.unhcrSnapshotDate, '2026-06-30');
  assert.equal(core.beat05.unhcr.length, 5);

  // Global peak day reports distinct publishers active on that day, not the full-year publisher total.
  assert.deepEqual(core.windows.GLOBAL.peakDay, { date: '2026-03-05', articles: 139_210, outlets: 7_379 });
  assert.ok(core.windows.GLOBAL.peakDay.outlets < core.windows.GLOBAL.outlets);

  // Beat 6 attention bias
  assert.equal(core.beat06.heroPair.over.sites, 1227);
  assert.equal(core.beat06.heroPair.under.headlines7d, 25);
  assert.equal(inspect.wideCoverage.length, 9);
});

test('Zero fabricated telemetry series exist in core.json', () => {
  const keys = Object.keys(core).join(',') + ',' + Object.keys(core.beat07).join(',');
  for (const forbidden of ['ciiHistory', 'aisTracks', 'notamLog', 'cloudflareOutages', 'goldDaily']) {
    assert.ok(!keys.includes(forbidden), `Forbidden synthetic telemetry key found: ${forbidden}`);
  }
  assert.match(core.meta.caveats.noFabricated, /No AIS tracks/);
  assert.match(core.meta.caveats.noFabricated, /21 Oct to 31 Dec 2026/);
  assert.match(core.meta.caveats.suezNote, /Suez Canal transits rose/);
});

const questionOf = (code, id) => core.windows[code].questions.find((q) => q.id === id);
const countryWindows = () => Object.values(core.windows).filter((w) => w.code !== 'GLOBAL');

test('Each country answers up to five questions with its own measured figures', () => {
  assert.ok(countryWindows().length >= 165);

  // Lebanon: deaths lead; displacement is named; no Hormuz, no earthquake.
  const lb = core.windows.LB;
  assert.equal(lb.lead, 'hit');
  assert.equal(questionOf('LB', 'hit').big, '4,474');
  assert.match(questionOf('LB', 'hit').label, /inside its borders, 1 Jan to 30 Nov/);
  assert.match(JSON.stringify(questionOf('LB', 'hit').lines), /1 million\+ displaced/);
  assert.ok(!/Hormuz|quake/i.test(JSON.stringify(lb.questions)), 'Lebanon must not show Hormuz or an earthquake');
  assert.equal(questionOf('LB', 'economy').big, '−19.8%');
  assert.match(questionOf('LB', 'economy').lines[0], /2,186 ship calls in 2025, 1,753 in 2026/);
  assert.match(questionOf('LB', 'economy').note, /published no 2026 estimate/);
  assert.equal(lb.cope, undefined, 'No scatter point without a 2026 growth estimate');
  assert.equal(lb.resilience.rank, 119);

  // Kuwait: the economy leads with a measured 2026 figure, the estimate sits underneath.
  const kw = core.windows.KW;
  assert.equal(kw.lead, 'economy');
  assert.equal(kw.headline, 'Its ports went quiet');
  assert.equal(questionOf('KW', 'economy').big, '−76.9%');
  assert.equal(questionOf('KW', 'economy').rank, '2nd-largest fall of 146 countries');
  assert.match(questionOf('KW', 'economy').note, /IMF estimate for 2026 \(published October\): economy shrank 16\.7%/);
  assert.deepEqual(questionOf('KW', 'economy').spark.a, [218, 212, 72, 4, 1, 23, 49, 10, 8, 16, 7, 7]);
  assert.equal(questionOf('KW', 'depend').big, '0%');
  assert.match(questionOf('KW', 'depend').label, /wheat, corn, rice, soy, barley and palm oil/);
  assert.equal(questionOf('KW', 'depend').big2, '3.2×');
  assert.deepEqual([kw.cope.rank, kw.cope.growthPct, kw.cope.outlier], [37, -16.7, true]);

  assert.equal(questionOf('UA', 'economy').big, '−78.0%');
  assert.equal(questionOf('UA', 'economy').rank, 'Largest fall of 146 countries');
  assert.equal(questionOf('UA', 'hit').big, '74,428');

  // A strait appears only for a country that sits on it.
  assert.match(JSON.stringify(core.windows.AE.questions), /Strait of Hormuz/);
  assert.ok(!/Hormuz/i.test(JSON.stringify(core.windows.FR.questions)));
  assert.ok(!/Hormuz/i.test(JSON.stringify(core.windows.US.questions)));

  // Steady countries say so instead of inventing drama.
  assert.equal(questionOf('US', 'economy').big, '−1.0%');
  assert.match(questionOf('US', 'economy').rank, /Inside the usual year-to-year swing/);
  assert.equal(questionOf('US', 'noticed').big, '#1');
  assert.equal(core.windows.CH.resilience.rank, 1);
  assert.equal(core.windows.CH.headline, 'Among the most resilient countries');
  assert.equal(questionOf('CH', 'hit'), undefined, 'A question with no honest answer is left out');
  assert.equal(core.windows.CH.leadStandsOut, false, 'An ordinary figure is not set as the headline number');

  // Self-supply figures are two or three years old: they never lead a 2026 page.
  for (const w of countryWindows()) {
    if (w.questions.some((q) => q.id !== 'depend')) assert.notEqual(w.lead, 'depend', `${w.code} leads with an old figure`);
    assert.equal(typeof w.leadStandsOut, 'boolean');
  }

  // Stories spelled differently in the archive still reach their country.
  assert.equal(core.windows.TR.events2026.total, 3);
  assert.ok(core.windows.TR.definingMoment.length > 20);
  assert.equal(core.windows.RS.events2026.total, 2);

  // Major 2026 disasters and conflict deaths always outrank markets and estimates,
  // including country-qualified clauses in multi-country events (France 7,000; Spain 5,232).
  assert.equal(core.windows.NP.lead, 'hit');
  assert.equal(questionOf('NP', 'hit').big, '4,568');
  assert.equal(core.windows.VE.lead, 'hit');
  assert.equal(questionOf('VE', 'hit').big, '5,000+');
  assert.equal(core.windows.FR.lead, 'hit');
  assert.equal(questionOf('FR', 'hit').big, '7,000');
  assert.match(questionOf('FR', 'hit').lines[0], /reported 26 Jul/);
  assert.equal(core.windows.ES.lead, 'hit');
  assert.equal(questionOf('ES', 'hit').big, '5,232');
  assert.equal(core.windows.SS.lead, 'hit');
  assert.equal(questionOf('SS', 'hit').big, '733');
  assert.equal(core.windows.SY.lead, 'hit');
  assert.equal(questionOf('SY', 'hit').big, '829');

  // Shared Israel/Palestine death record is counted once in the population (matching the deaths strip length),
  // and tied measurements share the same competition rank in both directions.
  assert.equal(core.lenses.strips.deaths.values.length, 80);
  assert.equal(questionOf('UA', 'hit').rank, `Highest of ${core.lenses.strips.deaths.values.length} countries with recorded conflict deaths`);
  assert.equal(questionOf('PK', 'unstable').rank, '5th-highest of the 31 countries scored daily');
  assert.equal(questionOf('MX', 'unstable').rank, '5th-highest of the 31 countries scored daily');
  assert.equal(questionOf('BR', 'unstable').rank, '12th-lowest of the 31 countries scored daily');
  assert.equal(questionOf('AE', 'unstable').rank, '12th-lowest of the 31 countries scored daily');

  // USD-pegged currencies (QAR, SAR) are excluded from floating-currency moves.
  assert.ok(!/QAR|SAR/.test(JSON.stringify(questionOf('QA', 'economy') ?? {})));
  assert.ok(!/QAR|SAR/.test(JSON.stringify(questionOf('SA', 'economy') ?? {})));

  // Dated multi-milestone recaps and hazard anchors match their recorded dates and keep their subjects.
  const starshipSep = core.beat01.monthHighlights[8].find((h) => h.id === 'starship');
  assert.ok(starshipSep && /28 September/.test(starshipSep.headline));
  const anthropicNov = core.beat01.monthHighlights[10].find((h) => h.id === 'anthropic-debut');
  assert.ok(anthropicNov && /Anthropic/.test(anthropicNov.headline) && /19 November/.test(anthropicNov.headline));
  const fireAnchor = core.beat04.anchors.find((a) => a.id === 'france-spain-fires');
  assert.ok(fireAnchor && /late July/i.test(fireAnchor.detail));

  // Inspect payload stays in sync with core payload and carries current caveats.
  assert.equal(inspect.schemaVersion, core.schemaVersion);
  assert.ok(inspect.invariants.some((s) => s.includes('21 Oct to 31 Dec 2026')));
  assert.ok(inspect.invariants.some((s) => s.includes('Ship calls compare 1 Jan to 27 Dec')));

  // Static PNG social preview card exists and starts with the PNG signature.
  const ogPng = readFileSync(path.join(REPO_ROOT, 'public/og-wrapped-2026.png'));
  assert.deepEqual([...ogPng.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

  // Afghanistan has no ports figure and no 2026 estimate: no economy answer at all.
  assert.equal(questionOf('AF', 'economy'), undefined);
  assert.equal(core.windows.AF.cope, undefined);

  // Palestine keeps the shared-records caveat.
  assert.match(core.windows.PS.ucdp.caveat, /Israel/);
  assert.match(questionOf('PS', 'hit').label, /Israel, Gaza and the West Bank together/);

  // Instability: one method only, ending on 31 Dec.
  const unstable = questionOf('UA', 'unstable');
  assert.match(unstable.label, /31 Dec/);
  assert.match(unstable.lines[1], /from 21 Oct to 31 Dec 2026/);
  assert.equal(unstable.spark.a.length, 72);
  assert.equal(countryWindows().filter((w) => w.questions.some((q) => q.id === 'unstable')).length, 31);

  const jargon = /UCDP|UNHCR|PortWatch|FRED|ERA5|NOAA|USGS|GDACS|EONET|JODI|CII\b|\b[1-5]\/5\b/;
  for (const w of countryWindows()) {
    assert.ok(w.questions.length <= 5);
    assert.equal(new Set(w.questions.map((q) => q.id)).size, w.questions.length, `Repeated question for ${w.code}`);
    if (w.questions.length > 0) assert.ok(w.questions.some((q) => q.id === w.lead), `Lead missing for ${w.code}`);
    assert.ok(w.headline.length > 5, `Missing headline for ${w.code}`);
    if (w.questions.length === 0) assert.equal(w.headline, 'No figures recorded for 2026');
    for (const q of w.questions) {
      const text = [q.big, q.label, q.big2, q.label2, q.rank, q.note, ...q.lines].filter(Boolean).join(' | ');
      assert.ok(q.big && q.big !== '0' && q.label.length > 8, `Empty answer ${w.code}/${q.id}`);
      assert.ok(!jargon.test(text), `Database jargon in ${w.code}/${q.id}: ${text}`);
      assert.ok(!/…|\.\.\./.test(text), `Truncated text in ${w.code}/${q.id}: ${text}`);
      if (q.strip) {
        const strip = core.lenses.strips[q.strip];
        assert.ok(strip, `Missing strip ${q.strip}`);
        assert.ok(q.value >= strip.values[0] && q.value <= strip.values.at(-1), `${w.code}/${q.id} is off its strip`);
      }
    }
  }

  // No single headline label swallows the page (the old default covered 107 of 172).
  const headlineCounts = new Map();
  for (const w of countryWindows()) headlineCounts.set(w.headline, (headlineCounts.get(w.headline) ?? 0) + 1);
  const [topHeadline, topCount] = [...headlineCounts].sort((a, b) => b[1] - a[1])[0];
  assert.ok(topCount / countryWindows().length <= 0.35, `"${topHeadline}" covers ${topCount} countries`);
});

test('Built to cope scatter: dated ranking against the 2026 estimate, outliers only where earned', () => {
  const { points, of, resilienceAsOf } = core.lenses.scatter;
  assert.equal(of, 167);
  assert.equal(resilienceAsOf, '1 Jan 2027');
  assert.ok(points.length >= 150);
  const outliers = countryWindows().filter((w) => w.cope?.outlier).map((w) => w.code).sort();
  assert.deepEqual(outliers, ['BH', 'GY', 'IR', 'KW', 'QA']);
  for (const w of countryWindows()) {
    if (w.cope) assert.ok(points.some((p) => p[0] === w.code && p[1] === w.cope.rank && p[2] === w.cope.growthPct));
  }
});

test('Country stories are the country\'s own, complete, and never borrowed from the region', () => {
  assert.equal(core.windows.US.events2026.total, 113);
  assert.equal(core.windows.US.events2026.involved, 191);
  assert.match(core.windows.VE.definingMoment, /7\.5/);
  assert.equal(core.windows.US.attentionRank, 1);
  assert.ok(core.windows.US.sensors.wildfires > 1500);
  assert.ok(core.windows.LB.pins.length >= 10, 'Lebanon should carry real geolocated conflict pins');
  assert.equal(core.windows.LB.monthlyMentions.length, 12);
  assert.equal(core.windows.LB.coMentions.length, 4);
  assert.ok(core.windows.LB.hotspots.some((h) => /Beirut/i.test(h.name)));
  assert.equal(core.windows.FR.chokepoint.name, 'Dover Strait');
  assert.equal(core.windows.FR.chokepoint.direct, true);
  assert.ok(core.windows.JP.sensors.quakesM5 >= 10);

  for (const monthList of core.beat01.monthHighlights) {
    for (const h of monthList) {
      assert.ok(!h.headline.endsWith('…') && !h.headline.endsWith('...'), `Truncated monthly headline: ${h.headline}`);
    }
  }
  for (const w of countryWindows()) {
    if (w.events2026.scope === 'none') {
      assert.equal(w.definingMoment, '', `Borrowed moment for ${w.code}`);
      assert.equal(w.topEvents.length, 0, `Borrowed stories for ${w.code}`);
    } else {
      assert.ok(w.definingMoment.length > 10 && !/(…|\.\.\.)$/.test(w.definingMoment), `Bad definingMoment for ${w.code}`);
      assert.ok(w.topEvents.length >= 1);
    }
    assert.equal(w.watch2027, undefined);
    assert.equal(w.highlights, undefined);
  }
});

test('Explorer links stay opt-in and target canonical WorldMonitor origin', () => {
  const linksSrc = readFileSync(LINKS_PATH, 'utf8');
  assert.match(linksSrc, /https:\/\/www\.worldmonitor\.app/);
  assert.match(linksSrc, /params\.set\('tab'/);
  assert.ok(!linksSrc.includes("'/wrapped-2026-explorer/index.html'"), 'Unconfigured Explorer path must not default to a 404');
});
