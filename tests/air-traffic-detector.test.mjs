import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const detector = require('../scripts/shared/air-traffic-detector.cjs');
const { evaluateCollapse, sameLocalBin, ENTER_RATIO } = detector;

const BIN = 300_000;
const T0 = Date.parse('2026-11-13T20:30:00Z');
const NORMAL = { status: 'ok', usSeen: 3000, euAirborne: 2000, usLowClimbingAirline: 100 };
const at = (signal, extra = {}) => ({ ...NORMAL, usLowClimbingAirline: Math.round(signal * 100), ...extra });

// Four prior weeks of ordinary traffic at every bin, unless a test trims them.
function history({ weeks = 4 } = {}) {
  const cutoff = T0 - weeks * 7 * 86_400_000 - 86_400_000;
  return (t) => (t < T0 - 3_600_000 && t > cutoff ? NORMAL : undefined);
}

function run(points, { getPoint = history(), wingbits = [], getWingbits, peakBaseline = 100, start = null } = {}) {
  let state = start;
  const out = [];
  points.forEach((point, i) => {
    const t = T0 + i * BIN;
    const result = evaluateCollapse(state, { t, point, wingbits: wingbits[i], getPoint, getWingbits, peakBaseline });
    state = result.state;
    out.push({ verdict: state.verdict, event: result.event });
  });
  return { state, out, events: out.map((o) => o.event).filter(Boolean) };
}

test('the baseline bin keeps local wall-clock time across a DST change', () => {
  const t = Date.parse('2026-11-13T20:55:00Z');
  assert.equal(new Date(sameLocalBin(t, 1, 'America/New_York')).toISOString(), '2026-11-06T20:55:00.000Z', 'both after the US change on 2026-11-01');
  assert.equal(new Date(sameLocalBin(t, 2, 'America/New_York')).toISOString(), '2026-10-30T19:55:00.000Z', '15:55 EST is 15:55 EDT two weeks earlier');
  assert.equal(new Date(sameLocalBin(t, 3, 'Europe/Paris')).toISOString(), '2026-10-23T19:55:00.000Z', 'Europe changed on 2026-10-25');
  assert.equal(new Date(sameLocalBin(t, 1, 'Europe/Paris')).toISOString(), '2026-11-06T20:55:00.000Z');
});

test('two consecutive bins under the entry ratio raise one collapse; one bin does not', () => {
  assert.equal(run([at(0.3), at(1)]).events.length, 0, 'a single-bin dip');
  const { events } = run([at(1), at(0.35), at(0.3), at(0.2)]);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'collapse');
  assert.equal(events[0].t, T0 + 2 * BIN);
  assert.equal(events[0].onset, T0 + BIN);
  assert.ok(Math.abs(events[0].ratio - 0.3) < 1e-9);
  assert.equal(run([at(ENTER_RATIO), at(ENTER_RATIO)]).events.length, 0, 'the entry ratio itself is not under it');
});

test('a gap inside the run waits for two ok points rather than counting as low', () => {
  const { events, out } = run([at(0.3), { status: 'gap' }, undefined, at(0.3)]);
  assert.deepEqual(out.map((o) => o.verdict), ['normal', 'gap', 'gap', 'entered']);
  assert.equal(events.length, 1);
});

test('a dead OpenSky feed, seen in Europe, blocks the alert and resets the run', () => {
  const dead = (s) => at(s, { euAirborne: 500 });
  const { events, out } = run([dead(0.2), dead(0.2), at(0.2), dead(0.2)]);
  assert.equal(events.length, 0);
  assert.deepEqual(out.map((o) => o.verdict), ['blocked-feed', 'blocked-feed', 'normal', 'blocked-feed']);
});

// Wingbits saw 3100 US aircraft at every baseline bin, so OpenSky's usual share is 3000 / 3100.
const wingbitsHistory = (usSeen = 3100) => { const ok = history(); return (t) => (ok(t) ? { status: 'ok', usSeen } : undefined); };

test('OpenSky losing US coverage against Wingbits blocks the alert', () => {
  const wingbits = Array(3).fill({ status: 'ok', usSeen: 4000 });
  const { events, out } = run([at(0.2), at(0.2), at(0.2)], { wingbits, getWingbits: wingbitsHistory() });
  assert.equal(events.length, 0);
  assert.equal(out[0].verdict, 'blocked-coverage');
  assert.equal(run([at(0.2), at(0.2)], { wingbits: Array(2).fill({ status: 'ok', usSeen: 3100 }), getWingbits: wingbitsHistory() }).events.length, 1);
});

test('coverage against Wingbits is judged against the share OpenSky usually has of the market', () => {
  // Spain: OpenSky sees about 0.69 of the aircraft Wingbits sees on an ordinary day.
  const spain = { getWingbits: wingbitsHistory(4350), wingbits: Array(2).fill({ status: 'ok', usSeen: 4350 }) };
  const { events, out } = run([at(0.2), at(0.2)], spain);
  assert.deepEqual(out.map((o) => o.verdict), ['normal', 'entered'], 'the usual share is not lost coverage');
  assert.equal(events.length, 1);
  const lost = run([at(0.2, { usSeen: 2000 }), at(0.2, { usSeen: 2000 })], spain);
  assert.equal(lost.out[0].verdict, 'blocked-coverage', 'two thirds of the usual share is lost coverage');
  assert.equal(lost.events.length, 0);
});

test('without two weeks of Wingbits history, coverage is OpenSky against its own baseline', () => {
  const wingbits = Array(2).fill({ status: 'ok', usSeen: 4350 });
  assert.equal(run([at(0.2), at(0.2)], { wingbits }).events.length, 1);
  assert.equal(run([at(0.2, { usSeen: 1500 }), at(0.2, { usSeen: 1500 })], { wingbits }).out[0].verdict, 'blocked-coverage');
});

test('without a Wingbits point, coverage is OpenSky against its own baseline', () => {
  const lostReceivers = (s) => at(s, { usSeen: 1500 });
  assert.equal(run([lostReceivers(0.2), lostReceivers(0.2)]).out[0].verdict, 'blocked-coverage');
  assert.equal(run([lostReceivers(0.2), lostReceivers(0.2)], { wingbits: [{ status: 'gap' }, undefined] }).events.length, 0);
});

test('fewer than two baseline weeks never alerts', () => {
  const { events, out } = run([at(0.1), at(0.1), at(0.1)], { getPoint: history({ weeks: 1 }) });
  assert.equal(events.length, 0);
  assert.equal(out[0].verdict, 'insufficient-baseline');
  assert.equal(run([at(0.1), at(0.1)], { getPoint: history({ weeks: 2 }) }).events.length, 1);
});

test('quiet hours neither alert nor break a run', () => {
  assert.equal(run([at(0.1), at(0.1)], { peakBaseline: 500 }).out[1].verdict, 'quiet');
  assert.equal(run([at(0.1), at(0.1)], { peakBaseline: 500 }).events.length, 0);
});

test('re-evaluating a bin after a restart does not raise a second event', () => {
  const first = run([at(0.3), at(0.3)]);
  assert.equal(first.events.length, 1);
  const again = evaluateCollapse(first.state, { t: T0 + BIN, point: at(0.3), getPoint: history(), peakBaseline: 100 });
  assert.equal(again.event?.kind, 'collapse', 'the same bin replays from the state before it');
  assert.equal(again.state.state, 'collapsed');
  const next = evaluateCollapse(again.state, { t: T0 + 2 * BIN, point: at(0.3), getPoint: history(), peakBaseline: 100 });
  assert.equal(next.event, null);
});

test('two consecutive bins over the exit ratio recover; the feed checks do not hold a collapse open', () => {
  const parked = (s) => at(s, { usSeen: 600, euAirborne: 900 });
  const { events } = run([at(0.3), at(0.3), parked(0.2), parked(0.8), parked(0.6), parked(0.8), parked(0.9)]);
  assert.deepEqual(events.map((e) => [e.kind, (e.t - T0) / BIN]), [['collapse', 1], ['recovery', 6]]);
  assert.equal(events[1].onset, T0);
});

test('the stored state keeps one level of history, so it does not grow tick by tick', () => {
  const { state } = run(Array(50).fill(at(1)));
  assert.equal(state.prior.prior, undefined);
  assert.ok(JSON.stringify(state).length < 1000);
});

test('the quiet-hours peak scans the whole local day, including the first hour of a 25-hour DST day', () => {
  // 2026-11-01 in New York runs 04:00Z to 05:00Z the next day. The busiest
  // baseline bin sits at 00:30 local (04:30Z), in the hour a fixed 24-hour
  // scan from the end-of-day offset would skip.
  const busy = new Set([1, 2, 3, 4].map((w) => sameLocalBin(Date.parse('2026-11-01T04:30:00Z'), w, 'America/New_York')));
  const getPoint = (t) => ({ ...NORMAL, usLowClimbingAirline: busy.has(t) ? 500 : 100 });
  assert.equal(detector.peakBaselineFor(Date.parse('2026-11-01T18:00:00Z'), getPoint), 500);
  // The last bin of the day, 04:55Z on 2026-11-02, belongs to it too.
  const late = new Set([1, 2, 3, 4].map((w) => sameLocalBin(Date.parse('2026-11-02T04:55:00Z'), w, 'America/New_York')));
  const lateGet = (t) => ({ ...NORMAL, usLowClimbingAirline: late.has(t) ? 700 : 100 });
  assert.equal(detector.peakBaselineFor(Date.parse('2026-11-01T18:00:00Z'), lateGet), 700);
});

test('a market window cannot enter on bins recorded while its coverage was lost', () => {
  const GB = detector.MARKETS.find((m) => m.code === 'GB');
  const t0 = Date.parse('2026-09-08T12:00:00Z');
  const gb = (dep, seen) => ({ status: 'ok', usSeen: 3000, euAirborne: 2000, usLowClimbingAirline: 100, usAirborne: 2000, markets: { GB: { seen, dep } } });
  const points = new Map();
  for (let w = 1; w <= 4; w += 1) for (let i = -8; i < 8; i += 1) points.set(detector.sameLocalBin(t0 + i * BIN, w, GB.tz), gb(20, 100));
  // Three bins of a regional receiver outage, then two restored bins at half
  // the usual departures, which Wingbits confirms.
  const now = [gb(0, 0), gb(0, 0), gb(0, 0), gb(10, 100), gb(10, 100)];
  now.forEach((p, i) => points.set(t0 + i * BIN, p));
  const getPoint = (t) => points.get(t);
  let state = null;
  const events = [];
  const verdicts = [];
  now.forEach((point, i) => {
    const t = t0 + i * BIN;
    const result = evaluateCollapse(state, { t, point, wingbits: { status: 'ok', markets: { GB: { seen: 100 } } }, getPoint, market: GB, peakBaseline: 80 });
    state = result.state;
    verdicts.push(state.verdict);
    if (result.event) events.push(result.event);
  });
  assert.deepEqual(events, [], verdicts.join(','));
  assert.equal(verdicts[4], 'blocked-coverage');
});

test('a timetable change that last week already shows does not read as a collapse', () => {
  const DE = detector.MARKETS.find((m) => m.code === 'DE');
  const t0 = Date.parse('2026-11-06T21:30:00Z');
  const de = (dep) => ({ status: 'ok', usSeen: 3000, euAirborne: 2000, usLowClimbingAirline: 100, usAirborne: 2000, markets: { DE: { seen: 100, dep } } });
  const points = new Map();
  // Three summer-schedule weeks still departing late in the evening, then the
  // first winter-schedule week, which winds down earlier like tonight.
  for (let w = 1; w <= 4; w += 1) for (let i = -8; i < 16; i += 1) points.set(detector.sameLocalBin(t0 + i * BIN, w, DE.tz), de(w === 1 ? 10 : 30));
  const now = Array.from({ length: 10 }, () => de(8));
  now.forEach((p, i) => points.set(t0 + i * BIN, p));
  const getPoint = (t) => points.get(t);
  let state = null;
  const events = [];
  now.forEach((point, i) => {
    const result = evaluateCollapse(state, { t: t0 + i * BIN, point, getPoint, market: DE, peakBaseline: 80 });
    state = result.state;
    if (result.event) events.push(result.event);
  });
  assert.deepEqual(events, []);
  assert.equal(state.verdict, 'normal');
});

test('a collapse still enters when last week was ordinary', () => {
  const DE = detector.MARKETS.find((m) => m.code === 'DE');
  const t0 = Date.parse('2026-11-06T12:00:00Z');
  const de = (dep) => ({ status: 'ok', usSeen: 3000, euAirborne: 2000, usLowClimbingAirline: 100, usAirborne: 2000, markets: { DE: { seen: 100, dep } } });
  const points = new Map();
  for (let w = 1; w <= 4; w += 1) for (let i = -8; i < 16; i += 1) points.set(detector.sameLocalBin(t0 + i * BIN, w, DE.tz), de(w === 1 ? 12 : 10));
  const now = Array.from({ length: 10 }, () => de(2));
  now.forEach((p, i) => points.set(t0 + i * BIN, p));
  const getPoint = (t) => points.get(t);
  let state = null;
  const events = [];
  now.forEach((point, i) => {
    const result = evaluateCollapse(state, { t: t0 + i * BIN, point, getPoint, market: DE, peakBaseline: 80 });
    state = result.state;
    if (result.event) events.push(result.event);
  });
  assert.deepEqual(events.map((e) => e.kind), ['collapse']);
});

test('a European market is judged against its usual share of Wingbits over its window', () => {
  const ES = detector.MARKETS.find((m) => m.code === 'ES');
  const t0 = Date.parse('2026-11-23T10:00:00Z');
  const es = (dep, seen) => ({ status: 'ok', usAirborne: 2000, markets: { ES: { seen, dep } } });
  const wb = { status: 'ok', markets: { ES: { seen: 100 } } };
  // OpenSky sees 69 of every 100 aircraft Wingbits sees over Spain, every week.
  const points = new Map();
  const wingbitsPoints = new Map();
  for (let w = 1; w <= 4; w += 1) {
    for (let i = -8; i < 16; i += 1) {
      const bin = detector.sameLocalBin(t0 + i * BIN, w, ES.tz);
      points.set(bin, es(20, 69));
      wingbitsPoints.set(bin, wb);
    }
  }
  const replay = (seen) => {
    const now = new Map(points);
    const nowWingbits = new Map(wingbitsPoints);
    for (let i = -3; i < 6; i += 1) {
      now.set(t0 + i * BIN, es(i < 0 ? 20 : 2, seen));
      nowWingbits.set(t0 + i * BIN, wb);
    }
    let state = null;
    const verdicts = [];
    const events = [];
    for (let i = -3; i < 6; i += 1) {
      const t = t0 + i * BIN;
      const result = evaluateCollapse(state, {
        t, point: now.get(t), wingbits: nowWingbits.get(t), getPoint: (b) => now.get(b), getWingbits: (b) => nowWingbits.get(b), market: ES, peakBaseline: 80,
      });
      state = result.state;
      verdicts.push(state.verdict);
      if (result.event) events.push(result.event);
    }
    return { state, verdicts, events };
  };
  const usual = replay(69);
  assert.deepEqual(usual.events.map((e) => e.kind), ['collapse'], usual.verdicts.join(','));
  assert.equal(usual.state.coverageAgainst, 'wingbits');
  const lost = replay(40);
  assert.deepEqual(lost.events, [], 'OpenSky at 0.58 of its usual share has lost coverage');
  assert.ok(lost.verdicts.slice(3).every((v) => v === 'blocked-coverage'), lost.verdicts.join(','));
});

test('a market blocked by its feed or coverage checks counts its blind busy bins; quiet and gap bins hold the count', () => {
  const lost = (s) => at(s, { usSeen: 1500 });
  const { out, state } = run([lost(1), lost(1), { status: 'gap' }, lost(1)]);
  assert.deepEqual(out.map((o) => o.verdict), ['blocked-coverage', 'blocked-coverage', 'gap', 'blocked-coverage']);
  assert.equal(state.blindBins, 3);
  const quiet = evaluateCollapse(run([lost(1)]).state, { t: T0 + BIN, point: at(1), getPoint: history(), peakBaseline: 500 }).state;
  assert.equal(quiet.verdict, 'quiet');
  assert.equal(quiet.blindBins, 1, 'a quiet bin holds the count');
  assert.equal(run([lost(1), lost(1), at(1)]).state.blindBins, 0, 'a judged bin clears it');
  assert.equal(run([at(1, { euAirborne: 500 })]).state.blindBins, 1, 'a dead feed is blind too');
  assert.equal(run([lost(1), at(1)], { getPoint: history({ weeks: 1 }) }).state.blindBins, 0, 'warm-up is not blindness');
});

test('detector health counts the markets still able to judge and names the blind ones', () => {
  const states = Object.fromEntries(detector.MARKETS.map((m) => [m.code, { state: 'normal', verdict: 'normal', blindBins: 0 }]));
  assert.deepEqual(detector.detectorHealth(states), { judging: 6, markets: 6, blind: [] });
  states.ES.blindBins = detector.BLIND_ALERT_BINS;
  states.FR.blindBins = detector.BLIND_ALERT_BINS - 1;
  assert.deepEqual(detector.detectorHealth(states), { judging: 5, markets: 6, blind: [{ market: 'ES', bins: detector.BLIND_ALERT_BINS }] });
  assert.equal(detector.detectorHealth({}).judging, 6, 'a market with no state yet is not blind');
});

test('each bin reports only its own readings, never the last busy bin', () => {
  const busy = run([at(1, { usSeen: 1500 })]).state;
  assert.equal(busy.coverage, 0.5);
  const quiet = evaluateCollapse(busy, { t: T0 + BIN, point: at(0.9), getPoint: history(), peakBaseline: 500 }).state;
  assert.equal(quiet.verdict, 'quiet');
  assert.ok(Math.abs(quiet.ratio - 0.9) < 1e-9, 'a quiet bin logs its own ratio');
  assert.equal(quiet.coverage, 1);
  const gap = evaluateCollapse(busy, { t: T0 + BIN, point: { status: 'gap' }, getPoint: history(), peakBaseline: 100 }).state;
  assert.equal(gap.verdict, 'gap');
  assert.equal(gap.ratio, undefined);
  assert.equal(gap.coverage, undefined);
  const feed = evaluateCollapse(busy, { t: T0 + BIN, point: at(1, { euAirborne: 500 }), getPoint: history(), peakBaseline: 100 }).state;
  assert.equal(feed.verdict, 'blocked-feed');
  assert.equal(feed.coverage, undefined, 'a feed block does not reach the coverage check');
});
