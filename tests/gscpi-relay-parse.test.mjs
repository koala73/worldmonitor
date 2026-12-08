import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const RELAY_SOURCE = readFileSync(new URL('../scripts/ais-relay.cjs', import.meta.url), 'utf8');

function extractFunction(name) {
  const start = RELAY_SOURCE.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `could not find ${name} in ais-relay.cjs`);
  const bodyStart = RELAY_SOURCE.indexOf('{', start);
  let depth = 0;
  for (let i = bodyStart; i < RELAY_SOURCE.length; i += 1) {
    if (RELAY_SOURCE[i] === '{') depth += 1;
    if (RELAY_SOURCE[i] === '}') depth -= 1;
    if (depth === 0) return RELAY_SOURCE.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name} in ais-relay.cjs`);
}

const { parseGscpiCsv, gscpiMonthsBehind } = Function(
  `${extractFunction('parseGscpiCsv')}\n${extractFunction('gscpiMonthsBehind')}\nreturn { parseGscpiCsv, gscpiMonthsBehind };`,
)();

const NYFED_CSV = [
  'Date,1/1/2022,11/1/2026,12/1/2026',
  '30-Sep-97,-0.491378815,-0.567556727,-0.570421708',
  '31-Dec-99,-0.25,-0.26,-0.250083007',
  '31-Jan-00,-0.61,-0.62,-0.610187135',
  '31-Oct-26,#N/A,1.261911181,1.242328129',
  '30-Nov-26,#N/A,#N/A,1.078670907',
  ',,,',
].join('\n');

describe('ais-relay parseGscpiCsv', () => {
  it('expands the NY Fed two-digit years and puts the newest month last', () => {
    const observations = parseGscpiCsv(NYFED_CSV);
    assert.deepEqual(observations.map((o) => o.date), [
      '1997-09-01',
      '1999-12-01',
      '2000-01-01',
      '2026-10-01',
      '2026-11-01',
    ]);
    assert.deepEqual(observations.at(-1), { date: '2026-11-01', value: 1.078670907 });
  });

  it('keeps four-digit years as published', () => {
    const observations = parseGscpiCsv('Date,v\n31-Jan-2026,0.42\n31-Dec-1999,-0.25');
    assert.deepEqual(observations, [
      { date: '1999-12-01', value: -0.25 },
      { date: '2026-01-01', value: 0.42 },
    ]);
  });
});

describe('ais-relay gscpiMonthsBehind', () => {
  const now = Date.UTC(2026, 11, 8);

  it('counts whole months between the newest observation and now', () => {
    assert.equal(gscpiMonthsBehind('2026-11-01', now), 1);
    assert.equal(gscpiMonthsBehind('2026-12-01', now), 0);
    assert.equal(gscpiMonthsBehind('1999-12-01', now), 324);
  });
});
