import { EXCHANGE_HOLIDAYS_THROUGH } from '../src/config/exchange-holidays.generated.ts';

const WARN_DAYS = 45;
const DAY_MS = 86_400_000;

// Node 24 runs this without dependencies. Optional ISO clock supports replay.
const now = process.argv[2] === undefined ? Date.now() : Date.parse(process.argv[2]);
if (Number.isNaN(now)) throw new Error(`Not a date: ${process.argv[2]}`);
const ending = Object.entries(EXCHANGE_HOLIDAYS_THROUGH)
  .filter(([, through]) => !(Date.parse(through) - now > WARN_DAYS * DAY_MS))
  .map(([city, through]) => `${city} (${through})`);
console.log(`exchange holidays: ${ending.length} of ${Object.keys(EXCHANGE_HOLIDAYS_THROUGH).length} exchanges end within ${WARN_DAYS} days`);
if (ending.length > 0) {
  console.log(`::error::World Clock holidays run out for ${ending.join(', ')}. Add the new dates with scripts/generate-exchange-holidays.py.`);
  process.exitCode = 1;
}
