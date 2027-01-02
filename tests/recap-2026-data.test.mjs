import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const CORE_PATH = path.join(REPO_ROOT, 'public/data/recap-2026/core.json');
const INSPECT_PATH = path.join(REPO_ROOT, 'public/data/recap-2026/inspect.json');
const CHRONICLE_PATH = path.join(REPO_ROOT, 'public/data/recap-2026/chronicle.json');
const ATLAS_PATH = path.join(REPO_ROOT, 'public/data/countries-110m.json');
const LINKS_PATH = path.join(REPO_ROOT, 'src/recap/links.ts');

const coreRaw = readFileSync(CORE_PATH, 'utf8');
const inspectRaw = readFileSync(INSPECT_PATH, 'utf8');
const core = JSON.parse(coreRaw);
const inspect = JSON.parse(inspectRaw);

test('WorldMonitor Recap 2026 payload stays well under 1.5 MB initial budget', () => {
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
  assert.match(core.meta.caveats.noFabricated, /historical CII series/);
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
  assert.equal(kw.headline, 'The Strait of Hormuz closed on its oil and ports');
  assert.equal(questionOf('KW', 'economy').big, '−76.9%');
  assert.equal(questionOf('KW', 'economy').rank, '2nd-largest fall of 146 countries');
  assert.match(questionOf('KW', 'economy').note, /IMF estimate for 2026 \(published October\): economy shrank 16\.7%/);
  assert.deepEqual(questionOf('KW', 'economy').spark.a, [218, 212, 72, 4, 1, 23, 49, 10, 8, 16, 7, 7]);
  assert.equal(questionOf('KW', 'depend').big, '~100%');
  assert.match(questionOf('KW', 'depend').label, /gap between recorded staple crops grown and used/);
  assert.ok(!/imported/.test(questionOf('KW', 'depend').label), 'Food shortfall must not be labeled as measured imports');
  assert.equal(core.lenses.strips.food.lo, 'grows less');
  assert.equal(questionOf('KW', 'depend').big2, '3.2×');
  assert.equal(questionOf('AE', 'depend').big, '~100%');
  assert.equal(questionOf('AE', 'depend').big2, '2.4×');
  for (const w of countryWindows()) {
    const dep = w.questions.find((q) => q.id === 'depend');
    if (dep) assert.notEqual(dep.big, '0%', `${w.code} depend card should never print backwards 0%`);
  }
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
  assert.equal(core.windows.IS.headline, 'Among the most resilient countries');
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

  // Major 2026 disasters and conflict deaths of 500 or more outrank markets and estimates,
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

  // Shared Israel/Palestine death record is counted once in the population (matching the deaths strip length).
  assert.equal(core.lenses.strips.deaths.values.length, 80);
  assert.equal(questionOf('UA', 'hit').rank, `Highest of ${core.lenses.strips.deaths.values.length} countries with recorded conflict deaths`);

  // No partial-year 10-week instability sparkline ships on any country card.
  assert.equal(countryWindows().filter((w) => w.questions.some((q) => q.id === 'unstable')).length, 0);
  assert.equal(core.lenses.strips.instability, undefined);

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
  assert.ok(inspect.invariants.some((s) => s.includes('historical CII series')));
  assert.ok(inspect.invariants.some((s) => s.includes('Ship calls compare 1 Jan to 27 Dec')));

  // Static PNG social preview card exists and starts with the PNG signature.
  const ogPng = readFileSync(path.join(REPO_ROOT, 'public/og-recap-2026.png'));
  assert.deepEqual([...ogPng.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);

  // Afghanistan has no ports figure and no 2026 estimate: no economy answer at all.
  assert.equal(questionOf('AF', 'economy'), undefined);
  assert.equal(core.windows.AF.cope, undefined);

  // Palestine keeps the shared-records caveat.
  assert.match(core.windows.PS.ucdp.caveat, /Israel/);
  assert.match(questionOf('PS', 'hit').label, /Israel, Gaza and the West Bank together/);

  // Empty non-country polygons (Antarctica, Western Sahara, Kosovo) are excluded from the selector,
  // and minor flood counts (< 6) never hijack a country's 2026 headline.
  assert.equal(core.windows.AQ, undefined);
  assert.equal(core.windows.EH, undefined);
  assert.equal(core.windows.XK, undefined);
  assert.ok(countryWindows().every((w) => w.questions.length > 0), 'Every selectable country must have at least one 2026 figure');
  assert.doesNotMatch(core.windows.DE.headline, /floods|constantly in the news/i);
  assert.equal(core.windows.DE.headlineIsStory, true);
  assert.equal(core.windows.CA.headline, 'A year of fire');
  assert.equal(core.windows.US.headline, 'At the center of world news');
  assert.equal(core.windows.GL.headline, 'A sudden spike in world news');
  assert.equal(questionOf('GL', 'noticed').big, '12.7×');
  assert.equal(core.windows.TW.headline, 'An economy that grew fast');
  assert.equal(core.windows.IE.headline, 'An economy that shrank');
  assert.equal(core.windows.MW.headline, 'Prices climbed fast');
  assert.equal(core.windows.TR.lead, 'economy');
  const genericCount = countryWindows().filter(
    (w) => w.headline === 'A steadier year than most' || w.headline === 'A quiet year, mostly out of the headlines',
  ).length;
  assert.ok(genericCount / countryWindows().length <= 0.26, `Generic catch-all share too high: ${genericCount}/${countryWindows().length}`);
  for (const w of countryWindows()) {
    const hit = w.questions.find((q) => q.id === 'hit');
    if (hit && hit.kind === 'floodsStorms') {
      assert.ok(w.sensors.floods + w.sensors.storms >= 6, `${w.code} led with < 6 floods/storms`);
    }
  }

  const jargon = /UCDP|UNHCR|PortWatch|FRED|ERA5|NOAA|USGS|GDACS|EONET|JODI|CII\b|\b[1-5]\/5\b/;
  for (const w of countryWindows()) {
    assert.ok(w.questions.length <= 4);
    assert.equal(new Set(w.questions.map((q) => q.id)).size, w.questions.length, `Repeated question for ${w.code}`);
    assert.ok(w.questions.some((q) => q.id === w.lead), `Lead missing for ${w.code}`);
    assert.ok(w.headline.length > 5, `Missing headline for ${w.code}`);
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

test('A closed strait is named in the headline only where the country sits on it and lost both ports and oil', () => {
  const closedHeadline = 'The Strait of Hormuz closed on its oil and ports';
  const portsQuiet = 'Its ports went quiet';
  const oilFell = (w) => questionOf(w.code, 'economy')?.lines.some((l) => /^Oil output in \w+: .+, down from /.test(l));

  // The six oil producers on the strait: ship calls and oil output both fell far outside the usual range.
  for (const code of ['BH', 'IQ', 'KW', 'QA', 'SA', 'AE']) {
    const w = core.windows[code];
    assert.equal(w.headline, closedHeadline, `${code} is headlined "${w.headline}"`);
    assert.equal(w.lead, 'economy');
    assert.equal(questionOf(code, 'economy').kind, 'ports', `${code} keeps its full-year ship-call figure as the large number`);
  }

  // The headline needs all three: a strait at its door that emptied, a ship-call fall, an oil-output fall.
  for (const w of countryWindows()) {
    if (w.headline !== closedHeadline) continue;
    assert.equal(w.chokepoint.direct, true, `${w.code} does not sit on the strait`);
    assert.equal(w.chokepoint.name, 'Strait of Hormuz');
    assert.ok(w.chokepoint.dropPct <= -90, `${w.code}: traffic through the strait fell ${w.chokepoint.dropPct}%`);
    assert.ok(questionOf(w.code, 'economy').value < 0);
    assert.ok(oilFell(w), `${w.code} has no oil-output fall on the page`);
    // The share images print the first one or two lines, so the two facts the headline names come first.
    const [first, second] = questionOf(w.code, 'economy').lines;
    assert.match(first, /^Oil output in \w+: .+, down from /, `${w.code} does not put its oil fall first`);
    assert.match(second, /^Strait of Hormuz: ships a day fell from 78 \(February\) to 3$/, `${w.code} does not put the strait second`);
  }

  // "Closed" rests on the verified closure, not on the traffic count alone.
  const closure = core.beat01.monthHighlights.flat().find((e) => e.id === 'hormuz-closure');
  assert.match(closure.headline, /Strait of Hormuz closed/);

  // Smaller port falls with no strait and no oil fall keep the plain label; Russia's strait emptied but its oil did not fall.
  for (const code of ['CU', 'MD', 'NC', 'SL', 'RU']) {
    assert.equal(core.windows[code].headline, portsQuiet, `${code} is headlined "${core.windows[code].headline}"`);
  }
  // Oman sits on the strait and lost neither ports nor oil; Iran leads with its war dead.
  assert.notEqual(core.windows.OM.headline, closedHeadline);
  assert.equal(core.windows.IR.headline, 'Thousands killed in armed violence');
  for (const q of countryWindows().flatMap((w) => w.questions)) {
    assert.equal(q.closedChokepoint, undefined, 'The internal flag stays out of the payload');
  }
});

test('Country headlines say what happened: stories, spike reasons, death-toll wording and one currency window', () => {
  const generic = new Set([
    'A steadier year than most',
    'A quiet year, mostly out of the headlines',
    'Among the most resilient countries',
  ]);

  // A country with a verified story of its own and no stand-out figure is headlined by that story.
  for (const w of countryWindows()) {
    assert.notEqual(w.headline, 'Shaped by major events', `${w.code} carries the empty "major events" label`);
    if (generic.has(w.headline)) {
      assert.equal(w.topEvents.length, 0, `${w.code} is called "${w.headline}" above a story of its own`);
    }
    if (w.headlineIsStory) {
      assert.equal(w.leadStandsOut, false, `${w.code}: a stand-out figure outranks a story headline`);
      const own = [w.definingMoment, ...w.topEvents.map((e) => e.headline)].map((t) => t.replace(/\.$/, ''));
      assert.ok(own.includes(w.headline), `${w.code} story headline is not one of its own stories`);
      assert.ok(!/…|\.\.\./.test(w.headline), `${w.code} story headline is truncated`);
    }
  }
  assert.equal(core.windows.HK.headline, 'A Hong Kong court jailed Jimmy Lai for 20 years');
  assert.equal(core.windows.HU.headline, 'Hungary ended 16 years of rule by Viktor Orbán on 12 April');
  assert.equal(core.windows.JO.headline, 'An Iranian attack in Jordan killed two US service members');
  // A story that does not name the country is passed over for one that does.
  assert.equal(core.windows.KP.headline, 'Xi Jinping visited North Korea for talks with Kim Jong Un');
  assert.equal(core.windows.IS.headlineIsStory, false);

  // A news spike that leads the page says what the coverage was about.
  const spikeLed = countryWindows().filter((w) => w.lead === 'noticed' && questionOf(w.code, 'noticed').kind === 'attentionSurge');
  assert.ok(spikeLed.length >= 4);
  for (const w of spikeLed) {
    assert.match(questionOf(w.code, 'noticed').lines[0], /^\d+% of its \w+ headlines /, `${w.code} spike gives no reason`);
  }
  assert.equal(core.windows.PY.headline, 'The World Cup put it in the news');
  assert.equal(questionOf('PY', 'noticed').lines[0], '78% of its June headlines mentioned the World Cup');
  // One site supplied 78% of Ghana's December headlines: that is not a spike in world coverage.
  assert.equal(questionOf('GH', 'noticed').big, '#47');
  assert.match(JSON.stringify(questionOf('GH', 'noticed').lines), /78% of its December headlines came from a single news site/);
  assert.equal(core.windows.CY.headline, 'A sudden spike in world news');
  assert.equal(questionOf('CY', 'noticed').lines[0], '81% of its March headlines also named Iran, 76% the United Kingdom');
  assert.equal(questionOf('DK', 'noticed').lines[0], '83% of its January headlines also named the United States, 77% Greenland');

  // Conflict deaths force the lead only from 500; below that a larger measured shock can lead.
  for (const w of countryWindows()) {
    const hit = questionOf(w.code, 'hit');
    if (hit?.kind === 'deaths' && w.sensors.conflictDeaths >= 500) assert.equal(w.lead, 'hit', `${w.code} has 500+ deaths and does not lead with them`);
  }
  assert.deepEqual([core.windows.IQ.lead, core.windows.IQ.headline], ['economy', 'The Strait of Hormuz closed on its oil and ports']);
  assert.deepEqual([core.windows.SA.lead, core.windows.SA.headline], ['economy', 'The Strait of Hormuz closed on its oil and ports']);
  assert.deepEqual([core.windows.IN.lead, core.windows.IN.headline], ['economy', 'Its ports got busier']);
  assert.equal(questionOf('IQ', 'hit').big, '242', 'The deaths stay on the page when they no longer lead');

  // Death tolls are worded as what they were.
  for (const code of ['FR', 'ES', 'GB']) assert.equal(core.windows[code].headline, 'A deadly summer of extreme heat');
  assert.match(questionOf('FR', 'hit').label, /^excess deaths counted over the summer/);
  assert.match(questionOf('ES', 'hit').label, /^deaths attributed to heat/);
  assert.match(questionOf('GB', 'hit').label, /^estimated heat-linked deaths in England/);
  for (const code of ['DJ', 'MR']) {
    assert.equal(core.windows[code].headline, 'A migrant boat capsized off its coast');
    assert.match(questionOf(code, 'hit').label, /^people killed when a migrant boat capsized off its coast/);
  }
  assert.equal(core.windows.CD.headline, 'Thousands killed in a disease outbreak');
  assert.equal(core.windows.BD.headline, 'A deadly disease outbreak', 'A toll of 1,000+ is not "thousands"');
  assert.match(questionOf('BD', 'hit').label, /^children killed in a measles outbreak/);
  assert.match(questionOf('NP', 'hit').label, /^people killed in floods/);
  for (const w of countryWindows()) {
    assert.ok(!/disaster or outbreak/.test(questionOf(w.code, 'hit')?.label ?? ''), `${w.code} death toll does not say what caused it`);
  }

  // Every currency is measured over the same calendar year, and the page prints those dates.
  const fx = JSON.parse(readFileSync(path.join(REPO_ROOT, 'scripts/data/recap-2026-lenses-snapshot.json'), 'utf8')).fx;
  assert.deepEqual([...new Set(Object.values(fx).map((r) => `${r.from}>${r.to}`))], ['2025-12-31>2026-12-31']);
  for (const w of countryWindows()) {
    const text = JSON.stringify(questionOf(w.code, 'economy') ?? {});
    if (/against the US dollar/.test(text) && /\d{4} to \d/.test(text)) {
      assert.match(text, /31 Dec 2025 to 31 Dec 2026/, `${w.code} prints a different currency window`);
    }
  }
  assert.equal(questionOf('SE', 'economy').big, '−13.1%');
  assert.match(questionOf('SE', 'economy').label, /its currency \(SEK\) against the US dollar/);
  assert.match(questionOf('SE', 'economy').rank, /of 38 floating currencies/);
  assert.match(questionOf('SE', 'economy').lines[0], /31 Dec 2025 to 31 Dec 2026\. The typical floating currency moved −5\.0%/);

  // Explicit region overrides fix countries where bounding-box center rules fail.
  assert.equal(core.windows.IS.region, 'Europe & Black Sea');
  assert.equal(core.windows.RU.region, 'Europe & Black Sea');
  assert.equal(core.windows.SD.region, 'Africa');
  assert.equal(core.windows.ER.region, 'Africa');

  // Revised death tolls preserve tollAsOf so Chronicle rows disambiguate updated counts.
  const chronicle = JSON.parse(readFileSync(CHRONICLE_PATH, 'utf8'));
  const ceuta = chronicle.events.find((ev) => ev.id === 'ceuta-deaths');
  const sarov = chronicle.events.find((ev) => ev.id === 'russia-nuclear-incident');
  assert.equal(ceuta?.tollAsOf, '2026-08-21');
  assert.equal(sarov?.tollAsOf, '2026-12-10');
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

test('The full year of stories: every verified story once, credited to one country, in complete plain sentences', () => {
  const chronicleRaw = readFileSync(CHRONICLE_PATH, 'utf8');
  const { events } = JSON.parse(chronicleRaw);

  // The World list is every verified story; the file loads on the country page, outside the first-paint budget.
  assert.equal(events.length, core.meta.verifiedEvents);
  assert.equal(new Set(events.map((e) => e.id)).size, events.length, 'A story appears twice');
  assert.equal(events.filter((e) => e.tier === 'Major').length, core.meta.majorEvents);
  assert.ok(Buffer.byteLength(chronicleRaw) < 250_000, `chronicle.json is ${Buffer.byteLength(chronicleRaw)} B`);
  assert.ok(gzipSync(chronicleRaw).length < 60_000);
  assert.deepEqual(events.map((e) => e.date), events.map((e) => e.date).sort(), 'Stories are not in date order');

  // Each country's list is its own stories only: the same count the page prints, and the five in core.json among them.
  const byCountry = new Map();
  for (const e of events) {
    if (e.country === null) continue;
    assert.ok(core.windows[e.country] && e.country !== 'GLOBAL', `${e.id} is credited to ${e.country}, which has no page`);
    byCountry.set(e.country, [...(byCountry.get(e.country) ?? []), e]);
  }
  for (const w of countryWindows()) {
    const own = byCountry.get(w.code) ?? [];
    assert.equal(own.length, w.events2026.total, `${w.code} prints ${w.events2026.total} verified events and lists ${own.length}`);
    for (const top of w.topEvents) {
      const row = own.find((e) => e.id === top.id);
      assert.ok(row, `${w.code} top story ${top.id} is missing from its full list`);
      assert.equal(row.headline, top.headline);
    }
  }
  assert.equal(byCountry.get('US').length, 113);
  assert.equal(events.filter((e) => e.country === null).length, 16, 'Stories with no country appear under World only');
  for (const top of core.windows.GLOBAL.topEvents) assert.ok(events.some((e) => e.id === top.id));

  // Every sentence is complete and in plain words, including the 600-odd that were never on screen before.
  const jargon = /UCDP|UNHCR|PortWatch|FRED|ERA5|NOAA|USGS|GDACS|EONET|JODI|CII\b/;
  for (const e of events) {
    assert.equal(e.month, Number(e.date.slice(5, 7)));
    assert.ok(e.headline.length >= 20 && /[.!?][”"’)]?$/.test(e.headline), `Incomplete sentence for ${e.id}: ${e.headline}`);
    assert.ok(!/…|\.\.\./.test(e.headline), `Truncated sentence for ${e.id}: ${e.headline}`);
    assert.ok(!/\b[A-Z]\.$/.test(e.headline), `Sentence for ${e.id} is cut at an initial: ${e.headline}`);
    assert.ok(!jargon.test(`${e.headline} ${e.toll} ${e.tag} ${e.source}`), `Database name in ${e.id}: ${e.headline} | ${e.toll} | ${e.source}`);
    assert.ok(e.tag.length > 2 && e.source.length > 2, `${e.id} has no topic or source`);
  }
  assert.match(events.find((e) => e.id === '182').headline, /USS Gerald R\. Ford/);
  assert.match(events.find((e) => e.id === 'kutum-wedding').toll, /^60 killed \(best estimate from conflict records\)$/);
  // Market stories are credited to the site they were read from, like every news story, and claim no other owner.
  assert.match(events.find((e) => e.id === '11').headline, /its lowest daily spot price of 2026 in data to 29 December\.$/);
  assert.equal(events.find((e) => e.id === '251').source, 'fred.stlouisfed.org');
  assert.ok(!events.some((e) => /Federal Reserve data/.test(`${e.headline} ${e.source}`)));
});

test('Country stories are the country\'s own, complete, and never borrowed from the region', () => {
  assert.equal(core.windows.US.events2026.total, 113);
  assert.equal(core.windows.US.events2026.involved, 191);
  assert.equal(core.windows.US.topEvents.length, 5);
  assert.equal(core.windows.AE.topEvents.length, 5);
  assert.equal(core.windows.LB.topEvents.length, 5);
  assert.equal(core.windows.ES.topEvents.length, 5);
  assert.equal(core.windows.GLOBAL.topEvents.length, 5);
  // Countries with fewer than 5 domestic events keep their exact verified count (never padded).
  assert.equal(core.windows.CH.topEvents.length, 1);
  assert.equal(core.windows.KW.topEvents.length, 2);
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

test('The product is named WorldMonitor Recap 2026 on the page, the share images and the outbound links', () => {
  const read = (rel) => readFileSync(path.join(REPO_ROOT, rel), 'utf8');
  const html = read('recap-2026.html');
  assert.match(html, /<title>WorldMonitor Recap 2026 — /);
  assert.match(html, /property="og:title" content="WorldMonitor Recap 2026"/);
  assert.match(html, /name="twitter:title" content="WorldMonitor Recap 2026"/);
  assert.match(html, /href="https:\/\/www\.worldmonitor\.app\/recap-2026"/);
  assert.match(html, /content="https:\/\/www\.worldmonitor\.app\/og-recap-2026\.png"/);
  assert.match(html, /<strong>WORLDMONITOR RECAP 2026<\/strong>/);
  // The page speaks as the world. "Planet" and "planetary" are a different voice.
  assert.doesNotMatch(html, /planet/i);
  assert.doesNotMatch(html, /\bEarth\b/);
  assert.doesNotMatch(html, /wrapped/i);

  const sources = ['recap-2026.html', 'src/recap-2026-main.ts', ...readdirSync(path.join(REPO_ROOT, 'src/recap')).map((f) => `src/recap/${f}`)];
  for (const rel of sources) {
    assert.doesNotMatch(read(rel), /(earth|world)[ _-]?wrapped/i, `${rel} still carries the old product name`);
  }
  assert.match(read('src/recap-2026-main.ts'), /'RECAP 2026'/);
  assert.match(read('src/recap/share-card-renderer.ts'), /'WORLDMONITOR RECAP 2026'/);
  assert.match(read('src/recap/share-card-renderer.ts'), /www\.worldmonitor\.app\/recap-2026/);
  assert.match(read('src/recap/share-card-renderer.ts'), /worldmonitor-recap-2026-/);
  assert.match(read(path.relative(REPO_ROOT, LINKS_PATH)), /'utm_source', 'worldmonitor_recap_2026'/);
  // The all-countries share image is not "one country".
  assert.match(read('src/recap/share-card-renderer.ts'), /'THE WORLD, ONE YEAR'/);

  // /recap and /recap-2026 are wired in vercel.json, with no /wrapped routes left behind.
  const vercelJson = JSON.parse(read('vercel.json'));
  const redirectSources = new Set(vercelJson.redirects.map((r) => r.source));
  const rewriteSources = new Set(vercelJson.rewrites.map((r) => r.source));
  assert.ok(redirectSources.has('/recap'), 'vercel.json must route /recap');
  assert.ok(rewriteSources.has('/recap-2026'), 'vercel.json must rewrite /recap-2026');
  assert.ok(!redirectSources.has('/wrapped') && !redirectSources.has('/wrapped-2026'), 'vercel.json must not retain /wrapped routes');
});

test('Share image map caption: a count of a thousand or more carries a separator, so it cannot read as a year', async () => {
  const { buildSensorHudParts } = await import('../src/recap/share-card-renderer.ts');
  assert.ok(core.windows.GLOBAL.sensors.quakesM5 >= 1000, 'the World view is the case with a four-digit quake count');
  assert.ok(buildSensorHudParts(core.windows.GLOBAL).includes('2,023 QUAKES OF M5 OR MORE'));
  for (const w of Object.values(core.windows)) {
    for (const part of buildSensorHudParts(w)) {
      assert.doesNotMatch(part, /^\d{4,} /, `${w.code}: "${part}"`);
    }
  }
});

test('Explorer links stay opt-in and target canonical WorldMonitor origin', () => {
  const linksSrc = readFileSync(LINKS_PATH, 'utf8');
  assert.match(linksSrc, /https:\/\/www\.worldmonitor\.app/);
  assert.match(linksSrc, /params\.set\('tab'/);
  assert.ok(!linksSrc.includes("'/recap-2026-explorer/index.html'"), 'Unconfigured Explorer path must not default to a 404');
});
