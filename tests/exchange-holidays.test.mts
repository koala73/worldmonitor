import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { it } from 'node:test';
import YAML from 'yaml';
import { EXCHANGE_HOLIDAYS, EXCHANGE_HOLIDAYS_THROUGH } from '../src/config/exchange-holidays.generated.ts';

const DAY = 86_400_000;
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

it('covers every World Clock exchange except the two on the NYSE calendar', () => {
  const rows = [...read('src/components/WorldClockPanel.ts').matchAll(/\{ id: '([^']+)',.*market: \{/g)].map((row) => row[1]);
  assert.equal(rows.length, 27);
  assert.deepEqual(Object.keys(EXCHANGE_HOLIDAYS).sort(), rows.sort());
  assert.deepEqual(Object.keys(EXCHANGE_HOLIDAYS_THROUGH).sort(), rows);
});

it('covers Mumbai through 2027 with the expected weekday equity closures', () => {
  assert.ok((EXCHANGE_HOLIDAYS_THROUGH.mumbai ?? '') >= '2027-12-31');
  const closed = EXCHANGE_HOLIDAYS.mumbai!.closed.filter(day => day.startsWith('2027-'));
  assert.deepEqual(closed, [
    '2027-01-26', '2027-03-10', '2027-03-22', '2027-03-26', '2027-04-14',
    '2027-04-15', '2027-04-19', '2027-05-17', '2027-06-16', '2027-10-29',
  ]);
});

it('horizon check fails within 45 days of the first exchange to run out, and names it', () => {
  const [city, through] = Object.entries(EXCHANGE_HOLIDAYS_THROUGH).sort((a, b) => a[1].localeCompare(b[1]))[0]!;
  const run = (daysLeft: number) => spawnSync(process.execPath, [
    'scripts/check-exchange-holiday-horizon.mts', new Date(Date.parse(through) - daysLeft * DAY).toISOString(),
  ], { encoding: 'utf8' });
  assert.equal(run(45.5).status, 0);
  for (const daysLeft of [45, 0, -1]) {
    const result = run(daysLeft);
    assert.equal(result.status, 1, `${daysLeft} days left`);
    assert.match(result.stdout, new RegExp(`::error::.*${city} \\(${through}\\).*generate-exchange-holidays\\.py`));
  }
});

it('horizon check rejects an unreadable clock', () => {
  const result = spawnSync(process.execPath, ['scripts/check-exchange-holiday-horizon.mts', 'soon'], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Not a date: soon/);
  assert.equal(result.stdout, '');
});

it('CI runs both checks weekly, and the generator check on pull requests that change the file', () => {
  const workflow = YAML.parse(read('.github/workflows/exchange-holiday-horizon.yml'));
  assert.deepEqual(workflow.on.schedule, [{ cron: '17 7 * * 1' }]);
  assert.deepEqual(workflow.on.pull_request.paths.slice(0, 2), [
    'scripts/generate-exchange-holidays.py', 'src/config/exchange-holidays.generated.ts',
  ]);
  const { horizon, 'generated-file': generatedFile } = workflow.jobs;
  assert.equal(horizon.steps.at(-1).run, 'node scripts/check-exchange-holiday-horizon.mts');
  assert.match(generatedFile.steps.at(-1).run, /^python3 scripts\/generate-exchange-holidays\.py --check$/m);
  for (const job of [horizon, generatedFile]) {
    assert.ok(!job['continue-on-error'] && !job.steps.at(-1)['continue-on-error']);
  }
});
